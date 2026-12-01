mod descriptors;
mod executables;
mod identity;
mod pipe;
mod stdin;
mod stdio;
#[cfg(test)]
mod tests;
pub mod wasi;

pub use executables::ProcessRoots;
use identity::Membership;
pub use identity::{AdmittedProcess, ProcessKind};
pub use stdio::{Cancellation, FinalOutcome, Stdio};

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde::Deserialize;

use crate::net::Notify;
use descriptors::{Descriptors, Endpoint};

// Process descriptors are distinct from networking handles. No read/write slot
// dispatches by this boundary: only the runtime_proc descriptor ABI owns them.
pub const FIRST_HANDLE: i32 = 0x4000_0000;
pub const ACCES: i32 = -2;
pub const AGAIN: i32 = -6;
pub const BADF: i32 = -8;
pub const CHILD: i32 = -12;
pub const FAULT: i32 = -21;
pub const INTR: i32 = -27;
pub const INVAL: i32 = -28;
pub const IO: i32 = -29;
pub const NOENT: i32 = -44;
pub const NOSYS: i32 = -52;
pub const NOTDIR: i32 = -54;
pub const NOTSUP: i32 = -58;
const ROOT_JOB: i32 = i32::MAX;
pub const PERM: i32 = -63;
pub const PIPE: i32 = -64;
pub const SRCH: i32 = -71;
pub const NOTCAPABLE: i32 = -76;
// Waffle b1f2b7dd, proc/worker-client.ts:createWorkerProcessTransport defaults
// to 1024 directory slots and immediately reserves one for the root. Completed
// children retain a slot until consuming wait, just like the shared directory.
const PROCESS_CAPACITY: usize = 1024;
const MAX_ACCESS_REQUESTS: usize = 64;

fn bounded_spawn_detail(mut detail: String) -> String {
    let mut end = detail.len().min(4096);
    while !detail.is_char_boundary(end) {
        end -= 1;
    }
    detail.truncate(end);
    detail.shrink_to_fit();
    detail
}

pub(crate) fn validate_signal(signal: i32, probe: bool) -> Result<(), i32> {
    if (signal == 0 && probe) || ((1..=64).contains(&signal) && signal != 32 && signal != 33) {
        if (19..=22).contains(&signal) {
            Err(NOTSUP)
        } else {
            Ok(())
        }
    } else {
        Err(INVAL)
    }
}

pub struct Runtime {
    pub engine: wasmtime::Engine,
    pub module: wasmtime::Module,
    pub linked: crate::linked::Programs,
    pub tools_path: Option<std::path::PathBuf>,
    tools: std::sync::OnceLock<Result<wasmtime::Module, String>>,
    pub pm_path: Option<std::path::PathBuf>,
    pm: std::sync::OnceLock<Result<wasmtime::Module, String>>,
    pub dirs: Vec<(std::path::PathBuf, String)>,
    pub thread_stack: usize,
    executables: executables::Executables,
    next_access: AtomicU32,
    access_threads: Mutex<Vec<JoinHandle<()>>>,
    state: Mutex<Supervisor>,
}

#[derive(Default)]
struct Supervisor {
    next: u32,
    root_admitted: bool,
    stopping: bool,
    processes: HashMap<i32, Child>,
    // Retained ancestry is needed after an intermediate process/job is reaped.
    parents: HashMap<i32, i32>,
    jobs: HashMap<i32, Job>,
    reaped_jobs: HashSet<i32>,
}

impl Supervisor {
    /// Publish only after guest descriptor/context teardown. Like Waffle's safe-exit fence,
    /// collect completed orphans without discarding the job's independent leader outcome.
    fn complete(&mut self, pid: i32, outcome: FinalOutcome) {
        let child = self.processes.get_mut(&pid).expect("admitted child record");
        child.result = Some(outcome);
        if let Some(job) = self.jobs.get_mut(&child.job)
            && job.leader == pid
        {
            job.result = Some(outcome);
        }
        let orphans: Vec<_> = self
            .processes
            .iter()
            .filter_map(|(&pid, child)| {
                (child.result.is_some()
                    && child.parent != 0
                    && self
                        .processes
                        .get(&child.parent)
                        .is_none_or(|parent| parent.result.is_some()))
                .then_some(pid)
            })
            .collect();
        for pid in orphans {
            // The current thread may own this record; dropping its handle detaches only the
            // completed epilogue. Running descendants retain their records and shutdown joins.
            self.processes.remove(&pid);
        }
    }
}

struct Job {
    owner: i32,
    leader: i32,
    result: Option<FinalOutcome>,
}

struct Child {
    parent: i32,
    membership: Membership,
    job: i32,
    cancel: Arc<Cancellation>,
    result: Option<FinalOutcome>,
    thread: Option<JoinHandle<()>>,
}

struct ChildLaunch {
    request: Request,
    fds: Descriptors,
    startup: Result<executables::Resolved, i32>,
    memory_limit: usize,
    process_admission: AdmittedProcess,
    memory_admission: Option<crate::linked::Admission>,
    notify: Arc<Notify>,
}

