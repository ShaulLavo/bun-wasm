//! Bun's real transpiler, compiled to wasm.
//!
//! This is the same parse → print path `Bun.Transpiler#transformSync` takes
//! (vendor/bun/src/runtime/api/JSTranspiler.rs), minus the JavaScriptCore
//! glue: TypeScript/JSX/JSON/TOML in, ESM JavaScript out.
use std::{borrow::Cow, cell::RefCell};

pub mod data;
pub mod prepare;
mod record_fixup;
mod register;
pub use register::commonjs_metadata_name;

use bun_alloc::Arena;
use bun_ast::Loader as BunLoader;
use bun_bundler::transpiler::{ParseOptions, Transpiler};
use bun_options_types::schema::api;

pub use bun_wyhash::hash as wyhash;

fn path_to_nul_bytes(path: &std::path::Path) -> Option<Vec<u8>> {
    let bytes = path.as_os_str().as_encoded_bytes();
    if bytes.is_empty() {
        return None;
    }
    let mut nul = Vec::with_capacity(bytes.len() + 1);
    nul.extend_from_slice(bytes);
    nul.push(0);
    Some(nul)
}

fn push_len_prefixed(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend_from_slice(&(bytes.len() as u64).to_le_bytes());
    out.extend_from_slice(bytes);
}

fn push_env_lookup(out: &mut Vec<u8>, env: &bun_dotenv::Loader, key: &[u8]) {
    if key.is_empty() {
        return;
    }
    match env.get(key) {
        Some(val) => {
            out.push(1);
            push_len_prefixed(out, val);
        }
        None => out.push(0),
    }
}

fn push_dollar_env_expansions(out: &mut Vec<u8>, env: &bun_dotenv::Loader, bytes: &[u8]) {
    let Some(rest) = bytes.strip_prefix(b"$") else {
        return;
    };
    let trimmed = rest.trim_ascii();
    let trimmed_slashes = {
        let mut s = rest;
        while let Some(next) = s.strip_prefix(b"/") {
            s = next;
        }
        while let Some(next) = s.strip_suffix(b"/") {
            s = next;
        }
        s
    };
    push_env_lookup(out, env, bytes);
    push_env_lookup(out, env, rest);
    push_env_lookup(out, env, trimmed);
    push_env_lookup(out, env, trimmed_slashes);
}

fn encode_opt_ini_expr(
    expr: Option<&bun_ast::Expr>,
    env: &bun_dotenv::Loader,
    out: &mut Vec<u8>,
    depth: usize,
) {
    match expr {
        Some(inner) => {
            out.push(1);
            encode_ini_expr(inner, env, out, depth);
        }
        None => out.push(0),
    }
}

fn encode_ini_expr(
    expr: &bun_ast::Expr,
    env: &bun_dotenv::Loader,
    out: &mut Vec<u8>,
    depth: usize,
) {
    if depth > 64 {
        out.push(254);
        return;
    }
    match &expr.data {
        bun_ast::ExprData::EString(s) if s.is_utf16 => {
            out.push(1);
            let units = s.slice16();
            out.extend_from_slice(&(units.len() as u64).to_le_bytes());
            for unit in units {
                out.extend_from_slice(&unit.to_le_bytes());
            }
            if units.first() == Some(&(b'$' as u16)) {
                let utf8 = String::from_utf16_lossy(units);
                push_dollar_env_expansions(out, env, utf8.as_bytes());
            }
        }
        bun_ast::ExprData::EString(s) => {
            out.push(0);
            let slice = s.slice8();
            push_len_prefixed(out, slice);
            push_dollar_env_expansions(out, env, slice);
        }
        bun_ast::ExprData::EBoolean(b) | bun_ast::ExprData::EBranchBoolean(b) => {
            out.push(2);
            out.push(u8::from(b.value));
        }
        bun_ast::ExprData::ENumber(n) => {
            out.push(3);
            out.extend_from_slice(&n.value().to_bits().to_le_bytes());
        }
        bun_ast::ExprData::ENull(_) => out.push(4),
        bun_ast::ExprData::EUndefined(_) => out.push(5),
        bun_ast::ExprData::EArray(arr) => {
            out.push(6);
            let items = arr.slice();
            out.extend_from_slice(&(items.len() as u64).to_le_bytes());
            for item in items {
                encode_ini_expr(item, env, out, depth + 1);
            }
        }
        bun_ast::ExprData::EObject(obj) => {
            out.push(7);
            let props = obj.properties.as_slice();
            out.extend_from_slice(&(props.len() as u64).to_le_bytes());
            for prop in props {
                encode_opt_ini_expr(prop.key.as_ref(), env, out, depth + 1);
                encode_opt_ini_expr(prop.value.as_ref(), env, out, depth + 1);
            }
        }
        _ => out.push(255),
    }
}

/// Parse a `.npmrc` file with Bun's own INI loader and return its resolved
/// `cache` directory (if any), honoring the current process environment.
pub fn parse_npmrc_cache_dir(path: &std::path::Path) -> Option<std::path::PathBuf> {
    let nul = path_to_nul_bytes(path)?;
    let zpath = bun_core::ZStr::from_buf(&nul, nul.len() - 1);
    let mut env = bun_dotenv::Loader::init();
    if env.load_process().is_err() {
        return None;
    }
    let arena = Arena::new();
    let mut ast = bun_ast::ASTMemoryAllocator::borrowing(&arena);
    let _scope = ast.enter();
    let mut install = api::BunInstall::default();
    let empty_bunfig = api::BunInstall::default();
    bun_ini::load_npmrc_config(
        &mut install,
        &empty_bunfig,
        &env,
        bun_ini::NpmrcDiagnostics::Discard,
        &[zpath],
    );
    let dir = install.cache_directory?;
    (!dir.is_empty()).then(|| std::path::PathBuf::from(String::from_utf8_lossy(&dir).into_owned()))
}

