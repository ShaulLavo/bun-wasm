//! `bun-wasm`: runs bun.wasm on wasmtime with WASI preview1 and the
//! `bun_wasm` networking host ABI (docs/host-abi.md).

#[path = "../../bunwasm-cli/src/tool_args.rs"]
mod tool_args;

mod compile_observation;
mod fs_watch;
#[path = "../../bunwasm-cli/group_address_space.rs"]
mod group_address_space;
mod guest;
mod linked;
#[path = "../../bunwasm-cli/max_memory.rs"]
mod max_memory;
mod nested;
mod net;
mod process;
mod shm;
mod slots;

use std::path::{Path, PathBuf};
use std::process::ExitCode;

use anyhow::{Context, Result, bail};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use wasmtime::{
    Cache, CacheConfig, Config, Engine, Linker, Module, Store, StoreLimits, StoreLimitsBuilder,
    UpdateDeadline,
};
use wasmtime_wasi::p1::{self, WasiP1Ctx};
use wasmtime_wasi::{DirPerms, FilePerms, I32Exit, WasiCtxBuilder};

const USAGE: &str = "\
usage: bun-wasm [launcher options] [--] <bun arguments...>

Runs bun.wasm (from --wasm, $BUN_WASM, or the build tree's dist/bun.wasm)
with networking. Launcher options must come before the bun arguments:

  --wasm PATH         bun.wasm to run
  --engine NAME=PATH  register quickjs, jsc or spidermonkey at /opt/bun/NAME/bin (repeatable)
  --shell PATH        register bash-web's shell guest at /bin/sh and /bin/bash
  --env-utility PATH  register bash-web's env utility at /bin/env and /usr/bin/env
  --dir HOST[::GUEST] preopen a directory (repeatable); without any --dir
                      the current directory is preopened at its own path
  --env K=V           set a guest environment variable (repeatable)
  --inherit-env       pass the whole host environment to the guest
  --launcher-help     show this help

Environment: BUN_WASM_TRACE=1 logs every host ABI call to stderr;
BUN_WASM_CACHE_DIR sets the compiled-module cache directory (default:
wasmtime's cache, BUN_WASM_CACHE_DIR=off disables it).
BUN_WASM_HOST_STACK_KIB sets the host wasm stack limit (default 16384 KiB).
";

pub struct Host {
    pub(crate) nested: nested::State,
    pub wasi: WasiP1Ctx,
    pub net: net::Net,
    pub memory: Option<guest::GuestMemory>,
    pub trace: bool,
    pub processes: process::Processes,
    /// `runtime_fs` guest filesystem watches.
    pub watches: fs_watch::Watches,
    /// J3 installs the lease together with the group's imported shared memory.
    pub shm: Option<shm::MemberLease>,
    pub limits: StoreLimits,
    pub functions: Vec<wasmtime::Func>,
    pub cancel: Arc<process::Cancellation>,
    /// The initial cwd `runtime_proc.cwd` reports: the process request's, carried as `PWD`.
    pub cwd: String,
}

#[derive(Default)]
struct Options {
    wasm: Option<PathBuf>,
    engines: Vec<(String, PathBuf)>,
    shell: Option<PathBuf>,
    env_utility: Option<PathBuf>,
    dirs: Vec<(PathBuf, String)>,
    env: Vec<(String, String)>,
    inherit_env: bool,
    args: Vec<String>,
}

fn parse_args(mut args: impl Iterator<Item = String>) -> Result<Options> {
    let mut options = Options::default();
    while let Some(arg) = args.next() {
        let (flag, inline) = match arg.split_once('=') {
            Some((flag, value)) if flag.starts_with("--") => {
                (flag.to_string(), Some(value.to_string()))
            }
            _ => (arg.clone(), None),
        };
        let mut value = |name: &str| -> Result<String> {
            match inline.clone() {
                Some(value) => Ok(value),
                None => args.next().with_context(|| format!("{name} needs a value")),
            }
        };
        match flag.as_str() {
            "--wasm" => options.wasm = Some(value("--wasm")?.into()),
            "--engine" => {
                let spec = value("--engine")?;
                let Some((name, path)) = spec.split_once('=') else {
                    bail!("--engine expects quickjs=PATH, jsc=PATH or spidermonkey=PATH")
                };
                if !matches!(name, "quickjs" | "jsc" | "spidermonkey") || path.is_empty() {
                    bail!("--engine expects quickjs=PATH, jsc=PATH or spidermonkey=PATH")
                }
                if options.engines.iter().any(|(engine, _)| engine == name) {
                    bail!("--engine {name} was already supplied")
                }
                options.engines.push((name.to_string(), path.into()));
            }
            "--shell" => options.shell = Some(value("--shell")?.into()),
            "--env-utility" => options.env_utility = Some(value("--env-utility")?.into()),
            "--dir" => {
                let spec = value("--dir")?;
                let (host, guest) = spec.split_once("::").unwrap_or((&spec, &spec));
                options.dirs.push((host.into(), guest.to_string()));
            }
            "--env" => {
                let spec = value("--env")?;
                let Some((key, val)) = spec.split_once('=') else {
                    bail!("--env expects K=V, got {spec:?}")
                };
                options.env.push((key.into(), val.into()));
            }
            "--inherit-env" => options.inherit_env = true,
            "--launcher-help" => {
                print!("{USAGE}");
                std::process::exit(0);
            }
            "--" => {
                options.args.extend(args);
                break;
            }
            _ => {
                options.args.push(arg);
                options.args.extend(args);
                break;
            }
        }
    }
    Ok(options)
}

fn wasm_path(options: &Options) -> PathBuf {
    if let Some(path) = &options.wasm {
        return path.clone();
    }
    if let Some(path) = std::env::var_os("BUN_WASM") {
        return path.into();
    }
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../dist/bun.wasm")
}

/// Host call stack for wasm frames. wasmtime's 512 KiB default holds about
/// 1,000 QuickJS calls; this launcher can afford far more (docs/stack-limits.md).
pub(crate) const WASM_STACK: usize = 16 << 20;
/// Native stack of every thread that runs an instance: the wasm stack plus room
/// for the host functions it calls. The main thread's 8 MiB is too small.
pub(crate) const THREAD_STACK: usize = WASM_STACK + (8 << 20);
/// The guest engines' stack budget (`BUN_WASM_STACK_KIB`) that fits in
/// `WASM_STACK`: every measured recursion path throws RangeError before it.
const GUEST_STACK_KIB: &str = "4096";

fn host_stack() -> Result<usize> {
    let Some(kib) = std::env::var_os("BUN_WASM_HOST_STACK_KIB") else {
        return Ok(WASM_STACK);
    };
    let kib: usize = kib
        .to_str()
        .context("BUN_WASM_HOST_STACK_KIB must be a positive integer")?
        .parse()
        .context("BUN_WASM_HOST_STACK_KIB must be a positive integer")?;
    kib.checked_mul(1024)
        .filter(|&bytes| bytes > 0 && bytes.checked_add(8 << 20).is_some())
        .context("BUN_WASM_HOST_STACK_KIB is out of range")
}

fn engine() -> Result<Engine> {
    let mut config = Config::new();
    config.epoch_interruption(true);
    config.max_wasm_stack(host_stack()?);
    if let Some(value) = std::env::var_os("BUN_WASM_MEMORY_INIT_COW") {
        match value.to_str() {
            Some("0") => {
                config.memory_init_cow(false);
            }
            Some("1") => {
                config.memory_init_cow(true);
            }
            _ => bail!("BUN_WASM_MEMORY_INIT_COW must be 0 or 1"),
        }
    }
    match std::env::var("BUN_WASM_CACHE_DIR").ok().as_deref() {
        Some("off" | "0") => {}
        Some(dir) => {
            let mut cache = CacheConfig::new();
            cache.with_directory(std::path::absolute(dir)?);
            config.cache(Some(Cache::new(cache)?));
        }
        // wasmtime's own default (~/.cache/wasmtime or its config file).
        None => {
            config.cache(Some(Cache::from_file(None)?));
        }
    }
    Engine::new(&config)
}

/// The guest's `$PWD` (bun.wasm chdirs there at startup): the host cwd as
/// seen through the preopens.
fn guest_pwd(cwd: &Path, dirs: &[(PathBuf, String)]) -> Option<String> {
    dirs.iter().find_map(|(host, guest)| {
        let host = std::path::absolute(host).ok()?;
        let rest = cwd.strip_prefix(&host).ok()?;
        let pwd = if rest.as_os_str().is_empty() {
            PathBuf::from(guest)
        } else {
            Path::new(guest).join(rest)
        };
        Some(pwd.to_string_lossy().into_owned())
    })
}

fn run(options: Options) -> Result<i32> {
    let wasm = wasm_path(&options);
    let observation = compile_observation::from_env()?;
    let engine = engine()?;
    let mut linked = linked::Programs::default();
    let module = linked.load(&engine, &wasm)?;
    compile_observation::unavailable(observation)?;

    let cwd = std::env::current_dir().context("reading the current directory")?;
    let dirs = if options.dirs.is_empty() {
        vec![(cwd.clone(), cwd.to_string_lossy().into_owned())]
    } else {
        options.dirs.clone()
    };

    let mut env = if options.inherit_env {
        std::env::vars().collect::<Vec<_>>()
    } else {
        Vec::new()
    };
    let explicit_pwd = options.env.iter().any(|(k, _)| k == "PWD");
    if !explicit_pwd && let Some(pwd) = guest_pwd(&cwd, &dirs) {
        env.push(("PWD".into(), pwd));
    }
    env.extend(options.env);
    env.retain(|(name, _)| name != "BUNWASM_EXEC_PATH" && !compile_observation::host_only(name));
    env.push(("BUNWASM_EXEC_PATH".into(), "/bin/bun".into()));
    let mut runtime = process::Runtime::new(engine.clone(), module, dirs)?;
    Arc::get_mut(&mut runtime).unwrap().tools_path = Some(wasm.with_file_name("bun-tools.wasm"));
    Arc::get_mut(&mut runtime).unwrap().pm_path = Some(wasm.with_file_name("bun-pm.wasm"));
    Arc::get_mut(&mut runtime).unwrap().linked = linked;
    for (name, path) in &options.engines {
        let module = Arc::get_mut(&mut runtime)
            .unwrap()
            .linked
            .load(&engine, path)
            .with_context(|| format!("loading {name} engine {}", path.display()))?;
        runtime.register_engine(name, &module)?;
    }
    if let Some(path) = &options.shell {
        let module = Module::from_file(&engine, path)
            .with_context(|| format!("loading shell {}", path.display()))?;
        runtime.register_shell(&module)?;
    } else {
        let sibling = wasm.with_file_name("bash-web-shell.wasm");
        if sibling.is_file() {
            runtime.register_lazy_shell(sibling)?;
        }
    }
    if let Some(path) = &options.env_utility {
        let module = Module::from_file(&engine, path)
            .with_context(|| format!("loading env utility {}", path.display()))?;
        runtime.register_env(&module)?;
    } else {
        let sibling = wasm.with_file_name("bash-web-env.wasm");
        if sibling.is_file() {
            runtime.register_lazy_env(sibling)?;
        }
    }
    let thread_stack = host_stack()? + (8 << 20);
    Arc::get_mut(&mut runtime).unwrap().thread_stack = thread_stack;
    let running = Arc::new(AtomicBool::new(true));
    let tick = running.clone();
    let ticker = std::thread::spawn(move || {
        while tick.load(Ordering::Relaxed) {
            std::thread::sleep(std::time::Duration::from_millis(10));
            engine.increment_epoch();
        }
    });
    let args = std::iter::once("bun".into()).chain(options.args).collect();
    struct Cleanup {
        runtime: Arc<process::Runtime>,
        running: Arc<AtomicBool>,
        ticker: Option<std::thread::JoinHandle<()>>,
    }
    impl Drop for Cleanup {
        fn drop(&mut self) {
            self.runtime.shutdown();
            self.running.store(false, Ordering::Relaxed);
            if let Some(ticker) = self.ticker.take() {
                let _ = ticker.join();
            }
        }
    }
    let _cleanup = Cleanup {
        runtime: runtime.clone(),
        running,
        ticker: Some(ticker),
    };
    let result = std::thread::Builder::new()
        .name("bun-wasm-guest".into())
        .stack_size(thread_stack)
        .spawn(move || {
            run_instance(
                runtime
                    .admit_root(Arc::default())
                    .map_err(|errno| anyhow::anyhow!("root admission failed: {errno}"))?,
                args,
                env,
                process::Stdio::inherited(),
            )
        })
        .context("starting the guest thread")?
        .join()
        // A guest-thread panic has printed its message; panic here too, so the exit code stays 101.
        .unwrap_or_else(|payload| std::panic::resume_unwind(payload));
    result.map(process::FinalOutcome::code)
}

fn run_instance(
    process_admission: process::AdmittedProcess,
    argv: Vec<String>,
    env: Vec<(String, String)>,
    stdio: process::Stdio,
) -> Result<process::FinalOutcome> {
    let module = process_admission.runtime().module.clone();
    run_module_instance(process_admission, &module, argv, env, stdio, None, false)
}

/// When launching `bash-web-shell.wasm` without a `/` preopen (such as the
/// default `cwd` mount or `--dir HOST::/project`), map the deepest matching
/// preopen to `/` for the shell child and return `(index, guest_prefix, remapped_cwd)`.
fn shell_root_remap(dirs: &[(PathBuf, String)], cwd: &str) -> Option<(usize, String, String)> {
    if dirs.iter().any(|(_, guest)| guest == "/") {
        return None;
    }
    let cwd_path = Path::new(cwd);
    let (index, guest, rest) = dirs
        .iter()
        .enumerate()
        .filter_map(|(index, (_, guest))| {
            let rest = cwd_path.strip_prefix(guest).ok()?;
            Some((guest.len(), index, guest, rest))
        })
        .max_by_key(|(len, _, _, _)| *len)
        .map(|(_, index, guest, rest)| (index, guest.clone(), rest))?;
    let remapped_cwd = if rest.as_os_str().is_empty() {
        "/".to_owned()
    } else {
        format!("/{}", rest.to_string_lossy())
    };
    Some((index, guest, remapped_cwd))
}

fn remap_shell_env(env: &mut Vec<(String, String)>, guest_prefix: &str, remapped_cwd: &str) {
    let prefix = guest_prefix.trim_end_matches('/');
    let mut saw_pwd = false;
    for (key, value) in env.iter_mut() {
        if key == "PWD" {
            *value = remapped_cwd.to_owned();
            saw_pwd = true;
            continue;
        }
        if key != "PATH" {
            continue;
        }
        let mut remapped = Vec::new();
        for entry in value.split(':') {
            if let Some(rest) = entry.strip_prefix(prefix)
                && rest.starts_with('/')
            {
                remapped.push(rest.to_owned());
            }
            remapped.push(entry.to_owned());
        }
        *value = remapped.join(":");
    }
    if !saw_pwd {
        env.push(("PWD".into(), remapped_cwd.to_owned()));
    }
}

fn run_module_instance(
    process_admission: process::AdmittedProcess,
    module: &Module,
    argv: Vec<String>,
    mut env: Vec<(String, String)>,
    stdio: process::Stdio,
    admission: Option<linked::Admission>,
    is_shell: bool,
) -> Result<process::FinalOutcome> {
    let runtime = process_admission.runtime();
    let cancel = process_admission.cancellation();
    if !env.iter().any(|(k, _)| k == "BUN_WASM_STACK_KIB") {
        env.push(("BUN_WASM_STACK_KIB".into(), GUEST_STACK_KIB.into()));
    }
    let mut cwd = env
        .iter()
        .find(|(key, _)| key == "PWD")
        .map_or_else(|| "/".into(), |(_, value)| value.clone());
    let shell_remap = is_shell
        .then(|| shell_root_remap(&runtime.dirs, &cwd))
        .flatten();
    if let Some((_, ref guest_prefix, ref remapped_cwd)) = shell_remap {
        remap_shell_env(&mut env, guest_prefix, remapped_cwd);
        cwd = remapped_cwd.clone();
    }
    let mut wasi = WasiCtxBuilder::new();
    wasi.args(&argv).envs(&env);
    stdio.install(&mut wasi, cancel.clone());
    for (index, (host, guest)) in runtime.dirs.iter().enumerate() {
        let mount_guest = match shell_remap {
            Some((remap_index, _, _)) if remap_index == index => "/",
            _ => guest.as_str(),
        };
        wasi.preopened_dir(host, mount_guest, DirPerms::all(), FilePerms::all())
            .with_context(|| format!("preopening {}", host.display()))?;
    }
    let selected = runtime.module_for(&argv, module)?;
    let member = runtime.linked.member(
        selected,
        process_admission.execution_id().get() as u32,
        admission,
    )?;
    // Wasmtime drops a Store's data before its instances. This lease of the group backing is
    // declared before the Store, so it outlives every instance that imports the group memory
    // (`Programs::instantiate`), on every return and unwind path.
    let _backing = member.as_ref().map(|member| member.group().memory_lease());
    let net = net::Net::new();
    let memory_limit = stdio.memory_limit;
    let mut processes = process::Processes::new(process_admission, stdio, net.notify());
    processes.join_memory_group(member.as_ref().map(shm::MemberLease::group));
    if let Some((_, guest_prefix, _)) = shell_remap {
        processes.set_shell_root_prefix(guest_prefix);
    }
    let watches = fs_watch::Watches::new(net.notify());
    let host = Host {
        nested: nested::State::default(),
        wasi: wasi.build_p1(),
        net,
        functions: Vec::new(),
        cancel: cancel.clone(),
        cwd,
        processes,
        watches,
        shm: member,
        limits: StoreLimitsBuilder::new()
            .memory_size(memory_limit)
            // One guest and bounded memory-sharing preview1 delegation adapters.
            .instances(40)
            .build(),
        memory: None,
        trace: std::env::var("BUN_WASM_TRACE").is_ok_and(|v| !v.is_empty() && v != "0"),
    };
    let mut store = Store::new(&runtime.engine, host);
    let outcome = run_store(&runtime, selected, &mut store, &cancel);
    settle(store);
    outcome
}

/// The guest ran on this thread, so it has physically stopped: destroy the Store's instances
/// first (`into_data`), then release the member's slot, memory and holds in its group.
fn settle(store: Store<Host>) {
    let mut host = store.into_data();
    let Some(member) = host.shm.take() else {
        return;
    };
    let group = member.group();
    let trace = host.trace;
    if trace {
        eprintln!("bun-wasm nested resources: {}", host.nested.snapshot());
        eprintln!(
            "bun-wasm group before physical stop: {:?}",
            group.snapshot()
        );
    }
    drop(host);
    member.physical_stopped();
    if trace {
        eprintln!("bun-wasm group after physical stop: {:?}", group.snapshot());
    }
}

fn run_store(
    runtime: &process::Runtime,
    selected: &Module,
    store: &mut Store<Host>,
    cancel: &Arc<process::Cancellation>,
) -> Result<process::FinalOutcome> {
    store.limiter(|host| &mut host.limits);
    store.set_epoch_deadline(1);
    let interruption = cancel.clone();
    store.epoch_deadline_callback(move |_| {
        interruption.check()?;
        Ok(UpdateDeadline::Continue(1))
    });
    let mut linker: Linker<Host> = Linker::new(&runtime.engine);
    p1::add_to_linker_sync(&mut linker, |host| &mut host.wasi)?;
    // Wasmtime's preview1 proc_exit rejects statuses >=126. This process host
    // instead uses the native byte-sized status, including ordinary exit143.
    // Normalizing here also keeps negative status values out of runtime_proc.wait's
    // control-code range; signal provenance comes only from Cancellation.
    linker.allow_shadowing(true);
    linker.func_wrap(
        "wasi_snapshot_preview1",
        "proc_exit",
        |status: i32| -> Result<()> { Err(I32Exit(i32::from(status as u8)).into()) },
    )?;
    linker.allow_shadowing(false);
    slots::add_import(&mut linker, &mut *store)?;
    slots::add_shell_imports(&mut linker)?;
    shm::add_imports(&mut linker)?;
    nested::add_imports(&mut linker)?;
    // SAFETY: run_module_instance holds the member's group backing lease (`_backing`) from
    // before this Store exists until after it is destroyed.
    let (instance, member) = unsafe {
        runtime
            .linked
            .instantiate(selected, &mut linker, &mut *store)
    }?;
    store.data_mut().memory = match &member {
        Some(member) => Some(guest::GuestMemory::Shared(member.memory().clone())),
        None => instance
            .get_memory(&mut *store, "memory")
            .map(guest::GuestMemory::Private),
    };
    slots::install(&mut *store, &instance)?;
    process::wasi::initialize(&linker, &mut *store)?;
    runtime
        .linked
        .initialize(selected, instance, member.as_ref(), &linker, &mut *store)?;

    let start = instance.get_typed_func::<(), ()>(&mut *store, "_start")?;
    if !cancel.mark_started() {
        return Ok(cancel.select(process::FinalOutcome::Exit(0)));
    }
    let result = start.call(&mut *store, ());
    let outcome = select_instance_outcome(result, cancel);
    if matches!(outcome, process::FinalOutcome::Exit(_)) {
        store
            .data_mut()
            .net
            .flush_closed(std::time::Duration::from_secs(2));
    }
    Ok(outcome)
}

fn select_instance_outcome(
    result: Result<()>,
    cancel: &process::Cancellation,
) -> process::FinalOutcome {
    use process::FinalOutcome;
    match result {
        Ok(()) => cancel.select(FinalOutcome::Exit(0)),
        Err(error) => match error.downcast_ref::<I32Exit>() {
            Some(exit) => cancel.select(FinalOutcome::Exit(exit.0)),
            None => {
                // Preserve the ordinary trap status unless KILL or an interruption
                // observed by epoch, poll, or stdio already selected signal death.
                let outcome = cancel.select(FinalOutcome::Exit(134));
                if matches!(outcome, FinalOutcome::Exit(_)) {
                    report_instance_trap(&error);
                }
                outcome
            }
        },
    }
}

fn report_instance_trap(error: &anyhow::Error) {
    if let Some(diagnostic) = nested::fatal_diagnostic(error) {
        eprintln!("bun-wasm: bun.wasm trapped: {diagnostic}");
        return;
    }
    eprintln!("bun-wasm: bun.wasm trapped: {error:?}");
}

fn main() -> ExitCode {
    // Threads that still hold the runtime at exit keep it from dropping; this removes its folder.
    let _executables = process::ProcessRoots;
    let options = match parse_args(std::env::args().skip(1)) {
        Ok(options) => options,
        Err(error) => {
            eprintln!("bun-wasm: {error:#}\n\n{USAGE}");
            return ExitCode::from(2);
        }
    };
    match run(options) {
        // Exit codes outside 0..=255 are truncated by the OS anyway.
        Ok(code) => ExitCode::from(code as u8),
        Err(error) => {
            eprintln!("bun-wasm: {error:#}");
            ExitCode::from(1)
        }
    }
}

#[cfg(test)]
mod startup_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use process::{Cancellation, FinalOutcome};

    /// Original minimal guest: import proc_exit, export memory, and call the
    /// import from _start. Encode directly so the test needs no WAT dependency.
    fn proc_exit_guest(status: i32) -> Vec<u8> {
        fn section(module: &mut Vec<u8>, id: u8, payload: &[u8]) {
            assert!(payload.len() < 128);
            module.extend_from_slice(&[id, payload.len() as u8]);
            module.extend_from_slice(payload);
        }
        let mut module = b"\0asm\x01\0\0\0".to_vec();
        section(&mut module, 1, &[2, 0x60, 1, 0x7f, 0, 0x60, 0, 0]);
        let mut import = vec![1, 22];
        import.extend_from_slice(b"wasi_snapshot_preview1");
        import.push(9);
        import.extend_from_slice(b"proc_exit");
        import.extend_from_slice(&[0, 0]);
        section(&mut module, 2, &import);
        section(&mut module, 3, &[1, 1]);
        section(&mut module, 5, &[1, 0, 1]);
        let mut exports = vec![2, 6];
        exports.extend_from_slice(b"_start");
        exports.extend_from_slice(&[0, 1, 6]);
        exports.extend_from_slice(b"memory");
        exports.extend_from_slice(&[2, 0]);
        section(&mut module, 7, &exports);
        let mut body = vec![0, 0x41]; // no locals; i32.const (signed LEB128)
        let mut remaining = status;
        loop {
            let byte = (remaining & 0x7f) as u8;
            remaining >>= 7;
            let done =
                (remaining == 0 && byte & 0x40 == 0) || (remaining == -1 && byte & 0x40 != 0);
            body.push(if done { byte } else { byte | 0x80 });
            if done {
                break;
            }
        }
        body.extend_from_slice(&[0x10, 0, 0x0b]); // call proc_exit; end
        let mut code = vec![1, body.len() as u8];
        code.extend_from_slice(&body);
        section(&mut module, 10, &code);
        module
    }

    #[test]
    fn real_wasi_proc_exit_preserves_ordinary_native_statuses() {
        let mut config = Config::new();
        config.epoch_interruption(true);
        let engine = Engine::new(&config).unwrap();
        for (status, expected) in [
            (23, 23),
            (126, 126),
            (143, 143),
            (255, 255),
            (-1, 255),
            (256, 0),
        ] {
            let module = Module::new(&engine, proc_exit_guest(status)).unwrap();
            let runtime = process::Runtime::new(engine.clone(), module, Vec::new()).unwrap();
            let outcome = run_instance(
                runtime.admit_root(Arc::default()).unwrap(),
                Vec::new(),
                Vec::new(),
                process::Stdio::inherited(),
            )
            .unwrap();
            assert_eq!(outcome, FinalOutcome::Exit(expected), "proc_exit({status})");
            assert_eq!(outcome.signal(), 0);
        }
    }

    /// Original standalone guest exercising the actual imports and preview1
    /// filesystem, rather than calling the host's methods directly.
    fn executable_access_guest() -> Vec<u8> {
        fn leb(bytes: &mut Vec<u8>, mut value: i32) {
            loop {
                let byte = (value & 0x7f) as u8;
                value >>= 7;
                let done = (value == 0 && byte & 0x40 == 0) || (value == -1 && byte & 0x40 != 0);
                bytes.push(if done { byte } else { byte | 0x80 });
                if done {
                    break;
                }
            }
        }
        fn section(wasm: &mut Vec<u8>, kind: u8, bytes: &[u8]) {
            wasm.push(kind);
            let mut length = bytes.len() as u32;
            loop {
                let byte = (length & 0x7f) as u8;
                length >>= 7;
                wasm.push(if length == 0 { byte } else { byte | 0x80 });
                if length == 0 {
                    break;
                }
            }
            wasm.extend_from_slice(bytes);
        }
        fn constant(bytes: &mut Vec<u8>, value: i32) {
            bytes.push(0x41);
            leb(bytes, value);
        }
        let mut wasm = b"\0asm\x01\0\0\0".to_vec();
        // (i32*5)->i32, i32->i32, ()->().
        section(
            &mut wasm,
            1,
            &[
                3, 0x60, 5, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 0,
                0,
            ],
        );
        let mut imports = vec![3];
        for (namespace, name, ty) in [
            ("runtime_proc", "access_start", 0),
            ("runtime_proc", "access_take", 1),
            ("wasi_snapshot_preview1", "path_filestat_get", 0),
        ] {
            imports.push(namespace.len() as u8);
            imports.extend_from_slice(namespace.as_bytes());
            imports.push(name.len() as u8);
            imports.extend_from_slice(name.as_bytes());
            imports.extend_from_slice(&[0, ty]);
        }
        section(&mut wasm, 2, &imports);
        section(&mut wasm, 3, &[1, 2]);
        section(&mut wasm, 5, &[1, 0, 1]);
        let mut exports = vec![2, 6];
        exports.extend_from_slice(b"memory");
        exports.extend_from_slice(&[2, 0, 6]);
        exports.extend_from_slice(b"_start");
        exports.extend_from_slice(&[0, 3]);
        section(&mut wasm, 7, &exports);
        let mut body = vec![1, 2, 0x7f]; // two i32 locals: request and result
        for value in [3, 0, 1056, 3, 2048] {
            constant(&mut body, value);
        }
        body.extend_from_slice(&[0x10, 2, 0x04, 0x40, 0x00, 0x0b]); // stat error traps
        constant(&mut body, 2064);
        body.extend_from_slice(&[0x2d, 0, 0]); // load file type
        constant(&mut body, 4);
        body.extend_from_slice(&[0x47, 0x04, 0x40, 0x00, 0x0b]);
        for value in [1024, 8, 1040, 1, 1] {
            constant(&mut body, value);
        }
        body.extend_from_slice(&[0x10, 0, 0x21, 0, 0x20, 0]);
        constant(&mut body, 0);
        body.extend_from_slice(&[0x4c, 0x04, 0x40, 0x00, 0x0b]); // request <= 0 traps
        body.extend_from_slice(&[0x03, 0x40, 0x20, 0, 0x10, 1, 0x22, 1]);
        constant(&mut body, -6);
        body.extend_from_slice(&[0x46, 0x0d, 0, 0x0b]); // retry EAGAIN
        body.extend_from_slice(&[0x20, 1, 0x04, 0x40, 0x00, 0x0b, 0x0b]);
        let mut code = vec![1];
        code.push(body.len() as u8);
        code.extend(body);
        section(&mut wasm, 10, &code);
        let mut data = vec![3];
        for (offset, bytes) in [(1024, b"/bin/bun".as_slice()), (1040, b"/"), (1056, b"bun")] {
            data.push(0);
            constant(&mut data, offset);
            data.push(0x0b);
            data.push(bytes.len() as u8);
            data.extend_from_slice(bytes);
        }
        section(&mut wasm, 11, &data);
        wasm
    }

    #[test]
    fn guest_observes_a_real_executable_and_takes_an_access_query() {
        let mut config = Config::new();
        config.epoch_interruption(true);
        let engine = Engine::new(&config).unwrap();
        let module = Module::new(&engine, executable_access_guest()).unwrap();
        let runtime = process::Runtime::new(engine, module, Vec::new()).unwrap();
        let outcome = run_instance(
            runtime.admit_root(Arc::default()).unwrap(),
            Vec::new(),
            Vec::new(),
            process::Stdio::inherited(),
        )
        .unwrap();
        runtime.shutdown();
        assert_eq!(outcome, FinalOutcome::Exit(0));
    }

    #[test]
    #[ignore = "requires WASI_SDK_PATH; run explicitly to verify the real wasi-libc scan"]
    fn real_wasi_libc_discovers_all_engine_preopens_and_stops() {
        let sdk = PathBuf::from(std::env::var_os("WASI_SDK_PATH").expect("source env.sh first"));
        let scratch =
            std::env::temp_dir().join(format!("bun-wasm-preopen-test-{}", std::process::id()));
        std::fs::create_dir(&scratch).unwrap();
        struct Cleanup(PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                std::fs::remove_dir_all(&self.0).unwrap();
            }
        }
        let _cleanup = Cleanup(scratch.clone());
        let wasm = scratch.join("preopen-scan.wasm");
        let output = std::process::Command::new(sdk.join("bin/clang"))
            .arg("--target=wasm32-wasip1")
            .arg("-O1")
            .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/preopen-scan.c"))
            .arg("-o")
            .arg(&wasm)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let mut config = Config::new();
        config.epoch_interruption(true);
        let engine = Engine::new(&config).unwrap();
        let module = Module::from_file(&engine, wasm).unwrap();
        let runtime =
            process::Runtime::new(engine, module, vec![(scratch.clone(), "/".into())]).unwrap();
        for name in ["quickjs", "jsc"] {
            runtime.register_engine(name, &runtime.module).unwrap();
        }
        let outcome = run_instance(
            runtime.admit_root(Arc::default()).unwrap(),
            Vec::new(),
            Vec::new(),
            process::Stdio::inherited(),
        );
        runtime.shutdown();
        assert_eq!(outcome.unwrap(), FinalOutcome::Exit(0));
    }

    #[test]
    fn engine_options_are_explicit_repeatable_and_strict() {
        let options = parse_args(
            [
                "--wasm=default.wasm",
                "--engine",
                "quickjs=qjs.wasm",
                "--engine=jsc=jsc.wasm",
                "--engine=spidermonkey=sm.wasm",
                "--",
                "run",
                "app.ts",
            ]
            .into_iter()
            .map(str::to_string),
        )
        .unwrap();
        assert_eq!(options.wasm, Some("default.wasm".into()));
        assert_eq!(
            options.engines,
            vec![
                ("quickjs".into(), "qjs.wasm".into()),
                ("jsc".into(), "jsc.wasm".into()),
                ("spidermonkey".into(), "sm.wasm".into())
            ]
        );
        assert_eq!(options.args, ["run", "app.ts"]);
        for args in [
            vec!["--engine"],
            vec!["--engine", "jsc"],
            vec!["--engine", "jsc="],
            vec!["--engine", "browser=b.wasm"],
            vec!["--engine", "hermes=h.wasm"],
            vec!["--engine=jsc=a", "--engine=jsc=b"],
        ] {
            assert!(parse_args(args.into_iter().map(str::to_string)).is_err());
        }
    }

    #[test]
    fn engine_paths_select_their_own_module_not_the_default() {
        let mut config = Config::new();
        config.epoch_interruption(true);
        let engine = Engine::new(&config).unwrap();
        let runtime = process::Runtime::new(
            engine.clone(),
            Module::new(&engine, proc_exit_guest(11)).unwrap(),
            Vec::new(),
        )
        .unwrap();
        runtime
            .register_engine(
                "quickjs",
                &Module::new(&engine, proc_exit_guest(22)).unwrap(),
            )
            .unwrap();
        runtime
            .register_engine("jsc", &Module::new(&engine, proc_exit_guest(33)).unwrap())
            .unwrap();
        let mut parent = process::Processes::new(
            runtime.clone().admit_root(Arc::default()).unwrap(),
            process::Stdio::inherited(),
            net::Net::new().notify(),
        );
        struct Cleanup(Arc<process::Runtime>);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                self.0.shutdown();
            }
        }
        let _cleanup = Cleanup(runtime);
        for (path, expected) in [
            ("/bin/bun", 11),
            ("/bin/node", 11),
            ("/opt/bun/quickjs/bin/bun", 22),
            ("/opt/bun/quickjs/bin/node", 22),
            ("/opt/bun/jsc/bin/bun", 33),
            ("/opt/bun/jsc/bin/node", 33),
        ] {
            let request = serde_json::to_vec(&serde_json::json!({ "executable": path, "argv": [path], "cwd": "/bin", "env": {}, "job": 0, "fds": [] })).unwrap();
            let pid = parent.spawn(&request);
            assert!(pid > 0, "{path}: {pid}");
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            loop {
                match parent.wait(pid) {
                    Err(process::AGAIN) => {
                        assert!(std::time::Instant::now() < deadline);
                        std::thread::yield_now();
                    }
                    result => {
                        assert_eq!(result, Ok(FinalOutcome::Exit(expected)), "{path}");
                        break;
                    }
                }
            }
        }
    }

    #[test]
    fn explicit_exit_143_is_not_a_requested_term() {
        let cancel = Cancellation::default();
        assert_eq!(cancel.signal(15, 2), 0);
        assert!(cancel.kill(15));
        assert_eq!(
            select_instance_outcome(Err(I32Exit(143).into()), &cancel),
            FinalOutcome::Exit(143)
        );
        assert!(!cancel.kill(9));
    }

    #[test]
    fn observed_term_survives_guest_error_conversion() {
        let cancel = Cancellation::default();
        assert!(cancel.kill(15));
        assert!(cancel.check().is_err());
        assert_eq!(
            select_instance_outcome(Err(I32Exit(1).into()), &cancel),
            FinalOutcome::Signal(15)
        );
    }

    #[test]
    fn accepted_kill_wins_before_an_explicit_exit() {
        let cancel = Cancellation::default();
        assert!(cancel.kill(9));
        assert_eq!(
            select_instance_outcome(Err(I32Exit(143).into()), &cancel),
            FinalOutcome::Signal(9)
        );
    }

    #[test]
    fn handled_term_does_not_relabel_an_unrelated_trap() {
        let cancel = Cancellation::default();
        assert_eq!(cancel.signal(15, 2), 0);
        assert!(cancel.kill(15));
        assert_eq!(
            select_instance_outcome(Err(anyhow::anyhow!("unreachable")), &cancel),
            FinalOutcome::Exit(134)
        );
    }

    #[test]
    fn default_int_preserves_signal_kind_even_if_guest_returns_zero() {
        let cancel = Cancellation::default();
        assert!(cancel.kill(2));
        let outcome = select_instance_outcome(Err(I32Exit(0).into()), &cancel);
        assert_eq!(outcome, FinalOutcome::Signal(2));
        assert_eq!(outcome.code(), 130);
    }

    #[test]
    fn handled_int_preserves_the_guests_own_zero_exit() {
        let cancel = Cancellation::default();
        assert_eq!(cancel.signal(2, 2), 0);
        assert!(cancel.kill(2));
        assert!(cancel.check().is_ok());
        assert_eq!(cancel.signal(0, 0), 2);
        assert_eq!(
            select_instance_outcome(Err(I32Exit(0).into()), &cancel),
            FinalOutcome::Exit(0)
        );
    }

    #[test]
    fn selected_success_rejects_late_kill() {
        let cancel = Cancellation::default();
        assert_eq!(
            select_instance_outcome(Ok(()), &cancel),
            FinalOutcome::Exit(0)
        );
        assert!(!cancel.kill(9));
        assert_eq!(
            cancel.select(FinalOutcome::Signal(9)),
            FinalOutcome::Exit(0)
        );
    }
}

#[cfg(test)]
mod spidermonkey_g2 {
    fn probe(core: &std::ffi::OsStr, tier: &str, oom: bool) {
        let mut args = vec![tier.into()];
        if oom {
            args.push("--oom".into());
        }
        let options = super::Options {
            wasm: Some(core.into()),
            args,
            ..Default::default()
        };
        assert_eq!(super::run(options).unwrap(), if oom { 134 } else { 0 });
    }
    #[test]
    #[ignore = "requires the separately built G2 VM probe, not a production engine"]
    fn real_side_loading() {
        let core = std::env::var_os("SPIDERMONKEY_G2_CORE").expect("SPIDERMONKEY_G2_CORE");
        for tier in ["interp", "pbl"] {
            probe(&core, tier, false);
            probe(&core, tier, true);
        }
    }
}