impl ChildLaunch {
    fn run(self) {
        let runtime = self.process_admission.runtime();
        let pid = self.process_admission.execution_id().get();
        let notify = self.notify.clone();
        let outcome = self.outcome();
        runtime.state.lock().unwrap().complete(pid, outcome);
        notify.bump();
    }

    fn outcome(self) -> FinalOutcome {
        let cancel = self.process_admission.cancellation();
        let resolved = match self.startup {
            Ok(resolved) => resolved,
            Err(errno) => {
                drop(self.fds);
                return cancel.select_start_failure(
                    -errno,
                    format!(
                        "Cannot start {} in {} (WASI errno {})",
                        self.request.executable, self.request.cwd, -errno
                    ),
                );
            }
        };
        let is_shell = executables::SHELL_PATHS.contains(&resolved.path.as_str());
        let mut env = self.request.env;
        env.insert("BUNWASM_EXEC_PATH".into(), resolved.path);
        let stdio = Stdio {
            fds: self.fds,
            memory_limit: self.memory_limit,
        };
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            crate::run_module_instance(
                self.process_admission,
                &resolved.module,
                resolved.argv,
                env.into_iter().collect(),
                stdio,
                self.memory_admission,
                is_shell,
            )
        }))
        .unwrap_or_else(|_| Err(std::io::Error::other("child guest panicked").into()))
        .unwrap_or_else(|error| startup_failure(&error, &cancel, || std::io::stderr().lock()))
    }
}

impl Runtime {
    pub fn new(
        engine: wasmtime::Engine,
        module: wasmtime::Module,
        mut dirs: Vec<(std::path::PathBuf, String)>,
    ) -> anyhow::Result<Arc<Self>> {
        let executables = executables::Executables::new(&module)?;
        dirs.extend(executables.mounts());
        Ok(Arc::new(Self {
            engine,
            module,
            linked: crate::linked::Programs::default(),
            dirs,
            tools_path: None,
            tools: std::sync::OnceLock::new(),
            pm_path: None,
            pm: std::sync::OnceLock::new(),
            thread_stack: crate::THREAD_STACK,
            executables,
            next_access: AtomicU32::new(1),
            access_threads: Mutex::default(),
            state: Mutex::new(Supervisor {
                next: 1,
                jobs: [(
                    ROOT_JOB,
                    Job {
                        owner: 0,
                        leader: 0,
                        result: None,
                    },
                )]
                .into_iter()
                .collect(),
                ..Supervisor::default()
            }),
        }))
    }

    pub fn register_engine(&self, name: &str, module: &wasmtime::Module) -> anyhow::Result<()> {
        let (_, paths) = executables::ENGINE_PATHS
            .iter()
            .find(|(engine, _)| *engine == name)
            .ok_or_else(|| {
                anyhow::anyhow!("unknown engine {name:?}; expected quickjs, jsc or spidermonkey")
            })?;
        self.executables.register(paths, module)?;
        Ok(())
    }
    /// bash-web's shell guest at /bin/sh and /bin/bash, for package scripts, Bun.$ and bun exec.
    pub fn register_shell(&self, module: &wasmtime::Module) -> anyhow::Result<()> {
        self.executables
            .register(&executables::SHELL_PATHS, module)?;
        Ok(())
    }
    /// Lazily compile and run a sibling shell guest at /bin/sh and /bin/bash on first spawn.
    pub fn register_lazy_shell(&self, path: std::path::PathBuf) -> anyhow::Result<()> {
        self.executables
            .register_lazy(&executables::SHELL_PATHS, self.engine.clone(), path)?;
        Ok(())
    }

    pub fn virtual_root(&self) -> std::path::PathBuf {
        self.executables.virtual_root()
    }
    /// bash-web's env utility at /bin/env and /usr/bin/env, for `#!/usr/bin/env node` bins.
    pub fn register_env(&self, module: &wasmtime::Module) -> anyhow::Result<()> {
        self.executables.register(&executables::ENV_PATHS, module)?;
        Ok(())
    }
    /// Lazily compile and run a sibling env utility at /bin/env and /usr/bin/env on first spawn.
    pub fn register_lazy_env(&self, path: std::path::PathBuf) -> anyhow::Result<()> {
        self.executables
            .register_lazy(&executables::ENV_PATHS, self.engine.clone(), path)?;
        Ok(())
    }
    pub fn module_for<'a>(
        &'a self,
        argv: &[String],
        env: &[(String, String)],
        base: &'a wasmtime::Module,
    ) -> anyhow::Result<&'a wasmtime::Module> {
        let executable = argv.first().map_or("", String::as_str);
        if crate::tool_args::is_non_bun(executable) {
            return Ok(base);
        }
        let bun_options_env = env
            .iter()
            .rev()
            .find(|(key, _)| key == "BUN_OPTIONS")
            .map(|(_, value)| value.as_str());
        let rest =
            crate::tool_args::with_bun_options(argv.get(1..).unwrap_or_default(), bun_options_env);
        if crate::tool_args::before_command(&rest).is_some() {
            return load_auxiliary_module(&self.engine, &self.tools, &self.tools_path, "tools");
        }
        if crate::tool_args::is_pm_command(&rest) {
            return load_auxiliary_module(&self.engine, &self.pm, &self.pm_path, "pm");
        }
        Ok(base)
    }

    /// Root teardown owns every still-running child, even if its direct parent
    /// has exited. Keep epoch ticking until they have all joined.
    pub fn shutdown(&self) {
        let threads = {
            let mut state = self.state.lock().unwrap();
            state.stopping = true;
            for child in state.processes.values() {
                child.cancel.kill(9);
            }
            state
                .processes
                .values_mut()
                .filter_map(|child| child.thread.take())
                .collect::<Vec<_>>()
        };
        for thread in threads {
            let _ = thread.join();
        }
        self.state.lock().unwrap().processes.clear();
        for thread in self.access_threads.lock().unwrap().drain(..) {
            let _ = thread.join();
        }
    }
}

