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
    MissingShell,
    CouldntReadCurrentDirectory,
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
            Error::MissingShell => "MissingShell",
            Error::CouldntReadCurrentDirectory => "CouldntReadCurrentDirectory",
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
            Error::MissingShell => f.write_str("MissingShell"),
            Error::CouldntReadCurrentDirectory => f.write_str("CouldntReadCurrentDirectory"),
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

impl From<bun_resolver::Error> for Error {
    fn from(value: bun_resolver::Error) -> Self {
        Self::Custom(value.name())
    }
}

impl From<bun_dotenv::Error> for Error {
    fn from(_: bun_dotenv::Error) -> Self {
        Self::Custom("DotEnvError")
    }
}

impl From<bun_parsers::Error> for Error {
    fn from(_: bun_parsers::Error) -> Self {
        Self::Custom("ParseError")
    }
}

#[cfg(target_os = "wasi")]
pub mod shell {
    pub use bun_shell_parser::parse::{escape_8bit, needs_escape_utf8_ascii_latin1};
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
            pub use bun_spawn::process::{
                ProcessHandle, Rusage, SpawnOptions, SpawnProcessResult, SpawnResultExt, Status,
                Stdio, event_loop_handle_to_ctx, spawn_process, sync,
            };
        }
    }
}

pub fn cli_arena() -> &'static bun_alloc::Arena {
    static ARENA: std::sync::OnceLock<bun_alloc::Arena> = std::sync::OnceLock::new();
    ARENA.get_or_init(bun_alloc::Arena::new)
}

pub fn cli_dupe(bytes: &[u8]) -> &'static [u8] {
    Box::leak(bytes.to_vec().into_boxed_slice())
}

#[cfg(target_os = "wasi")]
pub mod script_or_command {
    use bun_core::UnwrapOrOom;
    use std::io::Write as _;

    fn command_of_script(name: &[u8]) -> Option<&'static [u8]> {
        match name {
            b"check" | b"precheck" | b"postcheck" => Some(b"check"),
            b"lint" | b"prelint" | b"postlint" => Some(b"lint"),
            b"fmt" | b"prefmt" | b"postfmt" => Some(b"fmt"),
            _ => None,
        }
    }

    pub(crate) fn with_package_script<R>(
        env: &mut bun_dotenv::Loader,
        name: &[u8],
        dir: &[u8],
        with: impl FnOnce(&mut bun_dotenv::Loader) -> R,
    ) -> R {
        let Some(command) = command_of_script(name) else {
            return with(env);
        };
        let key = b"BUN_INTERNAL_SCRIPTS_OF_COMMANDS";
        let before = env.get(key).map(<[u8]>::to_vec);
        let trimmed = bun_core::strings::without_trailing_slash(dir);
        let mut entry = Vec::with_capacity(command.len() + trimmed.len() + 16);
        entry.extend_from_slice(command);
        let _ = write!(entry, ":{}:", trimmed.len());
        entry.extend_from_slice(trimmed);
        let mut running = before.clone().unwrap_or_default();
        if !bun_core::strings::contains(&running, &entry) {
            running.extend_from_slice(&entry);
            env.map.put(key, &running).unwrap_or_oom();
        }
        let result = with(env);
        match before {
            Some(prev) => env.map.put(key, &prev).unwrap_or_oom(),
            None => env.map.remove(key),
        }
        result
    }
}

#[cfg_attr(not(target_os = "wasi"), allow(dead_code))]
pub mod run_command {
    use core::mem::MaybeUninit;
    use core::ptr::NonNull;

    use bun_core::{Global, Output, ZStr};

    pub struct ConfigureEnvOptions {
        pub log_errors: bool,
        pub store_root_fd: bool,
    }