/// Parse every active `.npmrc` file with Bun's own INI parser (`bun_ini::Parser`)
/// and serialize the complete resolved AST (after BOM conversion, JSON escape
/// decoding, and environment-variable interpolation) into a canonical fingerprint.
pub fn fingerprint_npmrc(paths: &[&std::path::Path]) -> Vec<u8> {
    let mut env = bun_dotenv::Loader::init();
    if env.load_process().is_err() {
        return Vec::new();
    }
    let mut out = Vec::new();
    out.extend_from_slice(b"npmrc-ast-v1\0");
    let mut parsed_any = false;
    for path in paths {
        let Some(nul) = path_to_nul_bytes(path) else {
            continue;
        };
        let zpath = bun_core::ZStr::from_buf(&nul, nul.len() - 1);
        let Ok(source) =
            bun_ast::source_from_file(zpath, bun_ast::ToSourceOptions { convert_bom: true })
        else {
            continue;
        };
        let arena = Arena::new();
        let mut ast = bun_ast::ASTMemoryAllocator::borrowing(&arena);
        let _scope = ast.enter();
        let mut parser = bun_ini::Parser::init(&source, &env);
        if parser.parse(&arena).is_err() {
            continue;
        }
        parsed_any = true;
        push_len_prefixed(&mut out, &nul[..nul.len() - 1]);
        encode_ini_expr(&parser.out, &env, &mut out, 0);
    }
    if !parsed_any {
        return Vec::new();
    }
    out
}

fn has_suffix_ignore_ascii_case(bytes: &[u8], suffix: &[u8]) -> bool {
    bytes.len() >= suffix.len() && bytes[bytes.len() - suffix.len()..].eq_ignore_ascii_case(suffix)
}

fn is_tarball_spec(bytes: &[u8]) -> bool {
    has_suffix_ignore_ascii_case(bytes, b".tgz")
        || has_suffix_ignore_ascii_case(bytes, b".tar.gz")
        || has_suffix_ignore_ascii_case(bytes, b".tar")
}

fn is_dist_tag_with_leading_digit(bytes: &[u8]) -> bool {
    if bytes
        .iter()
        .any(|b| matches!(b, b'|' | b'+' | b' ' | b'\t' | b'\n' | b'\r' | 0x0B | 0x0C))
    {
        return false;
    }
    let parsed = bun_semver::Version::parse_utf8(bytes);
    !parsed.valid && parsed.wildcard != bun_semver::query::Wildcard::None
}

fn is_scp_like_path(bytes: &[u8]) -> bool {
    if bytes.len() < 3 {
        return false;
    }
    let mut at_index: Option<usize> = None;
    for (i, &c) in bytes.iter().enumerate() {
        if c == b'@' && at_index.is_none() {
            at_index = Some(i);
            continue;
        }
        if c == b':' {
            return !bytes[i..].starts_with(b"://") && i > at_index.map_or(0, |idx| idx + 1);
        }
        if c == b'/' {
            return at_index.is_some_and(|idx| i > idx + 1);
        }
    }
    false
}

fn is_github_shorthand(bytes: &[u8]) -> bool {
    let Some(&first) = bytes.first() else {
        return false;
    };
    if first == b'.' || first == b'/' {
        return false;
    }
    let mut pound_idx: Option<usize> = None;
    let mut seen_slash = false;
    for (i, &c) in bytes.iter().enumerate() {
        if c == b'#' {
            pound_idx = Some(i);
            continue;
        }
        if pound_idx.is_some() {
            continue;
        }
        if matches!(c, b':' | b'@' | b' ' | b'\t' | b'\n' | b'\r' | 0x0B | 0x0C) {
            return false;
        }
        if c == b'/' {
            if seen_slash {
                return false;
            }
            seen_slash = true;
        }
    }
    let end_char = match pound_idx {
        Some(0) => None,
        Some(pi) => Some(bytes[pi - 1]),
        None => bytes.last().copied(),
    };
    seen_slash && end_char != Some(b'/')
}

fn is_git_protocol_spec(bytes: &[u8]) -> bool {
    let Some(rest) = bytes.strip_prefix(b"git") else {
        return false;
    };
    if rest.starts_with(b"://")
        || rest.starts_with(b"+ssh:")
        || rest.starts_with(b"+file:")
        || rest.starts_with(b"+git:")
        || rest.starts_with(b"+http://")
        || rest.starts_with(b"+https://")
    {
        return true;
    }
    rest.strip_prefix(b"hub:").is_some_and(is_github_shorthand)
}

fn split_npm_alias_version(target: &[u8]) -> Option<&[u8]> {
    let search_from = usize::from(target.first() == Some(&b'@'));
    let offset = target[search_from..].iter().position(|&b| b == b'@')?;
    Some(&target[search_from + offset + 1..])
}

/// Classify whether a dependency version specifier resolves to `VersionTag::DistTag`,
/// matching upstream `vendor/bun/src/install/dependency.rs`'s `Tag::infer` via `bun_semver`.
pub fn is_dependency_dist_tag(range: &str) -> bool {
    is_dependency_dist_tag_bytes(range.as_bytes())
}

fn is_dependency_dist_tag_bytes(bytes: &[u8]) -> bool {
    let Some(&first) = bytes.first() else {
        return true;
    };
    if bytes.len() >= 3 && first.is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/' {
        return false;
    }
    if matches!(
        first,
        b'=' | b'>' | b'<' | b'^' | b'*' | b'|' | b'.' | b'~' | b'/'
    ) {
        return false;
    }
    if first.is_ascii_digit() {
        return !is_tarball_spec(bytes) && is_dist_tag_with_leading_digit(bytes);
    }
    if first == b'v' {
        if is_tarball_spec(bytes) || is_github_shorthand(bytes) || is_scp_like_path(bytes) {
            return false;
        }
        return match bytes.get(1) {
            Some(b'0'..=b'9') => is_dist_tag_with_leading_digit(bytes),
            _ => true,
        };
    }
    if matches!(first, b'x' | b'X') && (bytes.len() == 1 || bytes[1] == b'.') {
        return false;
    }
    if let Some(target) = bytes.strip_prefix(b"npm:") {
        return split_npm_alias_version(target).is_some_and(is_dependency_dist_tag_bytes);
    }
    if bytes.starts_with(b"file:")
        || bytes.starts_with(b"catalog:")
        || bytes.starts_with(b"http:")
        || bytes.starts_with(b"https:")
        || bytes.starts_with(b"ssh:")
        || bytes.starts_with(b"link:")
        || bytes.starts_with(b"workspace:")
        || bytes.starts_with(b"patch:")
        || is_git_protocol_spec(bytes)
    {
        return false;
    }
    if is_tarball_spec(bytes) || is_github_shorthand(bytes) || is_scp_like_path(bytes) {
        return false;
    }
    !bytes.contains(&b'|')
}