fn load_auxiliary_module<'a>(
    engine: &wasmtime::Engine,
    slot: &'a std::sync::OnceLock<Result<wasmtime::Module, String>>,
    path: &Option<std::path::PathBuf>,
    label: &str,
) -> anyhow::Result<&'a wasmtime::Module> {
    let loaded = slot.get_or_init(|| {
        let path = path
            .as_ref()
            .ok_or_else(|| format!("{label} artifact path is unavailable"))?;
        wasmtime::Module::from_file(engine, path)
            .map_err(|error| format!("loading {}: {error}", path.display()))
    });
    loaded
        .as_ref()
        .map_err(|message| anyhow::anyhow!("{message}"))
}

// This is Waffle's proc/types.ts SpawnRequest plus the Bun worker extension.
// Cross-language valid/invalid examples live in runtime-proc-spawn-requests.json.
#[derive(Debug, Deserialize)]
pub struct Request {
    pub executable: String,
    pub argv: Vec<String>,
    pub cwd: String,
    pub env: BTreeMap<String, String>,
    pub job: f64,
    pub fds: Vec<Binding>,
    #[serde(default, rename = "processKind")]
    pub process_kind: ProcessKind,
    #[serde(default)]
    worker: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
pub struct Binding {
    #[serde(deserialize_with = "descriptor_number")]
    pub child: i32,
    #[serde(deserialize_with = "descriptor_number")]
    pub parent: i32,
}

fn descriptor_number<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<i32, D::Error> {
    let value = f64::deserialize(deserializer)?;
    if value.fract() != 0.0 || !(0.0..=i32::MAX as f64).contains(&value) {
        return Err(serde::de::Error::custom(
            "descriptor must be an integer in 0..=i32::MAX",
        ));
    }
    Ok(value as i32)
}

impl Request {
    fn decode(meta: &[u8]) -> Result<Self, i32> {
        let request: Self = serde_json::from_slice(meta).map_err(|_| INVAL)?;
        if request.executable.is_empty()
            || request.cwd.is_empty()
            || (request.job < -1.0 || request.job.fract() != 0.0)
            || request
                .fds
                .iter()
                .any(|binding| binding.child < 0 || binding.parent < 0)
        {
            return Err(INVAL);
        }
        Ok(request)
    }
}

pub struct Processes {
    runtime: Arc<Runtime>,
    pub pid: i32,
    membership: Membership,
    fds: Descriptors,
    inherited: Vec<i32>,
    next: u32,
    notify: Arc<Notify>,
    cancel: Arc<Cancellation>,
    access: HashMap<i32, Arc<Mutex<AccessState>>>,
    spawn_detail: String,
    /// The memory group this process is a member of; its workers join it.
    memory_group: Option<crate::shm::MemoryGroup>,
    /// Per-instance preopens when a shell child adds a virtual `/` mount.
    instance_dirs: Option<Vec<(std::path::PathBuf, String)>>,
    /// Actual Wasmtime descriptor of the virtual `/` mount, when present.
    virtual_root_fd: Option<i32>,
}

enum AccessState {
    Pending,
    Complete(i32),
    Cancelled,
}

impl Drop for Processes {
    fn drop(&mut self) {
        for request in self.access.values() {
            *request.lock().unwrap() = AccessState::Cancelled;
        }
    }
}

impl Processes {
    pub fn new(admission: AdmittedProcess, stdio: Stdio, notify: Arc<Notify>) -> Self {
        for endpoint in stdio.fds.values() {
            endpoint.observe(&notify);
        }
        let mut inherited: Vec<i32> = stdio.fds.keys().copied().collect();
        inherited.sort_unstable();
        let next = stdio
            .fds
            .keys()
            .map(|fd| *fd as u32 + 1)
            .max()
            .unwrap_or(0)
            .max(FIRST_HANDLE as u32);
        Self {
            runtime: admission.runtime,
            pid: admission.execution.get(),
            membership: admission.membership,
            fds: stdio.fds,
            inherited,
            next,
            notify,
            cancel: admission.cancel,
            access: HashMap::new(),
            spawn_detail: String::new(),
            memory_group: None,
            instance_dirs: None,
            virtual_root_fd: None,
        }
    }

    /// Record the memory group this process joined, so the workers it spawns join it too.
    pub fn join_memory_group(&mut self, group: Option<crate::shm::MemoryGroup>) {
        self.memory_group = group;
    }

    /// Record per-instance preopens and virtual `/` descriptor for a shell child.
    pub fn set_instance_mounts(
        &mut self,
        dirs: Vec<(std::path::PathBuf, String)>,
        virtual_root_fd: i32,
    ) {
        self.instance_dirs = Some(dirs);
        self.virtual_root_fd = Some(virtual_root_fd);
    }

