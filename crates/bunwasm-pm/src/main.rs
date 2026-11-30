#![cfg_attr(target_os = "wasi", feature(wasi_ext))]
#![feature(sync_unsafe_cell)]

#[cfg(target_os = "wasi")]
extern crate bunwasm_posix;

#[path = "../../bunwasm-runtime/src/bunx_lease.rs"]
#[allow(dead_code)]
pub(crate) mod bunx_lease;
mod cli;
#[path = "../../bunwasm-runtime/src/host.rs"]
#[allow(dead_code)]
mod host;
mod platform_manifest;
#[path = "../../bunwasm-cli/src/tool_args.rs"]
#[allow(dead_code)]
mod tool_args;
mod wasi_archive;
#[cfg(target_os = "wasi")]
mod wasi_glue;
#[cfg(target_os = "wasi")]
mod wasi_http;
#[cfg(target_os = "wasi")]
mod wasi_spawn;

#[cfg(not(target_os = "wasi"))]
mod wasi_http {
    pub fn has_pending() -> bool {
        false
    }
    pub fn tick(_blocking: bool) -> bool {
        false
    }
    pub fn close_all() {}
}

#[cfg(not(target_os = "wasi"))]
mod wasi_spawn {
    pub fn has_pending() -> bool {
        false
    }
    pub fn tick(_blocking: bool) -> bool {
        false
    }
}

pub use cli::{Cli, Command, Error, Result, api, command, package_manager_command, run_command};
#[cfg(target_os = "wasi")]
pub use cli::{filter_arg, shell};

use bun_core::Output;
use bun_install::package_manager_real::Subcommand;
use bun_options_types::context::ContextData;

#[used]
static KEEP_HOST_SLOTS: extern "C" fn() -> *mut host::HostSlots = host::bun_wasm_host_slots;

#[derive(Clone, Copy, PartialEq, Eq)]
enum DispatchCommand {
    Install,
    Add,
    Remove,
    Update,
    Pm,
    Why,
    Outdated,
    Link,
    Unlink,
    Patch,
    PatchCommit,
    Dedupe,
    Prune,
    WorkspaceRun,
}

fn tick_wasi_event_loop(blocking: bool) {
    let http_progressed = wasi_http::tick(false);
    let proc_progressed = wasi_spawn::tick(false);
    if !blocking || http_progressed || proc_progressed {
        return;
    }
    if wasi_http::has_pending() {
        let _ = wasi_http::tick(true);
        let _ = wasi_spawn::tick(false);
        return;
    }
    if wasi_spawn::has_pending() {
        let _ = wasi_spawn::tick(true);
    }
}

fn configure_output() {
    let forced = bun_core::env_var::FORCE_COLOR
        .get()
        .is_some_and(|level| level > 0);
    let override_ansi = forced.then_some(true).or_else(|| {
        bun_core::env_var::NO_COLOR
            .get()
            .filter(|&off| off)
            .map(|_| false)
    });
    let ordering = core::sync::atomic::Ordering::Relaxed;
    Output::ENABLE_ANSI_COLORS_STDOUT.store(
        override_ansi.unwrap_or_else(Output::is_stdout_tty),
        ordering,
    );
    Output::ENABLE_ANSI_COLORS_STDERR.store(
        override_ansi.unwrap_or_else(Output::is_stderr_tty),
        ordering,
    );
}

fn dispatch_command_for(word: &str, args: &[String]) -> Option<DispatchCommand> {
    match word {
        "install" | "i" => {
            let global = args.iter().any(|a| a == "-g" || a == "--global");
            Some(if global {
                DispatchCommand::Add
            } else {
                DispatchCommand::Install
            })
        }
        "ci" => Some(DispatchCommand::Install),
        "add" | "a" => Some(DispatchCommand::Add),
        "remove" | "rm" | "r" | "uninstall" => Some(DispatchCommand::Remove),
        "update" | "up" => Some(DispatchCommand::Update),
        "pm" | "list" | "whoami" => Some(DispatchCommand::Pm),
        "why" => Some(DispatchCommand::Why),
        "outdated" => Some(DispatchCommand::Outdated),
        "link" => Some(DispatchCommand::Link),
        "unlink" => Some(DispatchCommand::Unlink),
        "patch" => Some(DispatchCommand::Patch),
        "patch-commit" => Some(DispatchCommand::PatchCommit),
        "dedupe" => Some(DispatchCommand::Dedupe),
        "prune" => Some(DispatchCommand::Prune),
        _ => None,
    }
}