#[allow(non_snake_case)]
#[unsafe(no_mangle)]
pub extern "C" fn URL__getHref(input: &bun_core::String) -> bun_core::String {
    let utf8 = input.to_utf8();
    let Ok(text) = core::str::from_utf8(utf8.slice()) else {
        return bun_core::String::DEAD;
    };
    let Ok(parsed) = url::Url::parse(text) else {
        return bun_core::String::DEAD;
    };
    let bytes = parsed.as_str().as_bytes();
    if bytes.is_empty() {
        return bun_core::String::EMPTY;
    }
    let leaked: &'static [u8] = Box::leak(bytes.to_vec().into_boxed_slice());
    bun_core::String::borrow_utf8(leaked)
}

#[unsafe(no_mangle)]
pub fn __bun_regex_drop(_regex: core::ptr::NonNull<()>) {
    // `bunwasm-transpiler` only invokes `bun_ini::load_npmrc_config` and never
    // compiles PnpmMatcher regexes, so `CompiledRegularExpression::drop` is unreachable.
}

extern crate bunwasm_glue;
#[cfg(target_os = "wasi")]
extern crate bunwasm_posix;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Loader {
    Js,
    Jsx,
    Ts,
    Tsx,
    Json,
    Toml,
    Yaml,
    Json5,
    Jsonc,
    Text,
}

impl Loader {
    fn to_bun(self) -> BunLoader {
        match self {
            Loader::Js => BunLoader::Js,
            Loader::Jsx => BunLoader::Jsx,
            Loader::Ts => BunLoader::Ts,
            Loader::Tsx => BunLoader::Tsx,
            Loader::Json => BunLoader::Json,
            Loader::Toml => BunLoader::Toml,
            Loader::Yaml => BunLoader::Yaml,
            Loader::Json5 => BunLoader::Json5,
            Loader::Jsonc => BunLoader::Jsonc,
            Loader::Text => BunLoader::Text,
        }
    }

    /// Bun's own extension table (`.mts`, `.cjs`, `.jsonc`, ...).
    pub fn from_path(path: &str) -> Option<Loader> {
        let ext = path.rsplit_once('.').map(|(_, e)| e)?;
        Some(match ext {
            "js" | "mjs" | "cjs" => Loader::Js,
            "jsx" => Loader::Jsx,
            "ts" | "mts" | "cts" => Loader::Ts,
            "tsx" => Loader::Tsx,
            "json" => Loader::Json,
            "jsonc" => Loader::Jsonc,
            "json5" => Loader::Json5,
            "yaml" | "yml" => Loader::Yaml,
            "toml" => Loader::Toml,
            "txt" => Loader::Text,
            _ => return None,
        })
    }
}

struct State {
    // Field order matters: `transpiler` borrows `arena` and drops first.
    transpiler: Transpiler<'static>,
    log: Box<bun_ast::Log>,
    tsconfig: Option<Box<bun_resolver::tsconfig_json::TSConfigJSON>>,
    public_api: bool,
    _arena: Box<Arena>,
}

thread_local! {
    static STATE: RefCell<Option<State>> = const { RefCell::new(None) };
}

fn init_state() -> Result<State, String> {
    init_with_options(
        api::TransformOptions {
            disable_hmr: true,
            target: Some(api::Target::Bun),
            ..Default::default()
        },
        api::DotEnvBehavior::LoadAllWithoutInlining,
    )
}

fn init_with_options(
    opts: api::TransformOptions,
    env_behavior: api::DotEnvBehavior,
) -> Result<State, String> {
    let arena = Box::new(Arena::new());
    // SAFETY: the arena is boxed and lives as long as `State`, which owns it.
    let arena_ref: &'static Arena = unsafe { &*(&*arena as *const Arena) };
    let mut ast_alloc = bun_ast::ASTMemoryAllocator::borrowing(arena_ref);
    let _ast_scope = ast_alloc.enter();
    let mut log = Box::new(bun_ast::Log::init());
    let mut transpiler = Transpiler::init(arena_ref, &raw mut *log, opts, None)
        .map_err(|e| format!("transpiler init: {e:?}"))?;
    transpiler.configure_linker_with_auto_jsx(false);
    transpiler.options.env.behavior = env_behavior;
    transpiler.options.env.disable_default_env_files =
        env_behavior == api::DotEnvBehavior::LoadAllWithoutInlining;
    transpiler
        .configure_defines()
        .map_err(|e| format!("transpiler defines: {e:?}"))?;
    transpiler.options.transform_only = true;
    transpiler.options.tree_shaking = false;
    Ok(State {
        transpiler,
        log,
        tsconfig: None,
        public_api: false,
        _arena: arena,
    })
}

/// The public JS API uses the same Bun parser/printer with its own options,
/// rather than the module loader's Bun target and source-preserving fast path.
pub fn public_transpile(
    source: &[u8],
    options: &str,
    action: &str,
    name: &str,
) -> Result<String, String> {
    let options: serde_json::Value = serde_json::from_str(options).map_err(|e| e.to_string())?;
    let target = match options["target"].as_str().unwrap_or("browser") {
        "bun" => api::Target::Bun,
        "node" => api::Target::Node,
        _ => api::Target::Browser,
    };
    let define = options["define"].as_object().map(|entries| {
        let mut map = api::StringMap::EMPTY;
        for (key, value) in entries {
            map.keys.push(key.as_bytes().into());
            map.values
                .push(value.as_str().unwrap_or("").as_bytes().into());
        }
        map
    });
    let tsconfig_bytes = match options["tsconfig"].as_str() {
        Some(text) => text.as_bytes().to_vec(),
        None => serde_json::to_vec(&options["tsconfig"]).map_err(|e| e.to_string())?,
    };
    let mut state = init_with_options(
        api::TransformOptions {
            target: Some(target),
            disable_hmr: true,
            define,
            ..Default::default()
        },
        api::DotEnvBehavior::Disable,
    )?;
    state.public_api = true;
    configure_public(&mut state, &options, &tsconfig_bytes)?;
    if action == "validate" {
        return Ok(String::new());
    }
    let loader = if name == "text" {
        Loader::Text
    } else {
        Loader::from_path(&format!("input.{name}"))
            .ok_or_else(|| format!("Invalid loader: {name}"))?
    };
    let source = String::from_utf8_lossy(source);
    let path = format!("input.{}", options["loader"].as_str().unwrap_or("jsx"));
    let out = run_with_scan(
        &mut state,
        &source,
        &path,
        loader,
        None,
        false,
        Compilation::from(if action == "transform" {
            Pass::Print
        } else {
            Pass::Scan
        }),
    )?;
    if action == "scanImports" {
        let scan: serde_json::Value = serde_json::from_str(&out.code).map_err(|e| e.to_string())?;
        return Ok(scan["imports"].to_string());
    }
    Ok(out.code)
}