    pub fn virtual_root_fd(&self) -> Option<i32> {
        self.virtual_root_fd
    }

    /// Native metadata work runs off the import stack, with caller-owned,
    /// monotonic IDs and result-before-readiness publication.
    pub fn access_start(&mut self, path: &str, cwd: &str, mode: i32) -> i32 {
        if mode != 1
            || path.is_empty()
            || path.contains('\0')
            || !cwd.starts_with('/')
            || cwd.contains('\0')
        {
            return INVAL;
        }
        if self.access.len() >= MAX_ACCESS_REQUESTS {
            return AGAIN;
        }
        let Ok(id) =
            self.runtime
                .next_access
                .try_update(Ordering::Relaxed, Ordering::Relaxed, |id| {
                    (id <= i32::MAX as u32).then(|| id + 1)
                })
        else {
            return AGAIN;
        };
        let id = id as i32;
        let request = Arc::new(Mutex::new(AccessState::Pending));
        let (slot, runtime, notify) = (request.clone(), self.runtime.clone(), self.notify.clone());
        let (path, cwd) = (path.to_string(), cwd.to_string());
        let thread = std::thread::Builder::new()
            .name("bun-wasm-access".into())
            .spawn(move || {
                let result = runtime.executables.access(&path, &cwd, &runtime.dirs);
                let mut state = slot.lock().unwrap();
                if matches!(*state, AccessState::Pending) {
                    *state = AccessState::Complete(result);
                    notify.bump();
                }
            });
        let Ok(thread) = thread else {
            return AGAIN;
        };
        let mut threads = self.runtime.access_threads.lock().unwrap();
        threads.retain(|thread| !thread.is_finished());
        threads.push(thread);
        self.access.insert(id, request);
        id
    }

    pub fn access_take(&mut self, id: i32) -> i32 {
        let Some(request) = self.access.get(&id) else {
            return BADF;
        };
        let result = match *request.lock().unwrap() {
            AccessState::Pending => return AGAIN,
            AccessState::Complete(result) => result,
            AccessState::Cancelled => return BADF,
        };
        self.access.remove(&id);
        result
    }

    pub fn access_cancel(&mut self, id: i32) -> i32 {
        let Some(request) = self.access.remove(&id) else {
            return BADF;
        };
        *request.lock().unwrap() = AccessState::Cancelled;
        0
    }

    fn access_ready(&self, id: i32) -> Result<bool, i32> {
        let request = self.access.get(&id).ok_or(BADF)?;
        Ok(matches!(*request.lock().unwrap(), AccessState::Complete(_)))
    }

    fn require_handles(&self, count: usize) -> Result<(), i32> {
        let available = (i32::MAX as u32 + 1).saturating_sub(self.next) as usize;
        if count > available {
            Err(AGAIN)
        } else {
            Ok(())
        }
    }

    fn insert(&mut self, endpoint: Arc<Endpoint>) -> i32 {
        let fd = self.next as i32;
        self.next += 1;
        self.fds.insert(fd, endpoint);
        fd
    }

    pub fn pipe(&mut self) -> Result<[i32; 2], i32> {
        self.require_handles(2)?;
        let [read, write] = Endpoint::pair(self.notify.clone());
        Ok([self.insert(read), self.insert(write)])
    }

    pub fn dup(&mut self, fd: i32) -> i32 {
        let Some(endpoint) = self.fds.get(&fd).map(Endpoint::duplicate) else {
            return BADF;
        };
        if let Err(error) = self.require_handles(1) {
            return error;
        }
        self.insert(endpoint)
    }

    /// File descriptors share our external namespace. Like process renumber,
    /// reserving a file handle advances the monotonic allocator past that id.
    pub fn reserve_file(&mut self, fd: i32) {
        self.next = self.next.max(fd as u32 + 1);
    }

    /// The preopens: host directory and guest path, in descriptor order from 3.
    pub fn dirs(&self) -> &[(std::path::PathBuf, String)] {
        self.instance_dirs.as_deref().unwrap_or(&self.runtime.dirs)
    }

    pub fn poll_readiness(&self, fd: i32, write: bool) -> Result<(bool, bool, u64), i32> {
        let endpoint = descriptors::get(&self.fds, fd)?;
        if endpoint.fdstat().2 & (1u64 << if write { 6 } else { 1 }) == 0 {
            return Err(NOTCAPABLE);
        }
        endpoint.poll_readiness(write, &self.notify)
    }

    pub fn inherited_fd(&self, index: u32) -> i32 {
        self.inherited.get(index as usize).copied().unwrap_or(NOENT)
    }

    pub fn owns(&self, fd: i32) -> bool {
        self.fds.contains_key(&fd)
    }

    pub(crate) fn endpoint(&self, fd: i32) -> Option<Arc<Endpoint>> {
        self.fds.get(&fd).cloned()
    }

    pub fn close(&mut self, fd: i32) -> i32 {
        if self.fds.remove(&fd).is_some() {
            0
        } else {
            BADF
        }
    }

