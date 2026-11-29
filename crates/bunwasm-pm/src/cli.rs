//! Upstream Bun CLI package-manager commands compiled directly from
//! `vendor/bun/src/runtime/cli/`.

#![allow(
    dead_code,
    unused_imports,
    non_snake_case,
    clippy::all,
    reason = "upstream vendored Bun CLI modules"
)]

use core::cell::SyncUnsafeCell;
use core::fmt;
use core::mem::MaybeUninit;

use bun_ast::Log;
use bun_core::{Global, Output};
use bun_install::package_manager_real::{
    CommandLineArguments, PackageManager, Subcommand, update_package_json_and_install_and_cli,
};

pub type Result<T> = core::result::Result<T, Error>;

#[derive(Debug)]
pub enum Error {
    Install(bun_install::Error),
    Core(bun_core::Error),
    Sys(bun_sys::Error),
    Io(std::io::Error),
    Fmt(fmt::Error),
    InvalidPath,
    EmptyKey,
    Custom(&'static str),
}

impl Error {
    pub fn name(&self) -> &str {
        match self {
            Error::Install(err) => err.name(),
            Error::Core(err) => err.name(),
            Error::Sys(err) => core::str::from_utf8(err.name()).unwrap_or("SysError"),
            Error::Io(_) => "IoError",
            Error::Fmt(_) => "FmtError",
            Error::InvalidPath => "InvalidPath",
            Error::EmptyKey => "EmptyKey",
            Error::Custom(name) => name,
        }
    }
}

impl bun_core::Output::ErrName for Error {
    fn name(&self) -> &[u8] {
        self.name().as_bytes()
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Install(err) => fmt::Display::fmt(err, f),
            Error::Core(err) => f.write_str(err.name()),
            Error::Sys(err) => fmt::Display::fmt(err, f),
            Error::Io(err) => fmt::Display::fmt(err, f),
            Error::Fmt(err) => fmt::Display::fmt(err, f),
            Error::InvalidPath => f.write_str("InvalidPath"),
            Error::EmptyKey => f.write_str("EmptyKey"),
            Error::Custom(msg) => f.write_str(msg),
        }
    }
}

impl From<bun_install::Error> for Error {
    fn from(value: bun_install::Error) -> Self {
        Self::Install(value)
    }
}

impl From<bun_core::Error> for Error {
    fn from(value: bun_core::Error) -> Self {
        Self::Core(value)
    }
}

impl From<bun_sys::Error> for Error {
    fn from(value: bun_sys::Error) -> Self {
        Self::Sys(value)
    }
}

impl From<std::io::Error> for Error {
    fn from(value: std::io::Error) -> Self {
        Self::Io(value)
    }
}

impl From<fmt::Error> for Error {
    fn from(value: fmt::Error) -> Self {
        Self::Fmt(value)
    }
}

impl From<bun_alloc::AllocError> for Error {
    fn from(_: bun_alloc::AllocError) -> Self {
        bun_core::out_of_memory()
    }
}

impl From<bun_spawn::Error> for Error {
    fn from(_: bun_spawn::Error) -> Self {
        Self::Custom("SpawnFailed")
    }
}

impl From<bun_js_printer::Error> for Error {
    fn from(_: bun_js_printer::Error) -> Self {
        Self::Custom("PrintFailed")
    }
}

pub mod Cli {
    use bun_ast::Log;
    use core::cell::SyncUnsafeCell;
    use core::mem::MaybeUninit;

    pub static LOG_: SyncUnsafeCell<MaybeUninit<Log>> = SyncUnsafeCell::new(MaybeUninit::uninit());

    pub fn init_log() -> *mut Log {
        // SAFETY: single-threaded WASI startup before any command runs.
        unsafe {
            let slot = &mut *LOG_.get();
            slot.write(Log::init());
            slot.as_mut_ptr()
        }
    }
}

pub mod command {
    pub use bun_options_types::context::ContextData;
    pub type Context<'a> = &'a mut ContextData;
}

pub use command as Command;

pub mod api {
    pub mod bun {
        pub mod process {
            pub use bun_spawn::process::{Status, sync};
        }
    }
}

pub fn cli_arena() -> &'static bun_alloc::Arena {
    static ARENA: std::sync::OnceLock<bun_alloc::Arena> = std::sync::OnceLock::new();
    ARENA.get_or_init(bun_alloc::Arena::new)
}

pub mod run_command {
    use bun_core::{Global, Output};

    pub struct RunCommand;