fn configure_public(
    state: &mut State,
    options: &serde_json::Value,
    tsconfig: &[u8],
) -> Result<(), String> {
    let mut ast_alloc = bun_ast::ASTMemoryAllocator::borrowing(&state._arena);
    let _ast_scope = ast_alloc.enter();
    if !options["tsconfig"].is_null() {
        let source = bun_ast::Source::init_path_string(b"tsconfig.json", tsconfig);
        state.tsconfig = bun_resolver::tsconfig_json::TSConfigJSON::parse(
            &mut state.log,
            &source,
            &mut state.transpiler.resolver.caches.json,
        )
        .map_err(|e| format!("Invalid tsconfig: {e:?}"))?;
        if state.log.errors > 0 {
            return Err(format_log(&state.log, "tsconfig.json"));
        }
    }
    let opts = &mut state.transpiler.options;
    opts.repl_mode = options["replMode"].as_bool().unwrap_or(false);
    opts.dead_code_elimination =
        options["deadCodeElimination"].as_bool().unwrap_or(true) && !opts.repl_mode;
    opts.tree_shaking = options["treeShaking"].as_bool().unwrap_or(false);
    opts.trim_unused_imports = Some(
        options["trimUnusedImports"]
            .as_bool()
            .unwrap_or(opts.tree_shaking),
    );
    opts.minify_whitespace = options["minifyWhitespace"].as_bool().unwrap_or(false);
    opts.minify_syntax = options["minifySyntax"].as_bool().unwrap_or(false);
    opts.minify_identifiers = options["minifyIdentifiers"].as_bool().unwrap_or(false);
    opts.allow_runtime = options["allowBunRuntime"].as_bool().unwrap_or(false);
    opts.auto_import_jsx = options["autoImportJSX"].as_bool().unwrap_or(false);
    Ok(())
}

/// Transpile one module to ESM JavaScript. `path` is used for error messages
/// and project decorator settings; the supplied source is not read from disk.
pub fn transpile(source: &str, path: &str, loader: Loader) -> Result<String, String> {
    with_state(|state| run(state, source, path, loader, None, false)).map(|out| out.code)
}

/// A semantic UTF-8 byte span in the associated source or emitted code.
#[derive(Debug)]
pub struct ModuleImport {
    pub start: usize,
    pub end: usize,
    /// Static imports carry their decoded specifier; dynamic imports span
    /// just the keyword, leaving both arguments and their evaluation intact.
    pub specifier: Option<String>,
}

/// Scan unchanged JavaScript without binding symbols, transforming or printing.
pub fn module_imports(source: &str, path: &str) -> Result<Vec<ModuleImport>, String> {
    // Both spellings are required by the grammar for an import or re-export.
    // Absence proves there are no spans; presence is resolved by Bun's parser.
    if !source.contains("import") && !source.contains("from") {
        return Ok(Vec::new());
    }
    with_state(|state| scan_imports(state, source, path))
}

fn scan_imports(state: &State, source: &str, path: &str) -> Result<Vec<ModuleImport>, String> {
    // Match the runtime's same-length replacement so spans still address the input.
    let source = match source.strip_prefix("#!") {
        Some(rest) => Cow::Owned(format!("//{rest}")),
        None => Cow::Borrowed(source),
    };
    let arena = Arena::new();
    let mut ast_alloc = bun_ast::ASTMemoryAllocator::borrowing(&arena);
    let _ast_scope = ast_alloc.enter();
    let src = bun_ast::Source::init_path_string(path.as_bytes(), source.as_bytes());
    let mut log = bun_ast::Log::init();
    let mut scanned = bun_js_parser::ScanPassResult::init();
    let (result, dynamic) = bun_js_parser::with_bunwasm_dynamic_imports(|| {
        let mut options =
            bun_js_parser::ParserOptions::init(state.transpiler.options.jsx.clone(), BunLoader::Js);
        options.features.commonjs_at_runtime = true;
        let mut parser = bun_js_parser::Parser::init(
            options,
            &mut log,
            &src,
            &state.transpiler.options.define,
            &arena,
        )
        .map_err(|e| format!("failed to scan {path}: {e:?}"))?;
        parser
            .scan_imports(&mut scanned)
            .map_err(|e| format!("failed to scan {path}: {e:?}"))
    });
    result?;
    if log.errors > 0 {
        return Err(format_log(&log, path));
    }
    let mut imports = static_imports(&scanned.import_records);
    imports.extend(dynamic.into_iter().map(|start| ModuleImport {
        start,
        end: start + 6,
        specifier: None,
    }));
    imports.sort_by_key(|import| import.start);
    imports.dedup_by_key(|import| import.start);
    Ok(imports)
}

fn static_imports(records: &[bun_ast::ImportRecord]) -> Vec<ModuleImport> {
    records
        .iter()
        .filter(|r| r.kind == bun_ast::ImportKind::Stmt)
        .map(|record| {
            let start = record.range.loc.start as usize;
            ModuleImport {
                start,
                end: start + record.range.len as usize,
                specifier: Some(String::from_utf8_lossy(record.path.text).into_owned()),
            }
        })
        .collect()
}

#[derive(Clone, Copy, Debug)]
pub enum ModuleKind {
    Script,
    CommonJs,
    Esm,
}