    pub fn renumber(&mut self, from: i32, to: i32) -> i32 {
        if to < 0 {
            return INVAL;
        }
        let Some(endpoint) = self.fds.remove(&from) else {
            return BADF;
        };
        self.fds.insert(to, endpoint);
        self.next = self.next.max(to as u32 + 1);
        0
    }

    pub fn fd_kind(&self, fd: i32) -> i32 {
        self.fds.get(&fd).map_or(BADF, |endpoint| endpoint.kind())
    }

    /// Adopt a promoted regular-file endpoint at its existing external descriptor number.
    pub(crate) fn adopt_file(&mut self, fd: i32, endpoint: Arc<Endpoint>) {
        self.fds.insert(fd, endpoint);
        self.next = self.next.max(fd as u32 + 1);
    }

    pub fn is_file(&self, fd: i32) -> bool {
        self.fds
            .get(&fd)
            .is_some_and(|endpoint| endpoint.is_file() || endpoint.is_null() || endpoint.is_dir())
    }

    pub fn is_dir(&self, fd: i32) -> bool {
        self.fds.get(&fd).is_some_and(|endpoint| endpoint.is_dir())
    }

    pub fn readdir(&self, fd: i32, buf: &mut [u8], cookie: u64) -> Result<usize, i32> {
        descriptors::get(&self.fds, fd)?.readdir(buf, cookie)
    }

    pub fn file_inode(&self, fd: i32) -> Option<u64> {
        self.fds.get(&fd).and_then(|endpoint| endpoint.file_inode())
    }

    pub fn seek(&self, fd: i32, offset: i64, whence: i32) -> Result<u64, i32> {
        descriptors::get(&self.fds, fd)?.seek(offset, whence)
    }

    pub fn tell(&self, fd: i32) -> Result<u64, i32> {
        descriptors::get(&self.fds, fd)?.tell()
    }

    pub fn pread(&self, fd: i32, bytes: &mut [u8], offset: u64) -> i32 {
        match descriptors::get(&self.fds, fd) {
            Ok(endpoint) => endpoint.pread(bytes, offset),
            Err(error) => error,
        }
    }

    pub fn pwrite(&self, fd: i32, bytes: &[u8], offset: u64) -> i32 {
        match descriptors::get(&self.fds, fd) {
            Ok(endpoint) => endpoint.pwrite(bytes, offset),
            Err(error) => error,
        }
    }

    pub fn advise(&self, fd: i32) -> i32 {
        match descriptors::get(&self.fds, fd) {
            Ok(endpoint) => endpoint.advise(),
            Err(error) => error,
        }
    }

    pub fn sync(&self, fd: i32, data_only: bool) -> i32 {
        match descriptors::get(&self.fds, fd) {
            Ok(endpoint) => endpoint.sync(data_only),
            Err(error) => error,
        }
    }

    pub fn set_size(&self, fd: i32, size: u64) -> i32 {
        match descriptors::get(&self.fds, fd) {
            Ok(endpoint) => endpoint.set_size(size),
            Err(error) => error,
        }
    }

    pub fn allocate(&self, fd: i32, offset: u64, len: u64) -> i32 {
        match descriptors::get(&self.fds, fd) {
            Ok(endpoint) => endpoint.allocate(offset, len),
            Err(error) => error,
        }
    }

    pub fn set_flags(&self, fd: i32, flags: u16) -> i32 {
        match descriptors::get(&self.fds, fd) {
            Ok(endpoint) => endpoint.set_flags(flags),
            Err(error) => error,
        }
    }

    pub fn set_rights(&self, fd: i32, base: u64, inheriting: u64) -> i32 {
        match descriptors::get(&self.fds, fd) {
            Ok(endpoint) => endpoint.set_rights(base, inheriting),
            Err(error) => error,
        }
    }

    pub fn set_times(&self, fd: i32, atim: u64, mtim: u64, fst_flags: u32) -> i32 {
        match descriptors::get(&self.fds, fd) {
            Ok(endpoint) => endpoint.set_times(atim, mtim, fst_flags),
            Err(error) => error,
        }
    }

    pub fn fdstat(&self, fd: i32) -> Option<(u8, u16, u64, u64)> {
        self.fds.get(&fd).map(|endpoint| endpoint.fdstat())
    }

    pub fn filestat(&self, fd: i32) -> Option<Result<[u8; 64], i32>> {
        self.fds.get(&fd).map(|endpoint| endpoint.filestat())
    }

    pub fn read(&self, fd: i32, bytes: &mut [u8]) -> i32 {
        match descriptors::get(&self.fds, fd) {
            Ok(endpoint) => endpoint.read(bytes, &self.notify),
            Err(error) => error,
        }
    }

    pub fn write(&self, fd: i32, bytes: &[u8]) -> i32 {
        match descriptors::get(&self.fds, fd) {
            Ok(endpoint) => endpoint.write(bytes, &self.notify),
            Err(error) => error,
        }
    }

    pub fn spawn(&mut self, meta: &[u8]) -> i32 {
        self.spawn_detail.clear();
        match self.start(meta) {
            Ok(pid) => pid,
            Err(error) => {
                if self.spawn_detail.is_empty() {
                    self.spawn_detail = format!("Process spawn failed (WASI errno {})", -error);
                }
                error
            }
        }
    }