fn leak_zstr(bytes: &[u8]) -> &'static bun_core::ZStr {
    let mut v = Vec::with_capacity(bytes.len() + 1);
    for &b in bytes {
        if b != 0 {
            v.push(b);
        }
    }
    v.push(0);
    bun_core::ZStr::from_slice_with_nul(v.leak())
}

fn install_normalized_argv(argv0: &str, normalized: &[String]) {
    let mut view = Vec::with_capacity(normalized.len() + 1);
    view.push(leak_zstr(argv0.as_bytes()));
    for arg in normalized {
        view.push(leak_zstr(arg.as_bytes()));
    }
    let interned = bun_core::util::intern_argv(view);
    // SAFETY: called once during single-threaded startup after `bun_core::argv()` init;
    // `interned` and every leaked `ZStr` live for the process.
    unsafe {
        bun_core::util::set_argv(interned);
    }
}

/// When `BUN_WASM_INSTALL_CACHE=off`, redirect `BUN_INSTALL_CACHE_DIR` to a
/// scratch directory that is removed on drop so no cache files persist in the
/// workspace filesystem while extraction still works normally.
static EPHEMERAL_CACHE_DIR: std::sync::Mutex<Option<std::path::PathBuf>> =
    std::sync::Mutex::new(None);
static BUNX_INSTALL: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

unsafe extern "C" {
    fn Bun__onExit();
}

extern "C" fn cleanup_on_exit() {
    wasi_http::close_all();
    // SAFETY: `Bun__onExit` is exported by `bun_core::Global` and idempotently
    // drains all registered `Bun__atexit` callbacks (including `node-gyp` tempdirs).
    unsafe {
        Bun__onExit();
    }
    if let Ok(mut slot) = EPHEMERAL_CACHE_DIR.lock()
        && let Some(dir) = slot.take()
    {
        let _ = std::fs::remove_dir_all(dir);
    }
}

fn resolve_ephemeral_base(raw_tmpdir: Option<String>, cwd: &std::path::Path) -> std::path::PathBuf {
    let base = raw_tmpdir
        .filter(|s| !s.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from("/tmp"));
    if base.is_absolute() {
        return base;
    }
    cwd.join(base)
}

#[unsafe(no_mangle)]
pub fn __bun_wasi_has_ephemeral_cache() -> bool {
    EPHEMERAL_CACHE_DIR.lock().is_ok_and(|slot| slot.is_some())
}

#[unsafe(no_mangle)]
pub fn __bun_wasi_is_bunx_install() -> bool {
    BUNX_INSTALL.load(std::sync::atomic::Ordering::Relaxed)
}

fn is_pm_cache_positionals(positionals: &[&[u8]]) -> bool {
    let mut rest = positionals;
    if rest.first().copied() == Some(b"pm".as_slice()) {
        rest = &rest[1..];
    }
    rest.first().copied() == Some(b"cache".as_slice())
}

fn is_cache_management_command(cmd: DispatchCommand) -> bool {
    if cmd != DispatchCommand::Pm {
        return false;
    }
    bun_install::package_manager_real::CommandLineArguments::parse(Subcommand::Pm)
        .is_ok_and(|cli| is_pm_cache_positionals(cli.positionals))
}

struct EphemeralCacheGuard;