    fn prepend_node_modules_bin_path(cwd: &[u8], existing: Option<&[u8]>) -> Vec<u8> {
        let mut joined = Vec::new();
        let cwd_str = String::from_utf8_lossy(cwd);
        let mut dir = std::path::Path::new(cwd_str.as_ref());
        loop {
            let mut bin = dir.to_path_buf();
            bin.push("node_modules");
            bin.push(".bin");
            if !joined.is_empty() {
                joined.push(b':');
            }
            joined.extend_from_slice(bin.to_string_lossy().as_bytes());
            match dir.parent() {
                Some(parent) if parent != dir => dir = parent,
                _ => break,
            }
        }
        let base = existing
            .filter(|p| !p.is_empty())
            .unwrap_or(b"/bin:/usr/bin");
        if !joined.is_empty() {
            joined.push(b':');
        }
        joined.extend_from_slice(base);
        joined
    }

    fn restore_env(env: &mut bun_dotenv::Loader, key: &[u8], prev: Option<Vec<u8>>) {
        match prev {
            Some(value) => {
                let _ = env.map.put(key, &value);
            }
            None => env.map.remove(key),
        }
    }

    impl RunCommand {
        pub fn run_lifecycle_script_foreground(
            _ctx: crate::command::Context<'_>,
            script: &[u8],
            name: &[u8],
            cwd: &[u8],
            env: &mut bun_dotenv::Loader,
            _silent: bool,
        ) -> crate::Result<()> {
            let original_path = env.get(b"PATH").map(<[u8]>::to_vec);
            let prev_event = env.get(b"npm_lifecycle_event").map(<[u8]>::to_vec);
            let prev_script = env.get(b"npm_lifecycle_script").map(<[u8]>::to_vec);
            let new_path = prepend_node_modules_bin_path(cwd, original_path.as_deref());
            let _ = env.map.put(b"PATH", &new_path);
            let _ = env.map.put(b"npm_lifecycle_event", name);
            let _ = env.map.put(b"npm_lifecycle_script", script);
            let env_map = env.map.create_null_delimited_env_map().ok();
            let spawn_res = bun_spawn::process::sync::spawn(&bun_spawn::process::sync::Options {
                argv: vec![
                    b"/bin/sh".to_vec().into_boxed_slice(),
                    b"-c".to_vec().into_boxed_slice(),
                    script.to_vec().into_boxed_slice(),
                ],
                cwd: cwd.to_vec().into_boxed_slice(),
                stdin: bun_spawn::process::sync::SyncStdio::Inherit,
                stdout: bun_spawn::process::sync::SyncStdio::Inherit,
                stderr: bun_spawn::process::sync::SyncStdio::Inherit,
                envp: env_map.as_ref().map(|m| m.as_ptr().cast()),
                ..Default::default()
            });
            restore_env(env, b"PATH", original_path);
            restore_env(env, b"npm_lifecycle_event", prev_event);
            restore_env(env, b"npm_lifecycle_script", prev_script);
            let result = spawn_res??;
            match result.status {
                bun_spawn::process::Status::Exited(exited) if exited.code == 0 => Ok(()),
                bun_spawn::process::Status::Exited(exited) => Global::exit(u32::from(exited.code)),
                _ => {
                    Output::err_generic("lifecycle script terminated unexpectedly", ());
                    Global::exit(1);
                }
            }
        }
    }
}

pub mod bunx_command {
    use std::path::Path;

    pub fn cache_root_name() -> Vec<u8> {
        b".bunx".to_vec()
    }

    pub fn count_cached_packages(dir: &[u8]) -> usize {
        let Ok(base) = core::str::from_utf8(dir) else {
            return 0;
        };
        let bunx_dir = Path::new(base).join("bunx");
        let Ok(entries) = std::fs::read_dir(bunx_dir) else {
            return 0;
        };
        entries
            .flatten()
            .filter(|entry| entry.file_type().is_ok_and(|ft| ft.is_dir()))
            .filter(|entry| {
                entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| !name.starts_with('.'))
            })
            .count()
    }
}

pub mod pack_command {
    use bun_core::{Global, Output};
    use bun_install::PackageManager;

    pub struct PackCommand;

    impl PackCommand {
        pub fn exec_with_manager(
            _ctx: crate::command::Context<'_>,
            _pm: &mut PackageManager,
            _cwd: &[u8],
        ) -> crate::Result<()> {
            Output::err_generic("bun pm pack is not yet supported in bun-pm.wasm", ());
            Global::exit(1);
        }
    }
}