    pub fn exec_unsupported(&mut self) -> i32 {
        self.spawn_detail = "Native process image replacement is not supported".into();
        NOTSUP
    }

    pub fn spawn_error(&self, pid: i32) -> Result<String, i32> {
        if pid < 0 {
            return Err(INVAL);
        }
        let state = self.runtime.state.lock().unwrap();
        if state.stopping
            || self.cancel.is_finished()
            || state
                .processes
                .get(&self.pid)
                .is_none_or(|caller| caller.result.is_some())
        {
            return Err(SRCH);
        }
        if pid == 0 {
            return Ok(self.spawn_detail.clone());
        }
        let child = state
            .processes
            .get(&pid)
            .filter(|child| child.parent == self.pid);
        Ok(child.ok_or(CHILD)?.cancel.spawn_error())
    }

    pub fn spawn_fault(&mut self) -> i32 {
        self.spawn_detail = "Invalid spawn descriptor memory".into();
        FAULT
    }

    fn start(&mut self, meta: &[u8]) -> Result<i32, i32> {
        let mut request = Request::decode(meta)?;
        if request.job > i32::MAX as f64 {
            return Err(SRCH);
        }
        let mut fds = Descriptors::new();
        for binding in &request.fds {
            if fds.contains_key(&binding.child) {
                return Err(INVAL);
            }
            // Never drop an unhandable filesystem fd (such as a directory) or substitute stdio.
            fds.insert(
                binding.child,
                descriptors::get(&self.fds, binding.parent)?.duplicate(),
            );
        }
        let cwd = std::path::Path::new(&request.cwd);
        let mapped = self
            .runtime
            .dirs
            .iter()
            .filter_map(|(host, guest)| {
                cwd.strip_prefix(guest)
                    .ok()
                    .map(|rest| (guest.len(), host.join(rest)))
            })
            .max_by_key(|(length, _)| *length)
            .map(|(_, path)| path);
        if !cwd.is_absolute()
            || cwd
                .components()
                .any(|component| matches!(component, std::path::Component::ParentDir))
        {
            return Err(INVAL);
        }
        // Revalidate the executable independently of an earlier access query. Startup failures
        // own an ordinary child record, with descriptors released before its typed publication.
        let startup = self
            .runtime
            .executables
            .resolve(
                &request.executable,
                &request.cwd,
                &self.runtime.dirs,
                request.argv.clone(),
            )
            .map_err(|errno| match errno {
                NOENT | ACCES | NOTDIR | -45 | -48 | AGAIN | IO => errno,
                PERM => ACCES,
                _ => IO,
            })
            .and_then(|module| {
                let path = mapped.ok_or(NOENT)?;
                let metadata = path.metadata().map_err(|error| -startup_io_errno(&error))?;
                if !metadata.is_dir() {
                    return Err(NOTDIR);
                }
                Ok(module)
            });
        let cancel = Arc::new(Cancellation::default());
        // Admission and thread-handle publication are one supervisor operation.
        // A very fast child can finish only after this lock is released.
        let mut state = self.runtime.state.lock().unwrap();
        if request.job > 0.0 && !state.jobs.contains_key(&(request.job as i32)) {
            return Err(SRCH);
        }
        if request.job > 0.0
            && state.jobs[&(request.job as i32)].result.is_some()
            && state
                .processes
                .values()
                .filter(|child| child.job == request.job as i32)
                .all(|child| child.result.is_some())
        {
            return Err(CHILD);
        }
        let kind = request.process_kind;
        let (execution, membership) = state.admit(self.pid, kind)?;
        let pid = execution.get();
        let process_admission = self
            .runtime
            .admission(execution, membership, cancel.clone());
        // A group member's worker reserves its slot before its thread exists (W1).
        let admission = match &startup {
            Ok(resolved) => self.runtime.linked.worker_admission(
                self.memory_group.as_ref(),
                request.worker.is_some(),
                &resolved.module,
                pid as u32,
            )?,
            Err(_) => None,
        };
        let job = if request.job > 0.0 {
            request.job as i32
        } else {
            pid
        };
        let memory_limit = request
            .worker
            .as_ref()
            .and_then(|limits| limits.get("memoryLimitMb"))
            .and_then(serde_json::Value::as_u64)
            .map(|mb| {
                usize::try_from(mb)
                    .unwrap_or(usize::MAX)
                    .saturating_mul(1 << 20)
            })
            .unwrap_or(stdio::DEFAULT_MEMORY_LIMIT);
        request.env.insert("PWD".into(), request.cwd.clone());
        let new_job = request.job <= 0.0;
        let launch = ChildLaunch {
            request,
            fds,
            startup,
            memory_limit,
            process_admission,
            memory_admission: admission,
            notify: self.notify.clone(),
        };
        let thread = std::thread::Builder::new()
            .name("bun-wasm-child".into())
            .stack_size(self.runtime.thread_stack)
            .spawn(move || launch.run());
        let thread = match thread {
            Ok(thread) => thread,
            Err(error) => {
                self.spawn_detail = bounded_spawn_detail(error.to_string());
                return Err(AGAIN);
            }
        };
        if new_job {
            state.jobs.insert(
                job,
                Job {
                    owner: self.pid,
                    leader: pid,
                    result: None,
                },
            );
        }
        state.parents.insert(pid, self.pid);
        state.processes.insert(
            pid,
            Child {
                parent: self.pid,
                membership,
                job,
                cancel,
                result: None,
                thread: Some(thread),
            },
        );
        Ok(pid)
    }