impl EphemeralCacheGuard {
    fn maybe_enter(allow_ephemeral: bool, initial_cwd: &std::path::Path) -> Self {
        if !allow_ephemeral {
            return Self;
        }
        let off = std::env::var("BUN_WASM_INSTALL_CACHE").is_ok_and(|v| {
            v.eq_ignore_ascii_case("off") || v == "0" || v.eq_ignore_ascii_case("false")
        });
        if !off {
            return Self;
        }
        let nonce = bun_core::time::nano_timestamp();
        let base = resolve_ephemeral_base(std::env::var("TMPDIR").ok(), initial_cwd);
        let mut tmp = base.join(format!("bun-wasm-early-pm-{nonce}"));
        if std::fs::create_dir_all(&tmp).is_err() {
            tmp = initial_cwd.join(format!("bun-wasm-early-pm-{nonce}"));
            let _ = std::fs::create_dir_all(&tmp);
        }
        if let Ok(mut slot) = EPHEMERAL_CACHE_DIR.lock() {
            *slot = Some(tmp.clone());
        }
        // SAFETY: single-threaded WASI startup before spawning any tasks.
        unsafe {
            std::env::set_var("BUN_INSTALL_CACHE_DIR", &tmp);
            std::env::set_var("BUN_CONFIG_NO_CACHE", "1");
        }
        Self
    }
}

impl Drop for EphemeralCacheGuard {
    fn drop(&mut self) {
        cleanup_on_exit();
    }
}

fn dispatch(cmd: DispatchCommand, ctx: &mut ContextData) -> Result<()> {
    match cmd {
        DispatchCommand::Install => cli::install_command::InstallCommand::exec(ctx),
        DispatchCommand::Add => {
            cli::pm_update_package_json::update_package_json_and_install_catch_error(
                ctx,
                Subcommand::Add,
            )
        }
        DispatchCommand::Remove => {
            cli::pm_update_package_json::update_package_json_and_install_catch_error(
                ctx,
                Subcommand::Remove,
            )
        }
        DispatchCommand::Update => {
            let cli =
                bun_install::package_manager_real::CommandLineArguments::parse(Subcommand::Update)?;
            if cli.interactive {
                return Err(cli::Error::Custom(
                    "bun update --interactive requires an interactive terminal. Use `bun update` to update non-interactively, or `bun outdated` to list available updates.",
                ));
            }
            cli::pm_update_package_json::update_package_json_and_install_catch_error(
                ctx,
                Subcommand::Update,
            )
        }
        DispatchCommand::Pm => cli::package_manager_command::PackageManagerCommand::exec(ctx),
        DispatchCommand::Why => cli::why_command::WhyCommand::exec(ctx),
        DispatchCommand::Outdated => cli::outdated_command::OutdatedCommand::exec(ctx),
        DispatchCommand::Link => cli::link_command::LinkCommand::exec(ctx),
        DispatchCommand::Unlink => cli::unlink_command::UnlinkCommand::exec(ctx),
        DispatchCommand::Patch => cli::patch_command::PatchCommand::exec(ctx),
        DispatchCommand::PatchCommit => cli::patch_commit_command::PatchCommitCommand::exec(ctx),
        DispatchCommand::Dedupe => cli::dedupe_command::DedupeCommand::exec(ctx),
        DispatchCommand::Prune => cli::prune_command::PruneCommand::exec(ctx),
        DispatchCommand::WorkspaceRun => dispatch_workspace_run(ctx),
    }
}

#[cfg(target_os = "wasi")]
fn dispatch_workspace_run(ctx: &mut ContextData) -> Result<()> {
    if ctx.parallel || ctx.sequential {
        let Err(err) = cli::multi_run::run(ctx);
        return Err(err);
    }
    let Err(err) = cli::filter_run::run_scripts_with_filter(ctx);
    Err(err)
}

#[cfg(not(target_os = "wasi"))]
fn dispatch_workspace_run(_ctx: &mut ContextData) -> Result<()> {
    Err(Error::Custom("WorkspaceRunUnsupportedOnHost"))
}

fn missing_flag_value(name: &str) -> ! {
    bun_core::pretty_errorln!(
        "<red>error<r><d>:<r> The argument '{}' requires a value but none was supplied.",
        name
    );
    bun_core::Global::exit(1);
}

fn parse_elide_lines(raw: &str) -> usize {
    match raw.parse::<usize>() {
        Ok(value) => value,
        Err(_) => {
            bun_core::pretty_errorln!("<r><red>error<r>: Invalid elide-lines: \"{}\"", raw);
            bun_core::Global::exit(1);
        }
    }
}

