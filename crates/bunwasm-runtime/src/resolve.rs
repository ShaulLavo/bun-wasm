//! Module resolution backed by upstream `bun_resolver`: relative paths,
//! extension and index probing, `tsconfig.json` `paths`/`baseUrl`, `node_modules`
//! packages (`exports`, `imports`, `main`, `module`), plus runtime builtin,
//! plugin object-module, and `mock.module()` hooks.

use std::borrow::Cow;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::fs;
use std::ptr::NonNull;
use std::sync::Once;

use bun_alloc::Arena;
use bun_ast::{ASTMemoryAllocator, ImportKind, Log, Target};
use bun_options_types::bundle_enums::ModuleType;
use bun_options_types::global_cache::GlobalCache;
use bun_options_types::offline_mode::OfflineMode;
use bun_resolver::options::{
    BundleOptions, Conditions, ExtensionOrder, ExtensionOrderGroup, ExternalModules, ForceNodeEnv,
    Packages, jsx,
};
use bun_resolver::package_json::ConditionsMap;

use crate::host;

/// Remembered require() targets; the cache starts over when it reaches this many.
const REQUIRED_LIMIT: usize = 4096;

/// Whether the specifier came from `import`/`import()` or from `require()`.
/// Picks the `exports` condition and the main field.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Import,
    Require,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Resolved {
    /// Canonical built-in name: `node:fs`, `bun`, `bun:jsc`, ...
    Builtin(String),
    /// Absolute, normalized file path.
    File(String),
}

/// Node built-ins we know by name. Some are only stubs that throw on use, but
/// every one of them can be imported.
pub const NODE_BUILTINS: &[&str] = &[
    "assert",
    "assert/strict",
    "async_hooks",
    "buffer",
    "child_process",
    "cluster",
    "console",
    "constants",
    "crypto",
    "dgram",
    "diagnostics_channel",
    "dns",
    "dns/promises",
    "domain",
    "events",
    "fs",
    "fs/promises",
    "http",
    "http2",
    "https",
    "inspector",
    "module",
    "net",
    "os",
    "path",
    "path/posix",
    "path/win32",
    "perf_hooks",
    "process",
    "punycode",
    "querystring",
    "readline",
    "readline/promises",
    "repl",
    "stream",
    "stream/consumers",
    "stream/promises",
    "stream/web",
    "string_decoder",
    "sys",
    "test",
    "timers",
    "timers/promises",
    "tls",
    "trace_events",
    "tty",
    "url",
    "util",
    "util/types",
    "v8",
    "vm",
    "wasi",
    "worker_threads",
    "zlib",
];

const BUN_BUILTINS: &[&str] = &[
    "bun",
    "bun:jsc",
    "bun:test",
    "bun:sqlite",
    "bun:ffi",
    "bun:wrap",
    "bun:internal-for-testing",
    "ws",
    // Bun's thirdparty overrides (HardcodedModule.rs BUN_EXTRA_ALIAS_KVS):
    // these win over an installed npm package of the same name.
    "node-fetch",
    "undici",
    "isomorphic-fetch",
    "@vercel/fetch",
];

pub fn builtin_name(spec: &str) -> Option<String> {
    if spec.starts_with("bun:plugin:") || BUN_BUILTINS.contains(&spec) {
        return Some(spec.to_owned());
    }
    let bare = spec.strip_prefix("node:").unwrap_or(spec);
    NODE_BUILTINS
        .contains(&bare)
        .then(|| format!("node:{bare}"))
}

/// Lexically normalize an absolute POSIX path (`.`/`..`/duplicate slashes).
pub fn normalize(path: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    format!("/{}", parts.join("/"))
}

pub fn join(base: &str, rel: &str) -> String {
    if rel.starts_with('/') {
        return normalize(rel);
    }
    normalize(&format!("{base}/{rel}"))
}

pub fn dirname(path: &str) -> &str {
    match path.rfind('/') {
        Some(0) => "/",
        Some(i) => &path[..i],
        None => ".",
    }
}

fn is_file(path: &str) -> bool {
    fs::metadata(path).map(|m| m.is_file()).unwrap_or(false)
}