/// Output plus its source map.
pub struct Transpiled {
    /// Whether the source was returned unchanged instead of printed.
    pub preserved: bool,
    pub module_kind: ModuleKind,
    pub code: String,
    /// Source map v3 `mappings` (base64 VLQ, one source: the input file).
    pub mappings: String,
    pub imports: Vec<ModuleImport>,
}

/// Like [`transpile`], also returning the source map the printer recorded,
/// so stack traces can point at the original TypeScript lines.
pub fn transpile_with_source_map(
    source: &str,
    path: &str,
    loader: Loader,
    preserve_source: bool,
) -> Result<Transpiled, String> {
    let mut collector = ChunkCollector::default();
    let records = MODULE_RECORDS.with(|on| on.get());
    let (out, imports) = bun_js_printer::with_bunwasm_imports(|| {
        with_state(|state| {
            let mut prepare = |state: &mut State| {
                run(
                    state,
                    source,
                    path,
                    loader,
                    Some(&mut collector),
                    preserve_source,
                )
            };
            if records {
                return with_record_parse(state, prepare);
            }
            prepare(state)
        })
    });
    let mut out = out?;
    if !out.preserved {
        out.imports = imports
            .into_iter()
            .map(|import| ModuleImport {
                start: import.start,
                end: import.end,
                specifier: import.specifier,
            })
            .collect();
    }
    out.mappings = collector
        .0
        .map(|chunk| String::from_utf8_lossy(chunk.buffer.list.as_slice()).into_owned())
        .unwrap_or_default();
    Ok(out)
}

/// The runtime owns request identity; the compiler owns this callback boundary.
pub type InternTextRequest<'a> = dyn FnMut(&str) -> String + 'a;

struct Preparation<'a> {
    intern: &'a mut InternTextRequest<'a>,
    redirect_dynamic: bool,
}

fn lower_text_requests(
    ast: &mut bun_ast::Ast<'_>,
    arena: &'static Arena,
    intern: &mut InternTextRequest<'_>,
) -> bool {
    let mut changed = false;
    for record in ast.import_records.as_mut_slice() {
        if record.kind != bun_ast::ImportKind::Stmt || record.loader != Some(BunLoader::Text) {
            continue;
        }
        let token = intern(&String::from_utf8_lossy(record.path.text));
        record.path.text = arena.alloc_slice_copy(token.as_bytes());
        record.loader = None;
        changed = true;
    }
    changed
}

/// Prepare file code only, before any engine sees or caches module requests.
pub fn prepare_module(
    source: &str,
    path: &str,
    loader: Loader,
    preserve_source: bool,
    redirect_dynamic: bool,
    intern: &mut InternTextRequest<'_>,
) -> Result<Transpiled, Failure> {
    let mut collector = ChunkCollector::default();
    let (out, imports) = bun_js_printer::with_bunwasm_imports(|| {
        with_state(|state| {
            Ok(prepare_file(
                state,
                source,
                path,
                loader,
                preserve_source,
                &mut collector,
                Preparation {
                    intern,
                    redirect_dynamic,
                },
            ))
        })
    });
    let mut out = out.map_err(Failure::Other)??;
    if !out.preserved {
        out.imports = imports
            .into_iter()
            .map(|import| ModuleImport {
                start: import.start,
                end: import.end,
                specifier: import.specifier,
            })
            .collect();
    }
    out.mappings = collector.mappings();
    Ok(out)
}

fn prepare_file(
    state: &mut State,
    source: &str,
    path: &str,
    loader: Loader,
    preserve_source: bool,
    collector: &mut ChunkCollector,
    preparation: Preparation<'_>,
) -> Result<Transpiled, Failure> {
    let redirect = preparation.redirect_dynamic;
    let run = |state: &mut State| {
        run_with_scan(
            state,
            source,
            path,
            loader,
            Some(collector),
            preserve_source,
            Compilation {
                pass: Pass::Print,
                preparation: Some(preparation),
            },
        )
    };
    let compile = || {
        // A semantic scan of unchanged JS must not reject run-time constant
        // writes or fold expressions before the engine evaluates the module.
        if preserve_source || MODULE_RECORDS.with(|on| on.get()) {
            return with_record_parse(state, run);
        }
        run(state)
    };
    if redirect {
        return with_dynamic_import_referrer(path, compile);
    }
    compile()
}

/// Print host `require(esm)` dynamic imports directly in the bundler's pass.
pub fn with_dynamic_import_referrer<T>(from: &str, f: impl FnOnce() -> T) -> T {
    bun_js_printer::with_bunwasm_import_referrer(from, f)
}

/// Lower static external imports only for the host's synchronous ES-module adapter.
pub fn with_require_esm_namespace<T>(metadata: &str, f: impl FnOnce() -> T) -> T {
    bun_js_printer::with_bunwasm_require_namespace(metadata, f)
}

/// Version of the shapes [`with_await_hooks`] prints.
pub const HOOKS_VERSION: u32 = bun_js_printer::BUNWASM_HOOKS_VERSION;

/// Runs `f` with Bun's printer emitting the bun-wasm async-context hooks
/// (`await`, `catch`/`finally`, async generator `yield` and `for await`; see
/// `bun_js_printer::BUNWASM_AWAIT_HOOKS`) when `on`. For the browser engine,
/// which carries AsyncLocalStorage across suspensions with them.
pub fn with_await_hooks<T>(on: bool, f: impl FnOnce() -> T) -> T {
    use std::sync::atomic::Ordering;
    let hooks = &bun_js_printer::BUNWASM_AWAIT_HOOKS;
    let previous = hooks.swap(on, Ordering::Relaxed);
    let out = f();
    hooks.store(previous, Ordering::Relaxed);
    out
}

/// Renders a v3 source map JSON for a [`Transpiled`] result.
pub fn source_map_json(path: &str, source: &str, mappings: &str) -> String {
    let quote = |s: &str| {
        let mut out = String::from('"');
        for c in s.chars() {
            match c {
                '"' => out.push_str("\\\""),
                '\\' => out.push_str("\\\\"),
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '\t' => out.push_str("\\t"),
                c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
                c => out.push(c),
            }
        }
        out.push('"');
        out
    };
    format!(
        r#"{{"version":3,"sources":[{}],"sourcesContent":[{}],"names":[],"mappings":{}}}"#,
        quote(path),
        quote(source),
        quote(mappings)
    )
}