    pub fn job_of(&self, pid: i32) -> i32 {
        let pid = if pid == 0 { self.pid } else { pid };
        self.runtime
            .state
            .lock()
            .unwrap()
            .processes
            .get(&pid)
            .map_or(SRCH, |child| child.job)
    }

    /// Non-consuming observation; terminal selection need not be safely published yet.
    pub fn start_status(&self, pid: i32) -> i32 {
        let state = self.runtime.state.lock().unwrap();
        state
            .processes
            .get(&pid)
            .filter(|child| child.parent == self.pid)
            .map_or(CHILD, |child| child.cancel.start_status())
    }

    /// Readiness observation never collects a child; only a successful wait does.
    fn child_outcome(&self, pid: i32) -> Result<FinalOutcome, i32> {
        let state = self.runtime.state.lock().unwrap();
        state
            .processes
            .get(&pid)
            .filter(|child| child.parent == self.pid)
            .ok_or(CHILD)?
            .result
            .ok_or(AGAIN)
    }

    /// Collect a completed direct child exactly once, retaining its job's leader outcome.
    pub fn wait(&self, pid: i32) -> Result<FinalOutcome, i32> {
        let (outcome, thread) = {
            let mut state = self.runtime.state.lock().unwrap();
            let child = state
                .processes
                .get(&pid)
                .filter(|child| child.parent == self.pid)
                .ok_or(CHILD)?;
            let outcome = child.result.ok_or(AGAIN)?;
            let child = state.processes.remove(&pid).unwrap();
            (outcome, child.thread)
        };
        if let Some(thread) = thread {
            let _ = thread.join();
        }
        Ok(outcome)
    }