pub mod pm_diff_command {
    use bun_core::{Global, Output};
    use bun_install::PackageManager;

    pub struct DiffFlags {
        pub raw: bool,
        pub json: bool,
        pub unminify: bool,
        pub minify: bool,
        pub ignore_space: bool,
        pub name_only: bool,
        pub stat: bool,
        pub context: usize,
    }

    pub fn exec(
        _pm: &mut PackageManager,
        _positionals: &[&[u8]],
        _diff_args: &[&[u8]],
        _flags: DiffFlags,
        _cwd: &[u8],
    ) -> crate::Result<()> {
        Output::err_generic("bun pm diff is not yet supported in bun-pm.wasm", ());
        Global::exit(1);
    }
}

pub mod scan_command {
    use bun_core::{Global, Output};
    use bun_install::PackageManager;

    pub struct ScanCommand;

    impl ScanCommand {
        pub fn exec_with_manager(
            _ctx: crate::command::Context<'_>,
            _pm: &mut PackageManager,
            _cwd: &[u8],
        ) -> crate::Result<()> {
            Output::err_generic("bun pm scan is not supported in bun-pm.wasm", ());
            Global::exit(1);
        }
    }
}

pub mod pm_update_package_json {
    use bun_core::{Global, Output};
    use bun_install::package_manager_real::{
        CommandLineArguments, Subcommand, update_package_json_and_install_and_cli,
    };

    use crate::cli::install_command::InstallCommand;
    use crate::command::{Context, ContextData};

    pub fn update_package_json_and_install_catch_error(
        ctx: Context<'_>,
        subcommand: Subcommand,
    ) -> crate::Result<()> {
        let cli = CommandLineArguments::parse(subcommand)?;
        if cli.analyze {
            Output::err_generic("--analyze is not supported in bun-pm.wasm", ());
            Global::exit(1);
        }
        update_package_json_and_install_and_cli(ctx, subcommand, &cli)
            .map_err(Into::into)
            .or_else(InstallCommand::handle_error)
    }

    pub fn analyze_dependencies_and_install(
        _ctx: &mut ContextData,
        _cli: &mut CommandLineArguments,
        _verb: &'static [u8],
        _install: &mut dyn FnMut(&mut ContextData, &CommandLineArguments) -> crate::Result<()>,
    ) -> crate::Result<()> {
        Output::err_generic("--analyze is not supported in bun-pm.wasm", ());
        Global::exit(1);
    }
}

#[path = "../../../vendor/bun/src/runtime/cli/dedupe_command.rs"]
pub mod dedupe_command;
#[path = "../../../vendor/bun/src/runtime/cli/install_command.rs"]
pub mod install_command;
#[path = "../../../vendor/bun/src/runtime/cli/link_command.rs"]
pub mod link_command;
#[path = "../../../vendor/bun/src/runtime/cli/outdated_command.rs"]
pub mod outdated_command;
#[path = "../../../vendor/bun/src/runtime/cli/package_manager_command.rs"]
pub mod package_manager_command;
#[path = "../../../vendor/bun/src/runtime/cli/patch_command.rs"]
pub mod patch_command;
#[path = "../../../vendor/bun/src/runtime/cli/patch_commit_command.rs"]
pub mod patch_commit_command;
#[path = "../../../vendor/bun/src/runtime/cli/pm_cache_prune_command.rs"]
pub mod pm_cache_prune_command;
#[path = "../../../vendor/bun/src/runtime/cli/pm_fetch_command.rs"]
pub mod pm_fetch_command;
#[path = "../../../vendor/bun/src/runtime/cli/pm_licenses_command.rs"]
pub mod pm_licenses_command;
#[path = "../../../vendor/bun/src/runtime/cli/pm_pkg_command.rs"]
pub mod pm_pkg_command;
#[path = "../../../vendor/bun/src/runtime/cli/pm_trusted_command.rs"]
pub mod pm_trusted_command;
#[path = "../../../vendor/bun/src/runtime/cli/pm_version_command.rs"]
pub mod pm_version_command;
#[path = "../../../vendor/bun/src/runtime/cli/pm_view_command.rs"]
pub mod pm_view_command;
#[path = "../../../vendor/bun/src/runtime/cli/prune_command.rs"]
pub mod prune_command;
#[path = "../../../vendor/bun/src/runtime/cli/unlink_command.rs"]
pub mod unlink_command;
#[path = "../../../vendor/bun/src/runtime/cli/why_command.rs"]
pub mod why_command;