/// The printed chunk, the record header's UTF-16 length, and for records the mappings after
/// `record_fixup`.
#[derive(Default)]
struct ChunkCollector(Option<bun_sourcemap::Chunk>, usize, Option<String>);

impl ChunkCollector {
    fn mappings(&self) -> String {
        if let Some(fixed) = &self.2 {
            return fixed.clone();
        }
        self.0
            .as_ref()
            .map(|chunk| String::from_utf8_lossy(chunk.buffer.list.as_slice()).into_owned())
            .unwrap_or_default()
    }
}

impl bun_js_printer::OnSourceMapChunk for ChunkCollector {
    fn on_source_map_chunk(
        &mut self,
        chunk: bun_sourcemap::Chunk,
        _source: &bun_ast::Source,
    ) -> bun_js_printer::Result<()> {
        self.0 = Some(chunk);
        Ok(())
    }
}

fn with_state<T>(f: impl FnOnce(&mut State) -> Result<T, String>) -> Result<T, String> {
    STATE.with_borrow_mut(|slot| {
        if slot.is_none() {
            *slot = Some(init_state()?);
        }
        f(slot.as_mut().expect("initialized above"))
    })
}

fn run(
    state: &mut State,
    source: &str,
    path: &str,
    loader: Loader,
    source_map: Option<&mut ChunkCollector>,
    preserve_source: bool,
) -> Result<Transpiled, String> {
    run_with_scan(
        state,
        source,
        path,
        loader,
        source_map,
        preserve_source,
        Pass::Print.into(),
    )
    .map_err(String::from)
}

/// Why a module could not be transpiled or registered.
#[derive(Debug)]
pub enum Failure {
    /// The source is not a valid module: a parse error or, for a record, a module early
    /// error. A host reports it as a `SyntaxError`, as loading the module natively would.
    /// The text is formatted like Bun's build errors (`file:line:col: message` lines).
    Syntax(String),
    /// Anything else, such as a printer failure.
    Other(String),
}

impl From<Failure> for String {
    fn from(failure: Failure) -> String {
        match failure {
            Failure::Syntax(text) | Failure::Other(text) => text,
        }
    }
}

/// `file:line:col: message` for the byte `offset` of `source`, as [`format_log`] prints
/// parser errors; the column counts characters from 0.
fn early_error(path: &str, source: &str, offset: i32, message: &str) -> String {
    let offset = usize::try_from(offset).unwrap_or(0).min(source.len());
    let before = source.get(..offset).unwrap_or(source);
    let line = before.matches('\n').count() + 1;
    let column = before.rsplit('\n').next().unwrap_or("").chars().count();
    format!("{path}:{line}:{column}: {message}\n")
}

/// Which output [`run_with_scan`] produces from the parsed module.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Pass {
    Print,
    /// Imports and exports as JSON (`Bun.Transpiler#scan`).
    Scan,
    /// A registration record (see [`register()`]).
    Register,
    /// A registration record as an ES module (see [`register_module()`]).
    RegisterModule,
}

struct Compilation<'a> {
    pass: Pass,
    preparation: Option<Preparation<'a>>,
}

impl From<Pass> for Compilation<'_> {
    fn from(pass: Pass) -> Self {
        Self {
            pass,
            preparation: None,
        }
    }
}

/// The ES module `source` as a registration record: a script expression for
/// engines without native ES modules, linked and evaluated by the runtime's
/// `esm_loader.ts`. See `register.rs` for the format.
pub fn register(source: &str, path: &str, loader: Loader) -> Result<Transpiled, Failure> {
    register_with(source, path, loader, Pass::Register)
}

/// [`register`] as an ES module that default-exports the record: for the browser engine,
/// which evaluates records as modules so their functions keep a script URL in stack traces.
pub fn register_module(source: &str, path: &str, loader: Loader) -> Result<Transpiled, Failure> {
    register_with(source, path, loader, Pass::RegisterModule)
}

fn register_with(
    source: &str,
    path: &str,
    loader: Loader,
    pass: Pass,
) -> Result<Transpiled, Failure> {
    let mut collector = ChunkCollector::default();
    let mut out = with_state(|state| {
        Ok(with_record_parse(state, |state| {
            run_with_scan(
                state,
                source,
                path,
                loader,
                Some(&mut collector),
                false,
                pass.into(),
            )
        }))
    })
    .map_err(Failure::Other)??;
    out.mappings = shift_record_mappings(&collector.mappings(), collector.1);
    Ok(out)
}

/// Parses a module the way its registration record needs it (see [`use_module_records`]):
/// module-level `this` and literal `typeof`/equality kept as written
/// (`bun_js_parser::with_bunwasm_register_parse`), and no dead-code elimination, syntax
/// minification or inlining, so the record keeps every statement and expression, including
/// side-effect-free reads such as `typeof x;` whose TDZ check is observable, and functions
/// keep their structure in `Function.prototype.toString`. The options are restored on every
/// return; the parser mode is restored by its guard.
fn with_record_parse<T>(state: &mut State, f: impl FnOnce(&mut State) -> T) -> T {
    let options = &mut state.transpiler.options;
    let kept = (
        options.dead_code_elimination,
        options.minify_syntax,
        options.inlining,
    );
    (
        options.dead_code_elimination,
        options.minify_syntax,
        options.inlining,
    ) = (false, false, false);
    let out = bun_js_parser::with_bunwasm_register_parse(|| f(state));
    let options = &mut state.transpiler.options;
    (
        options.dead_code_elimination,
        options.minify_syntax,
        options.inlining,
    ) = kept;
    out
}