fn push_short_filter_value(tail: &str, next: Option<&String>, ctx: &mut ContextData) -> usize {
    if !tail.is_empty() {
        let val = tail.strip_prefix('=').unwrap_or(tail);
        ctx.filters.push(val.as_bytes().to_vec().into_boxed_slice());
        return 1;
    }
    let val = next.unwrap_or_else(|| missing_flag_value("-F"));
    ctx.filters.push(val.as_bytes().to_vec().into_boxed_slice());
    2
}

fn apply_short_workspace_flag(
    arg: &str,
    next: Option<&String>,
    ctx: &mut ContextData,
) -> Option<usize> {
    let bytes = arg.strip_prefix('-')?.as_bytes();
    if bytes.is_empty() || bytes[0] == b'-' {
        return None;
    }
    for (idx, &ch) in bytes.iter().enumerate() {
        if ch == b'b' {
            ctx.debug.run_in_bun = true;
            continue;
        }
        if ch == b'F' {
            let tail = &arg[1 + idx + 1..];
            return Some(push_short_filter_value(tail, next, ctx));
        }
        break;
    }
    let is_of_tool = next.is_some_and(|word| tool_args::is_flag_of_tool(word, arg));
    if !is_of_tool && tool_args::takes_next_argument(arg) {
        return Some(2);
    }
    Some(1)
}

fn strip_matching_quotes(value: &str) -> &str {
    let bytes = value.as_bytes();
    if bytes.len() >= 2
        && (bytes[0] == b'"' || bytes[0] == b'\'')
        && bytes[0] == bytes[bytes.len() - 1]
    {
        return &value[1..value.len() - 1];
    }
    value
}

fn long_flag_inline_value<'a>(arg: &'a str, name: &str) -> Option<&'a str> {
    let rest = arg.strip_prefix(name)?;
    let first = rest.chars().next()?;
    if first == '=' {
        return Some(strip_matching_quotes(&rest[1..]));
    }
    if first.is_ascii_whitespace() {
        return Some(strip_matching_quotes(rest.trim_start()));
    }
    None
}

fn apply_long_workspace_flag(
    arg: &str,
    next: Option<&String>,
    ctx: &mut ContextData,
    cwd_override: &mut Option<String>,
) -> Option<usize> {
    if let Some(val) = long_flag_inline_value(arg, "--filter") {
        ctx.filters.push(val.as_bytes().to_vec().into_boxed_slice());
        return Some(1);
    }
    if arg == "--filter" {
        let val = next.unwrap_or_else(|| missing_flag_value("--filter"));
        ctx.filters.push(val.as_bytes().to_vec().into_boxed_slice());
        return Some(2);
    }
    if let Some(val) = long_flag_inline_value(arg, "--elide-lines") {
        if !val.is_empty() {
            ctx.bundler_options.elide_lines = Some(parse_elide_lines(val));
        }
        return Some(1);
    }
    if arg == "--elide-lines" {
        let val = next.unwrap_or_else(|| missing_flag_value("--elide-lines"));
        if !val.is_empty() {
            ctx.bundler_options.elide_lines = Some(parse_elide_lines(val));
        }
        return Some(2);
    }
    if let Some(val) = long_flag_inline_value(arg, "--cwd") {
        *cwd_override = Some(val.to_owned());
        return Some(1);
    }
    if arg == "--cwd" {
        let val = next.unwrap_or_else(|| missing_flag_value("--cwd"));
        *cwd_override = Some(val.clone());
        return Some(2);
    }
    if let Some(val) = long_flag_inline_value(arg, "--env-file") {
        ctx.args
            .env_files
            .push(val.as_bytes().to_vec().into_boxed_slice());
        return Some(1);
    }
    if arg == "--env-file" {
        let val = next.unwrap_or_else(|| missing_flag_value("--env-file"));
        ctx.args
            .env_files
            .push(val.as_bytes().to_vec().into_boxed_slice());
        return Some(2);
    }
    match arg {
        "--workspaces" => ctx.workspaces = true,
        "--parallel" => ctx.parallel = true,
        "--sequential" => ctx.sequential = true,
        "--no-exit-on-error" => ctx.no_exit_on_error = true,
        "--if-present" => ctx.if_present = true,
        "--silent" => ctx.debug.silent = true,
        "--bun" => ctx.debug.run_in_bun = true,
        "--no-env-file" => ctx.args.disable_default_env_files = true,
        _ => return None,
    }
    Some(1)
}