    fn authorized_job<'a>(&self, state: &'a Supervisor, job: i32) -> Result<&'a Job, i32> {
        let job = state.jobs.get(&job).ok_or_else(|| {
            if state.reaped_jobs.contains(&job) {
                CHILD
            } else {
                SRCH
            }
        })?;
        let mut owner = job.owner;
        loop {
            if owner == self.pid {
                return Ok(job);
            }
            if owner == 0 {
                return Err(PERM);
            }
            owner = *state.parents.get(&owner).ok_or(PERM)?;
        }
    }

    fn job_empty(&self, job: i32) -> Result<bool, i32> {
        let state = self.runtime.state.lock().unwrap();
        let record = self.authorized_job(&state, job)?;
        Ok(record.result.is_some()
            && state
                .processes
                .values()
                .filter(|child| child.job == job)
                .all(|child| child.result.is_some()))
    }

    /// Flags: 0 waits, 1 polls, 2 is Waffle's CLEANUP wait, which a pending handled signal does
    /// not interrupt and which cannot wait for the caller's own job.
    pub fn wait_job(&self, job: i32, flags: i32) -> Result<FinalOutcome, i32> {
        if !(0..=2).contains(&flags) || (flags == 2 && job == self.job_of(0)) {
            return Err(INVAL);
        }
        loop {
            if self.job_empty(job)? {
                let mut state = self.runtime.state.lock().unwrap();
                // Another ancestor may have reaped while the lock was released.
                let result = self.authorized_job(&state, job)?.result.ok_or(AGAIN)?;
                if state
                    .processes
                    .values()
                    .any(|child| child.job == job && child.result.is_none())
                {
                    continue;
                }
                let pids: Vec<i32> = state
                    .processes
                    .iter()
                    .filter_map(|(&pid, child)| (child.job == job).then_some(pid))
                    .collect();
                for pid in pids {
                    let mut child = state.processes.remove(&pid).unwrap();
                    if let Some(thread) = child.thread.take() {
                        let _ = thread.join();
                    }
                }
                state.jobs.remove(&job);
                state.reaped_jobs.insert(job);
                return Ok(result);
            }
            if flags == 1 {
                return Err(AGAIN);
            }
            let stopped = if flags == 2 {
                self.cancel.check().is_err()
            } else {
                self.cancel.interrupted()
            };
            if stopped {
                return Err(INTR);
            }
            // Signals use their own wake state; rescan them within 10ms without
            // consuming pending delivery or keeping the supervisor locked.
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn controls(&self, state: &Supervisor, target_pid: i32) -> bool {
        let mut target = target_pid;
        while target != self.pid {
            let Some(&parent) = state.parents.get(&target) else {
                return false;
            };
            target = parent;
        }
        true
    }

    pub fn kill(&self, pid: i32, signal: i32) -> i32 {
        if let Err(error) = validate_signal(signal, true) {
            return error;
        }
        let state = self.runtime.state.lock().unwrap();
        let Some(child) = state.processes.get(&pid) else {
            return SRCH;
        };
        if !self.controls(&state, pid) {
            return PERM;
        }
        if signal == 0 {
            return 0;
        }
        child.cancel.kill(signal);
        self.notify.bump();
        0
    }

    pub fn probe_process(&self, process_id: i32) -> i32 {
        let state = self.runtime.state.lock().unwrap();
        if !state.processes.contains_key(&self.pid) || self.cancel.is_finished() {
            return SRCH;
        }
        if process_id <= 0 {
            return SRCH;
        }
        let mut found = false;
        for (&exec_pid, child) in &state.processes {
            if child.membership.identity().pair().0 != process_id {
                continue;
            }
            found = true;
            if self.controls(&state, exec_pid) {
                return 0;
            }
        }
        if found { PERM } else { SRCH }
    }

    pub fn kill_job(&self, job: i32, signal: i32) -> i32 {
        if let Err(error) = validate_signal(signal, true) {
            return error;
        }
        let state = self.runtime.state.lock().unwrap();
        let Some(record) = state.jobs.get(&job) else {
            return SRCH;
        };
        if record.owner != self.pid {
            return PERM;
        }
        if signal == 0 {
            return 0;
        }
        for child in state.processes.values().filter(|child| child.job == job) {
            child.cancel.kill(signal);
        }
        self.notify.bump();
        0
    }

    /// Poll is level-triggered and never consumes a child or job result.
    pub fn poll(&self, subscriptions: &[u8], timeout: i32) -> Result<Vec<u8>, i32> {
        self.poll_with_files(subscriptions, timeout, |_| false)
    }

    /// Native filesystem operations are synchronous, so local files and
    /// directories are immediately ready just like canonical file resources.
    pub fn poll_with_files(
        &self,
        subscriptions: &[u8],
        timeout: i32,
        is_file: impl Fn(i32) -> bool,
    ) -> Result<Vec<u8>, i32> {
        if timeout < -1 || !subscriptions.len().is_multiple_of(16) {
            return Err(INVAL);
        }
        if subscriptions
            .as_chunks::<16>()
            .0
            .iter()
            .any(|sub| u32::from_le_bytes(sub[..4].try_into().unwrap()) > 6)
        {
            return Err(INVAL);
        }
        let deadline =
            (timeout >= 0).then(|| Instant::now() + Duration::from_millis(timeout as u64));
        loop {
            let seen = self.notify.generation();
            if self.cancel.interrupted() {
                return Ok(Vec::new());
            }
            let mut events = Vec::new();
            for sub in subscriptions.as_chunks::<16>().0.iter() {
                let kind = u32::from_le_bytes(sub[..4].try_into().unwrap());
                let id = i32::from_le_bytes(sub[4..8].try_into().unwrap());
                let (ready, hangup) = match kind {
                    0 | 1 if is_file(id) || self.is_file(id) => (true, false),
                    0 | 1 => descriptors::get(&self.fds, id)?.readiness(kind == 1, &self.notify),
                    2 => match self.child_outcome(id) {
                        Ok(_) => (true, false),
                        Err(AGAIN) => (false, false),
                        Err(error) => return Err(error),
                    },
                    3 => return Err(NOSYS), // native WASI filesystem I/O completes synchronously
                    4 => (self.job_empty(id)?, false),
                    5 => (self.access_ready(id)?, false),
                    6 => match self.start_status(id) {
                        AGAIN => (false, false),
                        CHILD => return Err(CHILD),
                        _ => (true, false),
                    },
                    _ => return Err(INVAL),
                };
                if ready || hangup {
                    events.extend_from_slice(&sub[8..16]);
                    events.extend_from_slice(&kind.to_le_bytes());
                    events.extend_from_slice(&u32::from(hangup).to_le_bytes());
                }
            }
            if !events.is_empty() || deadline.is_some_and(|deadline| Instant::now() >= deadline) {
                return Ok(events);
            }
            let left = deadline.map_or(Duration::from_millis(10), |deadline| {
                deadline
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(10))
            });
            // Pipe wakers and child completions bump `notify`, ending the wait at once. Changes
            // that do not (cancellation, write space) keep the 10 ms rescan bound.
            self.notify.wait_past(seen, left);
        }
    }
}

/// Classify a child error after its Store and descriptors have physically stopped.
pub(crate) fn startup_failure<W: std::io::Write>(
    error: &anyhow::Error,
    cancellation: &Cancellation,
    diagnostics: impl FnOnce() -> W,
) -> FinalOutcome {
    let errno = error
        .chain()
        .find_map(|cause| cause.downcast_ref::<std::io::Error>())
        .map(startup_io_errno)
        .unwrap_or(45); // ENOEXEC: invalid module/entry point.
    let outcome = cancellation.select_start_failure(errno, format!("{error:#}"));
    if matches!(outcome, FinalOutcome::StartFailed(_)) {
        let mut diagnostics = diagnostics();
        let _ = writeln!(diagnostics, "bun-wasm child: {error:#}");
    }
    outcome
}

/// Map host I/O failures into the seven portable startup errors in runtime_proc.
fn startup_io_errno(error: &std::io::Error) -> i32 {
    use std::io::ErrorKind;
    match error.kind() {
        ErrorKind::NotFound => 44,
        ErrorKind::PermissionDenied => 2,
        ErrorKind::NotADirectory => 54,
        ErrorKind::OutOfMemory => 48,
        ErrorKind::WouldBlock => 6,
        _ => 29,
    }
}