thread_local! {
    static MODULE_RECORDS: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// From now on, [`transpile_with_source_map`] prepares modules for registration records: the
/// host runs every ES module of this process through the record loader, and a record must not
/// start from code an earlier pass already folded (`this`, literal `typeof`/equality). Set once,
/// before the process loads any module, so its source caches only hold this preparation.
pub fn use_module_records() {
    MODULE_RECORDS.with(|on| on.set(true));
}

/// Applies [`record_fixup`] to a printed record body and keeps its mappings in `collector`.
fn fix_record_body(
    code: &mut String,
    module: &register::Module,
    collector: Option<&mut ChunkCollector>,
) {
    let Some(collector) = collector else { return };
    let names = record_fixup::Names {
        api: &module.names.api,
        arguments: &module.names.arguments,
        views: module.binding_views().collect(),
    };
    let Some(fixed) = record_fixup::fix(code, &collector.mappings(), &names) else {
        return;
    };
    *code = fixed.code;
    collector.2 = Some(fixed.mappings);
}

fn shift_record_mappings(mappings: &str, columns: usize) -> String {
    if mappings.is_empty() || mappings.starts_with(';') {
        return mappings.to_owned();
    }
    let first = bun_sourcemap::vlq::decode(mappings.as_bytes(), 0);
    let column = first
        .value
        .checked_add(i32::try_from(columns).expect("record header size"))
        .expect("record column");
    let encoded = bun_sourcemap::VLQ::encode(column);
    format!(
        "{}{}",
        std::str::from_utf8(encoded.slice()).unwrap(),
        &mappings[first.start..]
    )
}

fn runtime_decorator_config(
    state: &mut State,
    path: &str,
    loader: Loader,
) -> Option<&'static bun_resolver::tsconfig_json::TSConfigJSON> {
    if state.public_api || !matches!(loader, Loader::Ts | Loader::Tsx) {
        return None;
    }
    let path = std::path::absolute(path).ok()?;
    path.parent()?.ancestors().find_map(|directory| {
        state
            .transpiler
            .resolver
            .read_dir_info_ignore_error(directory.as_os_str().as_encoded_bytes())
            .and_then(|directory| directory.tsconfig_json())
    })
}

fn run_with_scan(
    state: &mut State,
    source: &str,
    path: &str,
    loader: Loader,
    mut source_map: Option<&mut ChunkCollector>,
    preserve_source: bool,
    compilation: Compilation<'_>,
) -> Result<Transpiled, Failure> {
    let Compilation {
        pass,
        mut preparation,
    } = compilation;
    let arena = Arena::new();
    let mut ast_alloc = bun_ast::ASTMemoryAllocator::borrowing(&arena);
    let _ast_scope = ast_alloc.enter();
    // SAFETY: `arena` outlives every use below; the long-lived arena is put
    // back before this function returns.
    let arena_ref: &'static Arena = unsafe { &*(&arena as *const Arena) };
    let mut log = bun_ast::Log::init();
    let prev_arena = state.transpiler.arena;
    state.transpiler.set_arena(arena_ref);
    state.transpiler.set_log(&raw mut log);
    let restore = |t: &mut Transpiler<'static>, log: &mut bun_ast::Log| {
        t.set_arena(prev_arena);
        t.set_log(log);
    };

    let path_static: &'static [u8] = arena_ref.alloc_slice_copy(path.as_bytes());
    let code: &'static [u8] = arena_ref.alloc_slice_copy(source.as_bytes());
    let src: &'static bun_ast::Source =
        arena_ref.alloc(bun_ast::Source::init_path_string(path_static, code));
    let decorator_config = runtime_decorator_config(state, path, loader);
    let decorator_config = state.tsconfig.as_deref().or(decorator_config);
    let parse_options = ParseOptions {
        arena: arena_ref,
        macro_remappings: Default::default(),
        dirname_fd: bun_sys::Fd::INVALID,
        file_descriptor: None,
        loader: loader.to_bun(),
        jsx: state.tsconfig.as_deref().map_or_else(
            || state.transpiler.options.jsx.clone(),
            |ts| ts.merge_jsx(state.transpiler.options.jsx.clone()),
        ),
        path: src.path,
        virtual_source: Some(src),
        replace_exports: Default::default(),
        macro_js_ctx: bun_bundler::transpiler::default_macro_js_value(),
        experimental_decorators: decorator_config.is_some_and(|ts| ts.experimental_decorators),
        emit_decorator_metadata: decorator_config.is_some_and(|ts| ts.emit_decorator_metadata),
        use_define_for_class_fields: state
            .tsconfig
            .as_deref()
            .and_then(|ts| ts.use_define_for_class_fields)
            .unwrap_or(true),
        file_fd_ptr: None,
        inject_jest_globals: false,
        set_breakpoint_on_first_line: false,
        remove_cjs_module_wrapper: false,
        dont_bundle_twice: false,
        allow_commonjs: !state.public_api,
        module_type: Default::default(),
        runtime_transpiler_cache: None,
        keep_json_and_toml_as_one_statement: false,
        allow_bytecode_cache: false,
    };
    let parse = || state.transpiler.parse(parse_options, None);
    let (parsed, dynamic) = if preserve_source {
        bun_js_parser::with_bunwasm_dynamic_imports(parse)
    } else {
        (parse(), Vec::new())
    };
    if log.errors > 0 || parsed.is_none() {
        let msg = format_log(&log, path);
        restore(&mut state.transpiler, &mut state.log);
        return Err(Failure::Syntax(if msg.is_empty() {
            format!("failed to parse {path}")
        } else {
            msg
        }));
    }
    let mut parsed = parsed.expect("checked above");
    let module_kind = module_kind(&parsed.ast, loader);
    if pass == Pass::Scan {
        let code = scan_json(
            &mut parsed.ast,
            state
                .transpiler
                .options
                .trim_unused_imports
                .unwrap_or(false),
        );
        restore(&mut state.transpiler, &mut state.log);
        return Ok(Transpiled {
            code,
            mappings: String::new(),
            imports: Vec::new(),
            module_kind,
            preserved: pass != Pass::Scan,
        });
    }
    let lowered = preparation.as_mut().is_some_and(|prepare| {
        lower_text_requests(&mut parsed.ast, arena_ref, prepare.intern)
            | (prepare.redirect_dynamic && !dynamic.is_empty())
    });
    if preserve_source && !lowered {
        let mut imports = static_imports(&parsed.ast.import_records);
        imports.extend(dynamic.into_iter().map(|start| ModuleImport {
            start,
            end: start + 6,
            specifier: None,
        }));
        imports.sort_by_key(|import| import.start);
        imports.dedup_by_key(|import| import.start);
        restore(&mut state.transpiler, &mut state.log);
        return Ok(Transpiled {
            code: source.to_owned(),
            mappings: String::new(),
            imports,
            module_kind,
            preserved: pass != Pass::Scan,
        });
    }
    let registering = matches!(pass, Pass::Register | Pass::RegisterModule);
    if let Some(loc) = registering
        .then(bun_js_parser::bunwasm_module_new_target)
        .flatten()
    {
        restore(&mut state.transpiler, &mut state.log);
        return Err(Failure::Syntax(early_error(
            path,
            source,
            loc.start,
            "new.target expression is not allowed here",
        )));
    }
    let registered = registering.then(|| register::prepare(&mut parsed.ast, arena_ref, source));
    let mut printer = bun_js_printer::BufferPrinter::init(bun_js_printer::BufferWriter::init());
    let format = if state.public_api {
        bun_bundler::transpiler::PrintFormat::EsmAscii
    } else {
        bun_bundler::transpiler::PrintFormat::Esm
    };
    let print = || match source_map.as_deref_mut() {
        Some(collector) => state.transpiler.print_with_source_map(
            &arena,
            parsed,
            &mut printer,
            format,
            bun_js_printer::SourceMapHandler::for_(collector),
            None,
        ),
        None => state.transpiler.print(&arena, parsed, &mut printer, format),
    };
    let printed = match &registered {
        Some(module) => bun_js_printer::with_bunwasm_register(module.printer_names(), print),
        None => print(),
    };
    restore(&mut state.transpiler, &mut state.log);
    printed.map_err(|e| Failure::Other(format!("failed to print {path}: {e:?}")))?;
    let mut code = String::from_utf8(printer.ctx.written().to_vec())
        .map_err(|e| Failure::Other(e.to_string()))?;
    if let Some(module) = &registered {
        fix_record_body(&mut code, module, source_map.as_deref_mut());
        let record = register::assemble(module, pass == Pass::RegisterModule);
        if let Some(collector) = source_map {
            collector.1 = record.header.encode_utf16().count();
        }
        code = format!("{}{code}{}", record.header, record.footer);
    }
    Ok(Transpiled {
        code,
        mappings: String::new(),
        imports: Vec::new(),
        module_kind,
        preserved: false,
    })
}