fn push_after_double_dash(rest: &[String], ctx: &mut ContextData) {
    let Some((first, tail)) = rest.split_first() else {
        return;
    };
    ctx.positionals
        .push(first.as_bytes().to_vec().into_boxed_slice());
    let tail = if tail.first().map(String::as_str) == Some("--") {
        &tail[1..]
    } else {
        tail
    };
    for arg in tail {
        ctx.passthrough
            .push(arg.as_bytes().to_vec().into_boxed_slice());
    }
}

fn push_script_passthrough(arg: &str, saw_double_dash: &mut bool, ctx: &mut ContextData) {
    if !*saw_double_dash && ctx.passthrough.is_empty() && arg == "--" {
        *saw_double_dash = true;
        return;
    }
    ctx.passthrough
        .push(arg.as_bytes().to_vec().into_boxed_slice());
}

fn parse_workspace_run_args(args: &[String], ctx: &mut ContextData) {
    let mut cwd_override: Option<String> = None;
    let is_run_command = tool_args::first_raw_non_flag(args) == Some("run");
    let mut saw_run = false;
    let mut saw_script = false;
    let mut saw_double_dash = false;
    let mut at = 0;

    while let Some(arg) = args.get(at) {
        let s = arg.as_str();
        if saw_script {
            push_script_passthrough(s, &mut saw_double_dash, ctx);
            at += 1;
            continue;
        }
        if s == "--" {
            push_after_double_dash(&args[at + 1..], ctx);
            break;
        }
        if let Some(step) = apply_long_workspace_flag(s, args.get(at + 1), ctx, &mut cwd_override) {
            at += step;
            continue;
        }
        if let Some(step) = apply_short_workspace_flag(s, args.get(at + 1), ctx) {
            at += step;
            continue;
        }
        if s.starts_with('-') {
            at += if tool_args::takes_next_argument(s) {
                2
            } else {
                1
            };
            continue;
        }
        ctx.positionals
            .push(s.as_bytes().to_vec().into_boxed_slice());
        if s == "run" && is_run_command && !saw_run {
            saw_run = true;
        } else {
            saw_script = true;
        }
        at += 1;
    }

    if let Some(dir) = cwd_override {
        if let Err(err) = std::env::set_current_dir(&dir) {
            bun_core::pretty_errorln!(
                "<r><red>error<r>: Failed to change directory to \"{}\": {}",
                dir,
                err
            );
            bun_core::Global::exit(1);
        }
        if let Ok(resolved) = std::env::current_dir() {
            // SAFETY: single-threaded WASI startup before spawning any child tasks.
            unsafe {
                std::env::set_var("PWD", &resolved);
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        let cwd_bytes = cwd.to_string_lossy().into_owned().into_bytes();
        ctx.args.absolute_working_dir = Some(cwd_bytes.into_boxed_slice());
    }
}

fn main() {
    bunwasm_glue::init();
    Output::stdio::init();
    let started_at = bun_core::time::nano_timestamp();
    bun_core::set_start_time(started_at);
    bunwasm_glue::set_loop_tick_hook(tick_wasi_event_loop);
    configure_output();
    let bunx_install =
        std::env::var_os("BUN_WASM_BUNX_INSTALL").as_deref() == Some(std::ffi::OsStr::new("1"));
    BUNX_INSTALL.store(bunx_install, std::sync::atomic::Ordering::Relaxed);
    if bunx_install {
        // SAFETY: single-threaded WASI startup before spawning any tasks; clear so
        // lifecycle scripts do not inherit the internal bunx flag.
        unsafe {
            std::env::remove_var("BUN_WASM_BUNX_INSTALL");
        }
    }
    if let Ok(pwd) = std::env::var("PWD") {
        let _ = std::env::set_current_dir(&pwd);
    }

    // `bun_core::argv()` splices `BUN_OPTIONS` after `argv[0]` once via upstream `argv_view_init`.
    let raw_argv = bun_core::argv();
    let argv0 = raw_argv
        .get(0)
        .and_then(|z| core::str::from_utf8(z.as_bytes()).ok())
        .unwrap_or("bun");
    let args: Vec<String> = raw_argv
        .iter()
        .skip(1)
        .map(|bytes| String::from_utf8_lossy(bytes).into_owned())
        .collect();
    let (cmd, is_workspace_run) = if tool_args::is_workspace_run_command(&args) {
        (DispatchCommand::WorkspaceRun, true)
    } else if let Some((word, normalized)) = tool_args::normalize_pm_args(&args) {
        let Some(cmd) = dispatch_command_for(word, &normalized) else {
            eprintln!("error: unsupported package-manager subcommand");
            std::process::exit(2);
        };
        if normalized.as_slice() != args.as_slice() {
            install_normalized_argv(argv0, &normalized);
        }
        (cmd, false)
    } else {
        eprintln!("error: unsupported package-manager subcommand");
        std::process::exit(2);
    };
    // SAFETY: `cleanup_on_exit` is a valid C-ABI function that runs before
    // process termination, including when upstream `Global::exit`/`crash`
    // invokes `libc::exit` directly and bypasses Rust stack unwinding.
    unsafe {
        libc::atexit(cleanup_on_exit);
    }
    let initial_cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("/"));
    let _ephemeral_cache = EphemeralCacheGuard::maybe_enter(
        !is_workspace_run && !is_cache_management_command(cmd),
        &initial_cwd,
    );

    let log_ptr = Cli::init_log();
    let mut ctx = ContextData {
        start_time: started_at,
        log: log_ptr,
        ..Default::default()
    };
    if is_workspace_run {
        parse_workspace_run_args(&args, &mut ctx);
    }

    let outcome = dispatch(cmd, &mut ctx);
    wasi_http::close_all();
    if let Err(err) = outcome {
        // SAFETY: `Cli::init_log` initialized `Cli::LOG_` above.
        let log = unsafe { &mut *log_ptr };
        if log.has_errors() {
            let _ = log.print(core::ptr::from_mut(Output::error_writer()));
        } else {
            eprintln!("error: {err}");
        }
        Output::flush();
        drop(_ephemeral_cache);
        std::process::exit(1);
    }
    Output::flush();
}

#[cfg(test)]
mod ephemeral_cache_tests {
    use super::{is_pm_cache_positionals, resolve_ephemeral_base};
    use std::path::{Path, PathBuf};

    #[test]
    fn resolves_relative_tmpdir_against_initial_cwd() {
        assert_eq!(
            resolve_ephemeral_base(Some("tmp".to_owned()), Path::new("/")),
            PathBuf::from("/tmp")
        );
        assert_eq!(
            resolve_ephemeral_base(Some("scratch/tmp".to_owned()), Path::new("/project")),
            PathBuf::from("/project/scratch/tmp")
        );
        assert_eq!(
            resolve_ephemeral_base(Some("/var/tmp".to_owned()), Path::new("/project")),
            PathBuf::from("/var/tmp")
        );
        assert_eq!(
            resolve_ephemeral_base(None, Path::new("/project")),
            PathBuf::from("/tmp")
        );
        assert_eq!(
            resolve_ephemeral_base(Some(String::new()), Path::new("/project")),
            PathBuf::from("/tmp")
        );
    }

    #[test]
    fn skips_ephemeral_cache_override_for_pm_cache_positionals() {
        assert!(is_pm_cache_positionals(&[b"pm", b"cache", b"rm"]));
        assert!(is_pm_cache_positionals(&[b"pm", b"cache", b"prune"]));
        assert!(is_pm_cache_positionals(&[b"pm", b"cache"]));
        assert!(is_pm_cache_positionals(&[b"cache", b"rm"]));
        assert!(!is_pm_cache_positionals(&[b"pm", b"ls"]));
        assert!(!is_pm_cache_positionals(&[b"pm"]));
        assert!(!is_pm_cache_positionals(&[]));
    }
}