    pub struct RunTranspiler<'a> {
        pub resolver: bun_resolver::Resolver<'a>,
        pub env: *mut bun_dotenv::Loader,
    }

    impl<'a> RunTranspiler<'a> {
        pub fn env_mut(&mut self) -> &mut bun_dotenv::Loader {
            // SAFETY: `self.env` points to the process-lifetime `DotEnv::Loader`.
            unsafe { &mut *self.env }
        }
    }

    pub fn has_runnable_extension(ext: &[u8]) -> bool {
        matches!(
            ext,
            b".js" | b".jsx" | b".mjs" | b".cjs" | b".ts" | b".tsx" | b".mts" | b".cts" | b".wasm"
        )
    }

    pub struct RunCommand;

    fn prepend_node_modules_bin_path(
        package_json_dir: &[u8],
        cwd: &[u8],
        existing: Option<&[u8]>,
    ) -> Vec<u8> {
        let mut joined = Vec::new();
        if !package_json_dir.is_empty() {
            joined.extend_from_slice(package_json_dir);
        }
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

    fn load_explicit_env_files(
        resolver: &mut bun_resolver::Resolver<'_>,
        env_loader: &mut bun_dotenv::Loader,
        top_level_dir: &[u8],
        env_files: &[Box<[u8]>],
    ) {
        if env_files.is_empty() {
            return;
        }
        let Ok(Some(dir_info)) = resolver.read_dir_info(top_level_dir) else {
            return;
        };
        let dir = {
            let _entries_lock = bun_resolver::fs::FileSystem::instance()
                .fs
                .entries_mutex
                .lock_guard();
            match dir_info.get_entries_ref_locked(resolver.generation) {
                Some(entries) => bun_dotenv::DirEntryKeys(
                    entries.data.iter().map(|(k, _)| Box::from(&**k)).collect(),
                ),
                None => return,
            }
        };
        let slices: Vec<&[u8]> = env_files.iter().map(|f| &**f).collect();
        let suffix = if env_loader.is_test() {
            bun_dotenv::DotEnvFileSuffix::Test
        } else if env_loader.is_production() {
            bun_dotenv::DotEnvFileSuffix::Production
        } else {
            bun_dotenv::DotEnvFileSuffix::Development
        };
        let _ = env_loader.load(&dir, &slices, suffix, true);
    }

    impl RunCommand {
        pub(crate) fn find_shell(_path: &[u8], _cwd: &[u8]) -> Option<&'static ZStr> {
            Some(ZStr::from_slice_with_nul(b"/bin/sh\0"))
        }

        pub(crate) fn replace_package_manager_run(
            copy_script: &mut Vec<u8>,
            script: &[u8],
        ) -> crate::Result<()> {
            bun_install::lifecycle_script_runner::replace_package_manager_run(copy_script, script)
                .map_err(Into::into)
        }

        pub(crate) fn path_for_run(
            env_loader: &mut bun_dotenv::Loader,
            package_json_dir: &[u8],
            original_path: Option<&mut Vec<u8>>,
            cwd: &[u8],
            _force_using_bun: bool,
        ) -> crate::Result<Vec<u8>> {
            let existing = env_loader.get(b"PATH").map(<[u8]>::to_vec);
            if let Some(op) = original_path {
                op.clone_from(existing.as_ref().unwrap_or(&Vec::new()));
            }
            Ok(prepend_node_modules_bin_path(
                package_json_dir,
                cwd,
                existing.as_deref(),
            ))
        }

        pub(crate) fn configure_env_for_run(
            ctx: &mut crate::command::ContextData,
            this_transpiler: &mut MaybeUninit<RunTranspiler<'static>>,
            env: Option<*mut bun_dotenv::Loader>,
            opts: ConfigureEnvOptions,
        ) -> crate::Result<bun_resolver::DirInfoRef> {
            bun_ast::initialize_store();
            let fs = bun_resolver::fs::FileSystem::init(None)?;
            // SAFETY: `FileSystem::init` returns the live process-lifetime singleton.
            let top_level_dir = unsafe { (*fs).top_level_dir() };
            let resolver_opts = bun_resolver::options::BundleOptions {
                target: bun_ast::Target::Bun,
                packages: bun_resolver::options::Packages::Bundle,
                jsx: bun_resolver::options::jsx::Pragma::default(),
                extension_order: bun_resolver::options::ExtensionOrder {
                    default: bun_resolver::options::ExtensionOrderGroup {
                        default: Box::default(),
                        esm: Box::default(),
                    },
                    node_modules: bun_resolver::options::ExtensionOrderGroup {
                        default: Box::default(),
                        esm: Box::default(),
                    },
                    css: Box::default(),
                },
                conditions: bun_resolver::options::Conditions::default(),
                external: bun_resolver::options::ExternalModules::default(),
                extra_cjs_extensions: Box::default(),
                framework: None,
                global_cache: ctx.debug.global_cache,
                install: None,
                load_package_json: true,
                load_tsconfig_json: false,
                main_field_extension_order: Box::default(),
                main_fields: Box::default(),
                main_fields_is_default: true,
                mark_builtins_as_external: false,
                polyfill_node_globals: false,
                install_preference: bun_options_types::offline_mode::OfflineMode::default(),
                preserve_symlinks: false,
                rewrite_jest_for_tests: false,
                tsconfig_override: None,
                tsconfig_override_json: None,
                production: false,
                force_node_env: bun_resolver::options::ForceNodeEnv::Unspecified,
                output_dir: Box::default(),
                root_dir: Box::default(),
                public_path: Box::default(),
                compile: false,
                supports_multiple_outputs: false,
                tree_shaking: false,
                allow_runtime: false,
            };
            let log = NonNull::new(ctx.log).expect("CLI log initialized");
            let mut resolver = bun_resolver::Resolver::init1(log, fs, resolver_opts);
            resolver.care_about_bin_folder = true;
            resolver.care_about_scripts = true;
            resolver.store_fd = opts.store_root_fd;

            let root_dir_info = match resolver.read_dir_info(top_level_dir) {
                Ok(Some(info)) => info,
                Ok(None) => {
                    if opts.log_errors {
                        bun_core::pretty_errorln!("error loading current directory");
                        Output::flush();
                    }
                    return Err(crate::Error::CouldntReadCurrentDirectory);
                }
                Err(err) => {
                    if opts.log_errors {
                        bun_core::pretty_errorln!(
                            "<r><red>error<r><d>:<r> <b>{}<r> loading directory {}",
                            bstr::BStr::new(err.name().as_bytes()),
                            bun_core::fmt::QuotedFormatter {
                                text: top_level_dir
                            },
                        );
                        Output::flush();
                    }
                    return Err(err.into());
                }
            };
            resolver.store_fd = false;

            let env_ptr = match env {
                Some(ptr) => ptr,
                None => {
                    let mut loader = bun_dotenv::Loader::init();
                    loader.quiet = true;
                    loader.load_process()?;
                    load_explicit_env_files(
                        &mut resolver,
                        &mut loader,
                        top_level_dir,
                        &ctx.args.env_files,
                    );
                    Box::into_raw(Box::new(loader))
                }
            };

            // SAFETY: `env_ptr` is initialized above and process-lifetime.
            let env_loader = unsafe { &mut *env_ptr };
            let _ = env_loader
                .map
                .put(b"npm_config_local_prefix", top_level_dir);
            bun_install::RunCommand::seed_script_env(env_loader);
            if let Some(package_json) = root_dir_info.enclosing_package_json {
                if !package_json.name.is_empty() {
                    let _ = env_loader.map.put(b"npm_package_name", &package_json.name);
                }
                let _ = env_loader
                    .map
                    .put(b"npm_package_json", package_json.source.path.text);
                if !package_json.version.is_empty() {
                    let _ = env_loader
                        .map
                        .put(b"npm_package_version", &package_json.version);
                }
                if let Some(config) = package_json.config.as_deref() {
                    for (k, v) in config.keys().iter().zip(config.values().iter()) {
                        let key = bun_core::strings::concat(&[b"npm_package_config_", &k[..]]);
                        let _ = env_loader.map.put(&key, *v);
                    }
                }
            }

            this_transpiler.write(RunTranspiler {
                resolver,
                env: env_ptr,
            });
            Ok(root_dir_info)
        }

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
            let new_path = prepend_node_modules_bin_path(b"", cwd, original_path.as_deref());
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
#[cfg(target_os = "wasi")]
#[path = "../../../vendor/bun/src/runtime/cli/filter_arg.rs"]
pub mod filter_arg;
#[cfg(target_os = "wasi")]
#[path = "../../../vendor/bun/src/runtime/cli/filter_run.rs"]
pub mod filter_run;
#[path = "../../../vendor/bun/src/runtime/cli/install_command.rs"]
pub mod install_command;
#[path = "../../../vendor/bun/src/runtime/cli/link_command.rs"]
pub mod link_command;
#[cfg(target_os = "wasi")]
#[path = "../../../vendor/bun/src/runtime/cli/multi_run.rs"]
pub mod multi_run;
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