fn scan_json(ast: &mut bun_ast::Ast<'_>, trim_unused: bool) -> String {
    use bun_ast::import_record::Flags;
    let imports: Vec<_> = ast.import_records.as_slice().iter()
        .filter(|record| !record.flags.contains(Flags::IS_INTERNAL) && !(trim_unused && record.flags.contains(Flags::IS_UNUSED)))
        .map(|record| serde_json::json!({ "kind": String::from_utf8_lossy(record.kind.label()), "path": String::from_utf8_lossy(record.path.text) }))
        .collect();
    let mut exports = Vec::new();
    let entries = ast.named_exports.iterator();
    for entry in entries {
        exports.push(String::from_utf8_lossy(entry.key_ptr).into_owned());
    }
    exports.sort();
    serde_json::json!({ "exports": exports, "imports": imports }).to_string()
}

fn module_kind(ast: &bun_ast::Ast<'_>, loader: Loader) -> ModuleKind {
    if ast.has_import_meta
        || matches!(
            loader,
            Loader::Json
                | Loader::Toml
                | Loader::Yaml
                | Loader::Json5
                | Loader::Jsonc
                | Loader::Text
        )
    {
        return ModuleKind::Esm;
    }
    if matches!(
        ast.exports_kind,
        bun_ast::ExportsKind::Cjs | bun_ast::ExportsKind::EsmWithDynamicFallbackFromCjs
    ) {
        return ModuleKind::CommonJs;
    }
    let imports = ast.import_records.as_slice().iter().any(|record| {
        record.kind == bun_ast::ImportKind::Stmt
            && !record.flags.intersects(
                bun_ast::import_record::Flags::IS_INTERNAL
                    | bun_ast::import_record::Flags::IS_UNUSED,
            )
    });
    if ast.export_keyword.len > 0 || ast.top_level_await_keyword.len > 0 || imports {
        return ModuleKind::Esm;
    }
    ModuleKind::Script
}

fn format_log(log: &bun_ast::Log, path: &str) -> String {
    let mut out = String::new();
    for msg in log.msgs.iter() {
        let text = String::from_utf8_lossy(&msg.data.text);
        match &msg.data.location {
            Some(loc) => out.push_str(&format!(
                "{}:{}:{}: {}\n",
                String::from_utf8_lossy(&loc.file),
                loc.line,
                loc.column,
                text
            )),
            None => out.push_str(&format!("{path}: {text}\n")),
        }
    }
    out
}

/// Bun's parser tests share process-wide state, including across test modules.
#[cfg(test)]
static PARSER_TEST_SERIAL: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(test)]
mod import_tests;

#[cfg(test)]
mod dist_tag_tests {
    use super::is_dependency_dist_tag;

    #[test]
    fn dist_tag_classification_matches_upstream_dependency_infer() {
        for tag in [
            "latest",
            "next",
            "canary-1",
            "2x",
            "1beta",
            "v2x",
            "v",
            "vnext",
            "x-next",
            "npm:pkg@2x",
            "npm:@scope/pkg@latest",
        ] {
            assert!(is_dependency_dist_tag(tag), "expected dist-tag for {tag:?}");
        }
        for non_tag in [
            "1.0.0",
            "1.2",
            "1",
            "1.x",
            "1.2.x",
            "v1.0.0",
            "^1.0.0",
            "~1.0.0",
            ">=1.0.0",
            "*",
            "x",
            "X",
            "x.1",
            "1.0.0 || 2.0.0",
            "latest || 1.0.0",
            "file:./pkg",
            "https://example.com/pkg.tgz",
            "foo.tgz",
            "2x.tar.gz",
            "user/repo",
            "v2x/repo",
            "git+https://example.com/a.git",
            "workspace:*",
            "catalog:",
            "npm:pkg@1.0.0",
            "npm:pkg",
        ] {
            assert!(
                !is_dependency_dist_tag(non_tag),
                "expected non-dist-tag for {non_tag:?}"
            );
        }
    }
}