/// File URL → path, for `import "file:///x.js"`.
fn file_url_to_path(spec: &str) -> Option<String> {
    let url = url::Url::parse(spec).ok()?;
    if url.scheme() != "file" {
        return None;
    }
    Some(percent_decode(url.path()))
}

pub fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = bytes
            .get(i + 1..i + 3)
            .and_then(|h| std::str::from_utf8(h).ok());
        let decoded = hex
            .filter(|_| bytes[i] == b'%')
            .and_then(|h| u8::from_str_radix(h, 16).ok());
        match decoded {
            Some(b) => {
                out.push(b);
                i += 3;
            }
            None => {
                out.push(bytes[i]);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

// Extension and main-field tables match upstream `vendor/bun/src/bundler/options.rs`
// (`Target::Bun` defaults).
const DEFAULT_EXT_BUN: &[&[u8]] = &[
    b".tsx", b".ts", b".jsx", b".cts", b".cjs", b".js", b".mjs", b".mts", b".json", b".node",
];
const MODULE_EXT: &[&[u8]] = &[
    b".tsx", b".jsx", b".mts", b".ts", b".mjs", b".js", b".cts", b".cjs", b".json",
];
const NM_EXT_BUN: &[&[u8]] = &[
    b".jsx", b".cjs", b".js", b".mjs", b".mts", b".tsx", b".ts", b".cts", b".json", b".node",
];
const NM_MODULE_EXT: &[&[u8]] = &[
    b".mjs", b".jsx", b".mts", b".js", b".cjs", b".tsx", b".ts", b".cts", b".json",
];
const MAIN_FIELD_EXT: &[&[u8]] = &[b".js", b".cjs", b".cts", b".tsx", b".ts", b".jsx", b".json"];
const MAIN_FIELDS_BUN: &[&[u8]] = &[b"module", b"main", b"jsnext:main"];

fn owned_byte_list(items: &[&[u8]]) -> Box<[Box<[u8]>]> {
    items.iter().map(|s| Box::<[u8]>::from(*s)).collect()
}

fn build_conditions(custom: &[String]) -> Conditions {
    let mut import = ConditionsMap::default();
    let mut require = ConditionsMap::default();
    let mut style = ConditionsMap::default();

    import.insert(b"import".as_slice(), ());
    require.insert(b"require".as_slice(), ());
    style.insert(b"style".as_slice(), ());

    for condition in custom {
        let bytes = condition.as_bytes();
        import.insert(bytes, ());
        require.insert(bytes, ());
    }

    for builtin in [b"bun".as_slice(), b"node".as_slice()] {
        import.insert(builtin, ());
        require.insert(builtin, ());
        style.insert(builtin, ());
    }

    for map in [&mut import, &mut require] {
        map.insert(b"node-addons".as_slice(), ());
    }

    for map in [&mut import, &mut require, &mut style] {
        map.insert(b"default".as_slice(), ());
    }

    Conditions {
        import,
        require,
        style,
    }
}

fn runtime_bundle_options(custom_conditions: &[String]) -> BundleOptions {
    BundleOptions {
        target: Target::Bun,
        packages: Packages::Bundle,
        jsx: jsx::Pragma::default(),
        extension_order: ExtensionOrder {
            default: ExtensionOrderGroup {
                default: owned_byte_list(DEFAULT_EXT_BUN),
                esm: owned_byte_list(MODULE_EXT),
            },
            node_modules: ExtensionOrderGroup {
                default: owned_byte_list(NM_EXT_BUN),
                esm: owned_byte_list(NM_MODULE_EXT),
            },
            css: owned_byte_list(&[b".css"]),
        },
        conditions: build_conditions(custom_conditions),
        external: ExternalModules::default(),
        extra_cjs_extensions: Box::default(),
        framework: None,
        global_cache: GlobalCache::disable,
        install: None,
        load_package_json: true,
        load_tsconfig_json: true,
        main_field_extension_order: owned_byte_list(MAIN_FIELD_EXT),
        main_fields: owned_byte_list(MAIN_FIELDS_BUN),
        main_fields_is_default: true,
        mark_builtins_as_external: false,
        polyfill_node_globals: false,
        install_preference: OfflineMode::Online,
        preserve_symlinks: false,
        rewrite_jest_for_tests: false,
        tsconfig_override: None,
        tsconfig_override_json: None,
        production: false,
        force_node_env: ForceNodeEnv::Unspecified,
        output_dir: Box::default(),
        root_dir: Box::default(),
        public_path: Box::default(),
        compile: false,
        supports_multiple_outputs: false,
        tree_shaking: false,
        allow_runtime: false,
    }
}

fn init_resolver_fs() -> *mut bun_resolver::fs::FileSystem {
    static FS_INIT: Once = Once::new();
    FS_INIT.call_once(|| {
        let _ = bun_resolver::fs::FileSystem::init(None);
    });
    bun_resolver::fs::FileSystem::init(None).expect("bun_resolver FileSystem::init failed")
}

struct UpstreamResolver {
    // Field order matters: `resolver` borrows `_log`, so `resolver` drops first.
    resolver: bun_resolver::Resolver<'static>,
    _log: Box<Log>,
    arena: Arena,
}

impl UpstreamResolver {
    fn new(custom_conditions: &[String]) -> Self {
        let mut log = Box::new(Log::init());
        let log_ptr = NonNull::from(&mut *log);
        let fs = init_resolver_fs();
        let opts = runtime_bundle_options(custom_conditions);
        let mut resolver = bun_resolver::Resolver::init1(log_ptr, fs, opts);
        // Match upstream runtime `jsc_hooks.rs`: `"main"` wins over `"module"`.
        resolver.prefer_module_field = false;
        // Start with a fresh view of the global dir/entries cache for each new Resolver.
        resolver.clear_dir_caches();
        Self {
            resolver,
            _log: log,
            arena: Arena::new(),
        }
    }

    fn with_ast_scope<R>(
        &mut self,
        f: impl FnOnce(&mut bun_resolver::Resolver<'static>) -> R,
    ) -> R {
        let mut ast = ASTMemoryAllocator::borrowing(&self.arena);
        let _scope = ast.enter();
        f(&mut self.resolver)
    }

    fn clear_log(&mut self) {
        let log = self.resolver.log_mut();
        log.msgs.clear();
        log.errors = 0;
        log.warnings = 0;
    }

    fn take_notes(&mut self) -> Vec<ResolveNote> {
        let log = self.resolver.log_mut();
        let notes = log.msgs.drain(..).filter_map(msg_to_note).collect();
        log.errors = 0;
        log.warnings = 0;
        notes
    }

    fn bust_dir(&mut self, path: &str) -> bool {
        let norm = normalize(path);
        self.resolver.bust_dir_cache(norm.as_bytes())
    }

    fn bust_for_result(&mut self, result: &bun_resolver::Result, from_dir: &str) {
        let path = String::from_utf8_lossy(result.path_pair.primary.text());
        let _ = self.bust_dir(dirname(&path));
        let _ = self.bust_dir(from_dir);
    }

    fn bust_for_miss(&mut self, from_dir: &str, spec: &str) -> bool {
        let mut busted = self.bust_dir(from_dir);
        if is_relative_or_absolute(spec) {
            let joined = join(from_dir, spec);
            busted |= self.bust_dir(&joined);
            busted |= self.bust_dir(dirname(&joined));
        }
        busted
    }
}

fn msg_to_note(msg: bun_ast::Msg) -> Option<ResolveNote> {
    let loc = msg.data.location?;
    let file = String::from_utf8_lossy(&loc.file).into_owned();
    let line_text = loc
        .line_text
        .as_deref()
        .map(|text| String::from_utf8_lossy(text).into_owned())
        .unwrap_or_default();
    let line = usize::try_from(loc.line.max(0)).unwrap_or(0);
    let column = usize::try_from(loc.column.max(0)).unwrap_or(0);
    let message = String::from_utf8_lossy(&msg.data.text).into_owned();
    Some(ResolveNote {
        file,
        line_text,
        line,
        column,
        message,
    })
}

fn is_stale_file_result(result: &bun_resolver::Result) -> bool {
    if result.flags.is_external() {
        return false;
    }
    let path = String::from_utf8_lossy(result.path_pair.primary.text());
    !is_file(&path)
}

pub struct Resolver {
    experimental_stream_iter: bool,
    inner: RefCell<UpstreamResolver>,
    object_modules: RefCell<HashMap<String, String>>,
    /// `mock.module()` replacements by resolved (or, for a missing file, normalized) path.
    mocked_files: RefCell<HashMap<String, String>>,
    /// `mock.module()` replacements of builtins by canonical name; only imports see them.
    mocked_builtins: RefCell<HashMap<String, String>>,
    /// What each `mock.module()` key replaces, for `require.resolve` and `import.meta.resolve`.
    mock_targets: RefCell<HashMap<String, String>>,
    /// Mock keys resolution ignores while `register_mock` looks up the real target.
    suspended_mocks: RefCell<Vec<String>>,
    next_object_module: Cell<u64>,
    notes: RefCell<Vec<ResolveNote>>,
    /// Found require() targets by importing directory and specifier (see `resolve`).
    required: RefCell<HashMap<String, String>>,
    /// Moves on every `forget_required`: while it holds, this process changed no path, plugin
    /// module or mock, so a host may reuse an import resolution it made (`resolverGeneration`).
    generation: Cell<u64>,
}

#[derive(Clone)]
pub struct ResolveNote {
    pub file: String,
    pub line_text: String,
    pub line: usize,
    pub column: usize,
    pub message: String,
}

impl Resolver {
    #[cfg(test)]
    pub fn new() -> Self {
        Self::with_conditions(Vec::new())
    }

    pub fn with_conditions(conditions: Vec<String>) -> Self {
        Self {
            experimental_stream_iter: false,
            inner: RefCell::new(UpstreamResolver::new(&conditions)),
            object_modules: RefCell::new(HashMap::new()),
            mocked_files: RefCell::new(HashMap::new()),
            mock_targets: RefCell::new(HashMap::new()),
            mocked_builtins: RefCell::new(HashMap::new()),
            suspended_mocks: RefCell::new(Vec::new()),
            next_object_module: Cell::new(0),
            notes: RefCell::new(Vec::new()),
            required: RefCell::new(HashMap::new()),
            generation: Cell::new(0),
        }
    }

    pub fn with_experimental_stream_iter(mut self, enabled: bool) -> Self {
        self.experimental_stream_iter = enabled;
        self
    }

    pub fn builtin_name(&self, spec: &str) -> Option<String> {
        if self.experimental_stream_iter && (spec == "stream/iter" || spec == "node:stream/iter") {
            return Some("node:stream/iter".to_owned());
        }
        builtin_name(spec)
    }

    pub fn register_object_module(&self, name: &str) -> String {
        let key = self.next_object_key();
        self.object_modules
            .borrow_mut()
            .insert(name.to_owned(), key.clone());
        // An `imports` alias remembered before may now name this module.
        self.forget_required();
        key
    }

    /// `mock.module(spec)` from the file `from`: every later import or require that resolves
    /// to the same target, through any specifier, loads the returned module key instead.
    /// The target is what an import of `spec` resolves to, ignoring earlier mocks (Bun mocks a
    /// package's import entry); a builtin is its canonical `node:` name; a missing relative or
    /// absolute file is its normalized path; any other missing name is the name itself.
    /// Mocking the same target again replaces the earlier mock.
    pub fn register_mock(&self, spec: &str, from: &str) -> String {
        let key = self.next_object_key();
        let suspended = std::mem::take(&mut *self.suspended_mocks.borrow_mut());
        let resolved = self.resolve_target(spec, from);
        *self.suspended_mocks.borrow_mut() = suspended;
        let original = match resolved {
            MockTarget::File(path) => {
                self.mocked_files
                    .borrow_mut()
                    .insert(path.clone(), key.clone());
                path
            }
            MockTarget::Name(name) if self.builtin_name(&name).is_some() => {
                self.mocked_builtins
                    .borrow_mut()
                    .insert(name.clone(), key.clone());
                name
            }
            MockTarget::Name(name) => {
                self.object_modules
                    .borrow_mut()
                    .insert(name.clone(), key.clone());
                name
            }
        };
        self.mock_targets.borrow_mut().insert(key.clone(), original);
        self.forget_required();
        key
    }

    fn resolve_target(&self, spec: &str, from: &str) -> MockTarget {
        // Earlier mocks of the same target must not hide it.
        let mocked: Vec<String> = self.mock_targets.borrow().keys().cloned().collect();
        self.suspended_mocks.borrow_mut().extend(mocked);
        let resolved = self.resolve_unmocked(spec, from, Kind::Import);
        self.suspended_mocks.borrow_mut().clear();
        match resolved {
            Ok(Resolved::File(path)) => MockTarget::File(path),
            Ok(Resolved::Builtin(name)) if !name.starts_with("bun:plugin:") => {
                MockTarget::Name(name)
            }
            _ if is_relative_or_absolute(spec) => {
                MockTarget::File(normalize(&join(directory_of(from), spec)))
            }
            _ => MockTarget::Name(self.builtin_name(spec).unwrap_or_else(|| spec.to_owned())),
        }
    }

    /// The path or name a `mock.module()` key replaces.
    pub fn mock_target(&self, key: &str) -> Option<String> {
        self.mock_targets.borrow().get(key).cloned()
    }

    fn active_mock(&self, key: Option<&String>) -> Option<String> {
        key.filter(|key| !self.suspended_mocks.borrow().contains(key))
            .cloned()
    }

    fn next_object_key(&self) -> String {
        let next = self.next_object_module.get();
        self.next_object_module.set(next + 1);
        format!("bun:plugin:{next}")
    }

    /// `Bun.plugin.clearAll()`: plugin modules and every `mock.module()` mock.
    pub fn clear_object_modules(&self) {
        self.object_modules.borrow_mut().clear();
        self.mocked_files.borrow_mut().clear();
        self.mocked_builtins.borrow_mut().clear();
        self.mock_targets.borrow_mut().clear();
        self.forget_required();
    }

    /// Drop every remembered require() target and cached directory/package/tsconfig lookup:
    /// a path was added, removed, edited or renamed, or the plugin modules changed.
    pub fn forget_required(&self) {
        self.required.borrow_mut().clear();
        self.inner.borrow_mut().resolver.clear_dir_caches();
        self.generation.set(self.generation.get() + 1);
    }

    /// See the `generation` field. It never wraps in practice: one bump per changing call.
    pub fn generation(&self) -> u64 {
        self.generation.get()
    }

    /// Resolve `spec` imported from the file `from` (or a directory path ending
    /// in `/` for the entry point / eval code).
    pub fn resolve(&self, spec: &str, from: &str, kind: Kind) -> Result<Resolved, String> {
        let resolved = match self.resolve_unmocked(spec, from, kind) {
            Ok(resolved) => resolved,
            // A mocked file need not exist, whether named by a path or a file: URL.
            Err(error)
                if !self.mocked_files.borrow().is_empty()
                    && (is_relative_or_absolute(spec) || spec.starts_with("file:")) =>
            {
                let path = match file_url_to_path(spec) {
                    Some(path) => normalize(&path),
                    None => normalize(&join(directory_of(from), spec)),
                };
                return self
                    .active_mock(self.mocked_files.borrow().get(&path))
                    .map(Resolved::Builtin)
                    .ok_or(error);
            }
            Err(error) => return Err(error),
        };
        let Resolved::File(path) = &resolved else {
            return Ok(resolved);
        };
        Ok(self
            .active_mock(self.mocked_files.borrow().get(path))
            .map_or(resolved, Resolved::Builtin))
    }

    fn resolve_plugin_or_builtin(&self, spec: &str, kind: Kind) -> Option<Resolved> {
        if let Some(key) = self.active_mock(self.object_modules.borrow().get(spec)) {
            return Some(Resolved::Builtin(key));
        }
        let name = self.builtin_name(spec)?;
        // A builtin mock covers every import spelling; require() keeps the real builtin, as in Bun.
        let mocked = (kind == Kind::Import)
            .then(|| self.active_mock(self.mocked_builtins.borrow().get(&name)))
            .flatten();
        Some(Resolved::Builtin(mocked.unwrap_or(name)))
    }

    fn resolve_unmocked(&self, spec: &str, from: &str, kind: Kind) -> Result<Resolved, String> {
        self.notes.borrow_mut().clear();
        if let Some(resolved) = self.resolve_plugin_or_builtin(spec, kind) {
            return Ok(resolved);
        }
        if spec.starts_with("node:") {
            return Err(format!("No such built-in module: {spec}"));
        }
        if spec.starts_with("bun:") {
            return Err(format!("Cannot find module '{spec}' from '{from}'"));
        }
        if spec.starts_with("data:") && !spec[5..].contains(',') {
            return Err(format!(
                "Cannot resolve invalid data URL '{spec}' from '{from}'"
            ));
        }
        let from_dir = directory_of(from);
        if kind == Kind::Import {
            return self.resolve_in(spec, from, from_dir, kind);
        }
        // Callers re-resolve on every require(), so a found target is kept until this process
        // changes a path or a plugin module (`forget_required`). Failures are never kept.
        let key = format!("{from_dir}\0{spec}");
        if let Some(path) = self.required.borrow().get(&key) {
            return Ok(Resolved::File(path.clone()));
        }
        let resolved = self.resolve_in(spec, from, from_dir, kind);
        if let Ok(Resolved::File(path)) = &resolved {
            let mut required = self.required.borrow_mut();
            if required.len() >= REQUIRED_LIMIT {
                required.clear();
            }
            required.insert(key, path.clone());
        }
        resolved
    }

    fn resolve_in(
        &self,
        spec: &str,
        from: &str,
        from_dir: &str,
        kind: Kind,
    ) -> Result<Resolved, String> {
        let resolved = self.resolve_in_raw(spec, from, from_dir, kind)?;
        Ok(match resolved {
            Resolved::File(path) => Resolved::File(host::realpath(&path).unwrap_or(path)),
            Resolved::Builtin(name) => Resolved::Builtin(name),
        })
    }

    fn resolve_in_raw(
        &self,
        spec: &str,
        from: &str,
        from_dir: &str,
        kind: Kind,
    ) -> Result<Resolved, String> {
        let import_kind = match kind {
            Kind::Import => ImportKind::Stmt,
            Kind::Require => ImportKind::Require,
        };
        let target_spec: Cow<'_, str> = if spec.starts_with("file:") {
            Cow::Owned(file_url_to_path(spec).ok_or_else(|| format!("Invalid file URL: {spec}"))?)
        } else {
            Cow::Borrowed(spec)
        };

        // Honor plugin/object-module and mocked-builtin overrides for `#imports` aliases
        // before falling through to on-disk package resolution.
        if target_spec.starts_with('#')
            && (!self.object_modules.borrow().is_empty()
                || (kind == Kind::Import && !self.mocked_builtins.borrow().is_empty()))
            && let Some(mapped) = self.resolve_import_alias(from_dir, &target_spec, import_kind)
            && let Some(resolved) = self.resolve_plugin_or_builtin(&mapped, kind)
        {
            return Ok(resolved);
        }

        if let Some(resolved) = self.resolve_upstream(from_dir, &target_spec, import_kind, kind) {
            return Ok(resolved);
        }

        // If `from_dir` passes through a symlink, retry from its canonical directory so
        // sibling isolated-store dependencies resolve from the real package root.
        if let Ok(real_dir) = host::realpath(from_dir)
            && real_dir != from_dir
            && let Some(resolved) =
                self.resolve_upstream(&real_dir, &target_spec, import_kind, kind)
        {
            return Ok(resolved);
        }

        Err(not_found_error(spec, from))
    }

    fn resolve_import_alias(
        &self,
        from_dir: &str,
        spec: &str,
        import_kind: ImportKind,
    ) -> Option<String> {
        let mut inner = self.inner.borrow_mut();
        let bytes = inner.with_ast_scope(|resolver| {
            resolver.resolve_package_import_alias(from_dir.as_bytes(), spec.as_bytes(), import_kind)
        })?;
        Some(String::from_utf8_lossy(&bytes).into_owned())
    }

    fn resolve_upstream(
        &self,
        from_dir: &str,
        spec: &str,
        import_kind: ImportKind,
        kind: Kind,
    ) -> Option<Resolved> {
        let mut inner = self.inner.borrow_mut();
        inner.clear_log();
        let attempt = inner.with_ast_scope(|resolver| {
            resolver.resolve(from_dir.as_bytes(), spec.as_bytes(), import_kind)
        });
        let result = match attempt {
            Ok(res) if is_stale_file_result(&res) => {
                inner.bust_for_result(&res, from_dir);
                inner.clear_log();
                inner
                    .with_ast_scope(|resolver| {
                        resolver.resolve(from_dir.as_bytes(), spec.as_bytes(), import_kind)
                    })
                    .ok()?
            }
            Ok(res) => res,
            Err(_) => self.retry_upstream_miss(&mut inner, from_dir, spec, import_kind)?,
        };
        drop(inner);
        self.translate_result(result, kind)
    }

    fn retry_upstream_miss(
        &self,
        inner: &mut UpstreamResolver,
        from_dir: &str,
        spec: &str,
        import_kind: ImportKind,
    ) -> Option<bun_resolver::Result> {
        let first_notes = inner.take_notes();
        if !first_notes.is_empty() || !inner.bust_for_miss(from_dir, spec) {
            self.notes.borrow_mut().extend(first_notes);
            return None;
        }
        inner.clear_log();
        match inner.with_ast_scope(|resolver| {
            resolver.resolve(from_dir.as_bytes(), spec.as_bytes(), import_kind)
        }) {
            Ok(res) => Some(res),
            Err(_) => {
                self.notes.borrow_mut().extend(inner.take_notes());
                None
            }
        }
    }

    fn translate_result(&self, result: bun_resolver::Result, kind: Kind) -> Option<Resolved> {
        let text = String::from_utf8_lossy(result.path_pair.primary.text()).into_owned();
        if result.flags.is_external() {
            return self.resolve_plugin_or_builtin(&text, kind);
        }
        Some(Resolved::File(text))
    }

    pub fn notes(&self) -> Vec<ResolveNote> {
        self.notes.borrow().clone()
    }

    /// The `type` field governing a file: `Some(true)` for "module",
    /// `Some(false)` for "commonjs", `None` when unspecified.
    pub fn package_type_is_module(&self, file: &str) -> Option<bool> {
        let dir = normalize(dirname(file));
        let mut inner = self.inner.borrow_mut();
        let info = inner
            .with_ast_scope(|resolver| resolver.read_dir_info(dir.as_bytes()))
            .ok()??;
        match info.package_json_for_module_type?.module_type {
            ModuleType::Esm => Some(true),
            ModuleType::Cjs => Some(false),
            ModuleType::Unknown => None,
        }
    }
}

enum MockTarget {
    File(String),
    Name(String),
}

/// The directory a specifier is relative to: `from` itself when it ends in `/` (the entry
/// point or eval code), otherwise the file's directory.
fn directory_of(from: &str) -> &str {
    let dir = if from.ends_with('/') {
        from.trim_end_matches('/')
    } else {
        dirname(from)
    };
    if dir.is_empty() { "/" } else { dir }
}

fn is_relative_or_absolute(spec: &str) -> bool {
    spec.starts_with('/')
        || spec.starts_with("./")
        || spec.starts_with("../")
        || spec == "."
        || spec == ".."
}

fn not_found_error(spec: &str, from: &str) -> String {
    if is_relative_or_absolute(spec)
        || spec.starts_with("file:")
        || spec.starts_with('#')
        || spec.contains('/')
    {
        return format!("Cannot find module '{spec}' from '{from}'");
    }
    format!("Cannot find package '{spec}' from '{from}'")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        assert_eq!(normalize("/a/./b/../c//d"), "/a/c/d");
        assert_eq!(dirname("/a/b.js"), "/a");
        assert_eq!(dirname("/b.js"), "/");
        assert_eq!(builtin_name("fs"), Some("node:fs".into()));
        assert_eq!(builtin_name("node:fs"), Some("node:fs".into()));
        assert_eq!(builtin_name("bun:test"), Some("bun:test".into()));
        assert_eq!(builtin_name("lodash"), None);
    }
}

#[cfg(test)]
#[path = "resolve_tests.rs"]
mod resolve_tests;
