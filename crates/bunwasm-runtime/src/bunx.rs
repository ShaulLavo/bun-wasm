//! `bun x` / `bunx` binary resolution and delegation of package installation to
//! `bun-pm.wasm` via `runtime_proc`.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::{Transpiler, host};

type Result<T> = std::result::Result<T, String>;

const EAGAIN_NEG: i32 = -6;
const DEFAULT_REGISTRY: &str = "https://registry.npmjs.org";
const BUNX_READY_MARKER: &str = ".bunx-ready";

fn is_bunx_ready(destination: &Path, name: &str) -> bool {
    let marked =
        destination.join(BUNX_READY_MARKER).exists() || destination.join("bun.lock").exists();
    marked
        && destination
            .join("node_modules")
            .join(name)
            .join("package.json")
            .is_file()
}

fn resolve_install_executable() -> (String, String) {
    let raw = std::env::var("BUNWASM_EXEC_PATH")
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "/bin/bun".to_owned());
    let path = Path::new(&raw);
    let base = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("");
    if !matches!(base, "bunx" | "node" | "nodejs") {
        return (raw.clone(), raw);
    }
    let sibling = path
        .parent()
        .map(|dir| dir.join("bun"))
        .unwrap_or_else(|| PathBuf::from("/bin/bun"));
    if sibling.is_file() {
        let sibling_str = sibling.to_string_lossy().into_owned();
        return (sibling_str.clone(), sibling_str);
    }
    (raw, "bun".to_owned())
}

fn find_ancestor_file(cwd: &Path, filename: &str) -> Option<PathBuf> {
    cwd.ancestors()
        .map(|dir| dir.join(filename))
        .find(|candidate| candidate.is_file())
}

/// Spawns `<current-bun> install` in `cwd` (routed by the host to `bun-pm.wasm`)
/// and waits for completion.
pub fn run_bun_install(cwd: &Path, silent: bool, config_path: Option<&Path>) -> i32 {
    run_bun_install_with_cache(cwd, silent, config_path, None, None, false, false)
}

fn run_bun_install_with_cache(
    cwd: &Path,
    silent: bool,
    config_path: Option<&Path>,
    project_npmrc: Option<&Path>,
    cache_dir: Option<&Path>,
    bunx_staging: bool,
    no_cache: bool,
) -> i32 {
    let (executable, argv0) = resolve_install_executable();
    let mut argv = vec![argv0, "install".to_owned()];
    if silent {
        argv.push("--silent".to_owned());
    }
    if no_cache {
        argv.push("--no-cache".to_owned());
    }
    if let Some(config) = config_path {
        argv.push(format!("--config={}", config.to_string_lossy()));
    }
    let cwd_str = cwd.to_string_lossy().into_owned();
    let mut env: BTreeMap<String, String> = std::env::vars().collect();
    env.remove("BUN_OPTIONS");
    match project_npmrc {
        Some(path) => {
            env.insert(
                "BUN_WASM_PROJECT_NPMRC".to_owned(),
                path.to_string_lossy().into_owned(),
            );
        }
        None => {
            env.remove("BUN_WASM_PROJECT_NPMRC");
        }
    }
    if let Ok(caller_cwd) = std::env::current_dir() {
        let home = env.get("HOME").filter(|val| !val.is_empty()).cloned();
        let home_ref = home.as_deref();
        for key in [
            "NPM_CONFIG_USERCONFIG",
            "npm_config_userconfig",
            "NPM_CONFIG_GLOBALCONFIG",
            "npm_config_globalconfig",
            "BUN_INSTALL_CACHE_DIR",
            "BUN_INSTALL",
            "XDG_CACHE_HOME",
        ] {
            if let Some(val) = env.get(key)
                && !val.is_empty()
            {
                let resolved = resolve_config_path(&caller_cwd, val, home_ref)
                    .to_string_lossy()
                    .into_owned();
                env.insert(key.to_owned(), resolved);
            }
        }
        if let Some(val) = env.get("TMPDIR")
            && !val.is_empty()
            && !Path::new(val).is_absolute()
        {
            let resolved = caller_cwd.join(val).to_string_lossy().into_owned();
            env.insert("TMPDIR".to_owned(), resolved);
        }
    }
    env.insert("PWD".to_owned(), cwd_str.clone());
    if bunx_staging {
        env.insert("BUN_WASM_BUNX_INSTALL".to_owned(), "1".to_owned());
    } else {
        env.remove("BUN_WASM_BUNX_INSTALL");
    }
    if let Some(cache) = cache_dir
        && !env
            .get("BUN_INSTALL_CACHE_DIR")
            .is_some_and(|v| !v.is_empty())
    {
        env.insert(
            "BUN_INSTALL_CACHE_DIR".to_owned(),
            cache.to_string_lossy().into_owned(),
        );
    }
    let fds = [
        json!({ "child": 0, "parent": 0 }),
        json!({ "child": 1, "parent": 1 }),
        json!({ "child": 2, "parent": 2 }),
    ];
    let request = json!({
        "executable": executable,
        "argv": argv,
        "cwd": cwd_str,
        "env": env,
        "job": -1,
        "fds": fds,
    });
    let pid = host::proc_spawn(request.to_string().as_bytes());
    if pid < 0 {
        eprintln!("error: failed to spawn bun install (errno {})", -pid);
        return 1;
    }
    loop {
        match host::proc_wait(pid) {
            Ok((0, code)) => return code,
            Ok((_, sig)) => return 128 + sig,
            Err(EAGAIN_NEG) => {
                let _ = host::proc_poll(&[], 25);
            }
            Err(_) => return 1,
        }
    }
}

pub fn prepare_x(args: Vec<String>, parser: &dyn Transpiler) -> Result<(String, Vec<String>)> {
    let parsed = parse_x_args(args)?;
    let input = parsed.package.as_deref().unwrap_or(&parsed.binary);
    let (name, range, explicit_version) = split_spec(input)?;
    let cwd = std::env::current_dir().map_err(|e| e.to_string())?;
    let explicit_package = parsed.package.is_some();
    let bin_name = if explicit_package {
        parsed.binary.as_str()
    } else {
        name.rsplit('/').next().unwrap_or(&name)
    };
    if bin_name.is_empty() || bin_name == "." || bin_name == ".." || bin_name.contains(['/', '\\'])
    {
        return Err(format!("Invalid executable name: {bin_name}"));
    }
    if !explicit_version
        && input == name
        && let Some(file) = find_local_bin(&cwd, &name, bin_name, explicit_package, parser)?
    {
        return Ok((file.to_string_lossy().into_owned(), parsed.rest));
    }
    let destination = ensure_bunx_install(
        &cwd,
        &name,
        &range,
        explicit_version,
        bin_name,
        parsed.no_install,
        parser,
    )?;
    let base = destination.join("node_modules").join(&name);
    let resolve_bin = || -> Result<PathBuf> {
        let meta = read_json(&base.join("package.json"), parser)?;
        package_binary(&meta, &base, bin_name, explicit_package)?
            .ok_or_else(|| format!("Could not determine executable for package {name}"))
    };
    let file = match resolve_bin() {
        Ok(file) => file,
        Err(error) => {
            release_active_lease();
            return Err(error);
        }
    };
    Ok((file.to_string_lossy().into_owned(), parsed.rest))
}

struct ParsedXArgs {
    binary: String,
    package: Option<String>,
    no_install: bool,
    rest: Vec<String>,
}

fn parse_x_args(args: Vec<String>) -> Result<ParsedXArgs> {
    let mut iter = args.into_iter();
    let mut package = None;
    let mut no_install = false;
    let binary = loop {
        match iter.next().as_deref() {
            Some("--bun" | "--silent" | "--") => continue,
            Some("--no-install") => no_install = true,
            Some("-p" | "--package") => {
                package = Some(iter.next().ok_or("--package requires a name")?);
            }
            Some(flag) if flag.starts_with('-') => {
                return Err(format!("Unknown bun x option: {flag}"));
            }
            Some(name) => break name.to_owned(),
            None => return Err("bun x requires a package name".into()),
        }
    };
    Ok(ParsedXArgs {
        binary,
        package,
        no_install,
        rest: iter.collect(),
    })
}

fn valid_package_name(name: &str) -> Result<()> {
    let bare = name.strip_prefix('@').unwrap_or(name);
    let segments: Vec<&str> = bare.split('/').collect();
    let expected = if name.starts_with('@') { 2 } else { 1 };
    if segments.len() != expected
        || segments
            .iter()
            .any(|seg| seg.is_empty() || *seg == "." || *seg == "..")
    {
        return Err(format!("Invalid package name: {name}"));
    }
    if !bare
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"/-_.~".contains(&b))
    {
        return Err(format!("Invalid package name: {name}"));
    }
    Ok(())
}

fn split_spec(input: &str) -> Result<(String, String, bool)> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err("Empty package specifier".into());
    }
    let search_from = usize::from(trimmed.starts_with('@'));
    let Some(offset) = trimmed[search_from..].find('@') else {
        valid_package_name(trimmed)?;
        return Ok((trimmed.to_owned(), "latest".to_owned(), false));
    };
    let at = search_from + offset;
    let name = &trimmed[..at];
    valid_package_name(name)?;
    let range = trimmed[at + 1..].trim();
    if range.is_empty() {
        return Ok((name.to_owned(), "latest".to_owned(), false));
    }
    Ok((name.to_owned(), range.to_owned(), true))
}

fn find_local_bin(
    cwd: &Path,
    name: &str,
    bin_name: &str,
    explicit_package: bool,
    parser: &dyn Transpiler,
) -> Result<Option<PathBuf>> {
    for ancestor in cwd.ancestors() {
        let bin = ancestor.join("node_modules/.bin").join(bin_name);
        let base = ancestor.join("node_modules").join(name);
        if !base.join("package.json").is_file() {
            if !explicit_package && bin.is_file() {
                return Ok(Some(bin));
            }
            continue;
        }
        let meta = read_json(&base.join("package.json"), parser)?;
        if let Some(file) = package_binary(&meta, &base, bin_name, explicit_package)? {
            return Ok(Some(file));
        }
    }
    Ok(None)
}

fn expand_home_path(raw: &str, home: Option<&str>) -> PathBuf {
    let Some(home) = home.filter(|h| !h.is_empty()) else {
        return PathBuf::from(raw);
    };
    if raw == "~" {
        return PathBuf::from(home);
    }
    if let Some(rest) = raw.strip_prefix("~/") {
        return PathBuf::from(format!("{home}/{rest}"));
    }
    PathBuf::from(raw)
}

fn normalize_with_base(base_dir: &Path, path: &Path) -> PathBuf {
    let path_bytes = path.as_os_str().as_encoded_bytes();
    if path_bytes.is_empty() {
        return PathBuf::new();
    }
    if !path.is_absolute() && !base_dir.is_absolute() {
        return path.to_path_buf();
    }
    let base_bytes = if base_dir.is_absolute() {
        base_dir.as_os_str().as_encoded_bytes()
    } else {
        b"/"
    };
    let mut buf = bun_paths::path_buffer_pool::get();
    let joined = bun_paths::resolve_path::join_abs_string_buf_checked::<
        bun_paths::resolve_path::platform::Auto,
    >(base_bytes, &mut buf[..], &[path_bytes]);
    match joined {
        Some(normalized) => PathBuf::from(String::from_utf8_lossy(normalized).into_owned()),
        None if path.is_absolute() => path.to_path_buf(),
        None => base_dir.join(path),
    }
}

/// Match upstream `Api::BunInstall::resolve_path(dir, path)` + `join_abs_string_buf_checked`:
/// expand leading `~` / `~/` against `HOME` when non-empty, resolve relative paths against
/// `base_dir` when `base_dir` is absolute, and lexically normalize `.` / `..`.
fn resolve_config_path(base_dir: &Path, raw: &str, home: Option<&str>) -> PathBuf {
    let expanded = expand_home_path(raw, home);
    if expanded.as_os_str().is_empty() {
        return expanded;
    }
    normalize_with_base(base_dir, &expanded)
}

fn decode_graph_string(val: &Value) -> Option<String> {
    let arr = val.as_array()?;
    match arr.first()?.as_u64()? {
        0 => arr.get(1)?.as_str().map(str::to_owned),
        5 => {
            let units: Vec<u16> = arr
                .get(1)?
                .as_array()?
                .iter()
                .map(|v| u16::try_from(v.as_u64()?).ok())
                .collect::<Option<_>>()?;
            Some(String::from_utf16_lossy(&units))
        }
        _ => None,
    }
}

fn graph_object_get<'a>(nodes: &'a [Value], val: &'a Value, target: &str) -> Option<&'a Value> {
    let arr = val.as_array()?;
    if arr.first()?.as_u64()? != 1 {
        return None;
    }
    let idx = usize::try_from(arr.get(1)?.as_u64()?).ok()?;
    let node = nodes.get(idx)?.as_array()?;
    if node.first()?.as_str()? != "object" {
        return None;
    }
    for entry in node.get(1)?.as_array()? {
        let pair = entry.as_array()?;
        let key = decode_graph_string(pair.first()?)?;
        if key == target {
            return pair.get(1);
        }
    }
    None
}

/// Strip UTF-8 BOM or convert UTF-16LE / UTF-16BE BOM text to UTF-8, matching
/// upstream `bun_ast::ToSourceOptions { convert_bom: true }`.
fn decode_utf_bom(bytes: &[u8]) -> Cow<'_, [u8]> {
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return Cow::Borrowed(rest);
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        let units: Vec<u16> = rest
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&pair| u16::from_le_bytes(pair))
            .collect();
        return Cow::Owned(String::from_utf16_lossy(&units).into_bytes());
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        let units: Vec<u16> = rest
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&pair| u16::from_be_bytes(pair))
            .collect();
        return Cow::Owned(String::from_utf16_lossy(&units).into_bytes());
    }
    Cow::Borrowed(bytes)
}

fn collect_graph_strings(val: &Value, out: &mut Vec<String>) {
    if let Some(text) = decode_graph_string(val) {
        out.push(text);
        return;
    }
    let Some(items) = val.as_array() else {
        return;
    };
    for item in items {
        collect_graph_strings(item, out);
    }
}

fn bunfig_decoded_strings(bytes: &[u8], parser: &dyn Transpiler) -> Vec<String> {
    let decoded = decode_utf_bom(bytes);
    let Ok(raw) = parser.parse_data(&decoded, "TOML") else {
        return vec![String::from_utf8_lossy(&decoded).into_owned()];
    };
    let Ok(graph) = serde_json::from_str::<Value>(&raw) else {
        return vec![String::from_utf8_lossy(&decoded).into_owned()];
    };
    let mut out = Vec::new();
    if let Some(nodes) = graph.get("nodes") {
        collect_graph_strings(nodes, &mut out);
    }
    out
}

/// Match upstream `npm.rs:450` (`env.get(strings::trim(&url[1..], b"/"))`) plus braced/unbraced
/// env references for every decoded TOML string in `bunfig.toml`.
fn collect_bunfig_string_env_refs(strings: &[String]) -> BTreeSet<String> {
    let mut names = BTreeSet::new();
    for text in strings {
        if let Some(rest) = text.strip_prefix('$') {
            if !rest.is_empty() {
                names.insert(rest.to_owned());
            }
            let trimmed = rest.trim_matches('/');
            if !trimmed.is_empty() {
                names.insert(trimmed.to_owned());
            }
        }
        names.extend(collect_env_references(text.as_bytes()));
    }
    names
}

fn encode_bunfig_fingerprint<F>(strings: &[String], lookup_env: &F) -> Vec<u8>
where
    F: Fn(&str) -> Option<String>,
{
    let mut out = Vec::new();
    for text in strings {
        out.extend_from_slice(text.as_bytes());
        out.push(0);
    }
    for var in collect_bunfig_string_env_refs(strings) {
        out.extend_from_slice(b"\0benv\0");
        out.extend_from_slice(var.as_bytes());
        match lookup_env(&var) {
            Some(val) => {
                out.extend_from_slice(b"=1:");
                out.extend_from_slice(val.as_bytes());
            }
            None => out.extend_from_slice(b"=0"),
        }
    }
    out
}

/// Extract `[install.cache] dir`, `[install] cache = { dir = ... }`, or `[install] cache = "..."`
/// using Bun's upstream TOML parser via `Transpiler::parse_data`.
fn parse_bunfig_cache_dir(bytes: &[u8], parser: &dyn Transpiler) -> Option<String> {
    let decoded = decode_utf_bom(bytes);
    let raw = parser.parse_data(&decoded, "TOML").ok()?;
    let graph: Value = serde_json::from_str(&raw).ok()?;
    let root = graph.get("root")?;
    let nodes = graph.get("nodes")?.as_array()?;
    let install = graph_object_get(nodes, root, "install")?;
    let cache = graph_object_get(nodes, install, "cache")?;
    let dir = decode_graph_string(cache)
        .or_else(|| graph_object_get(nodes, cache, "dir").and_then(decode_graph_string))?;
    (!dir.is_empty()).then_some(dir)
}

fn find_closing_brace(bytes: &[u8], start: usize) -> Option<usize> {
    let mut idx = start;
    let mut depth: usize = 1;
    while idx < bytes.len() && depth > 0 {
        match bytes[idx] {
            b'{' => depth += 1,
            b'}' => depth -= 1,
            _ => {}
        }
        if depth > 0 {
            idx += 1;
        }
    }
    (depth == 0).then_some(idx)
}

/// Match upstream `PackageManagerDirectories::fetch_cache_directory_path`:
/// `BUN_INSTALL_CACHE_DIR` > user `.bunfig.toml` / `.npmrc` cache > `$BUN_INSTALL/install/cache`
/// > `($XDG_CACHE_HOME || $HOME)/.bun/install/cache` > `<cwd>/node_modules/.bun-cache`.
fn resolve_cache_dir_with<F>(cwd: &Path, configured: Option<&Path>, lookup_env: F) -> PathBuf
where
    F: Fn(&str) -> Option<String>,
{
    let env_var = |name: &str| lookup_env(name).filter(|val| !val.is_empty());
    let home = env_var("HOME");
    let home_ref = home.as_deref();
    if let Some(dir) = env_var("BUN_INSTALL_CACHE_DIR") {
        return resolve_config_path(cwd, &dir, home_ref);
    }
    if let Some(dir) = configured.filter(|val| !val.as_os_str().is_empty()) {
        return normalize_with_base(cwd, dir);
    }
    if let Some(bun_install) = env_var("BUN_INSTALL") {
        return resolve_config_path(cwd, &bun_install, home_ref).join("install/cache");
    }
    if let Some(base) = env_var("XDG_CACHE_HOME").or(home.clone()) {
        return resolve_config_path(cwd, &base, home_ref).join(".bun/install/cache");
    }
    normalize_with_base(cwd, Path::new("node_modules/.bun-cache"))
}

/// Match upstream `PackageManager::user_cache_directory`:
/// prefer user `.bunfig.toml` `[install.cache] dir`, else user `.npmrc` `cache=...`
/// parsed by upstream `bun_ini::load_npmrc_config` via `Transpiler::parse_npmrc_cache_dir`.
fn user_configured_cache_dir(cwd: &Path, parser: &dyn Transpiler) -> Option<PathBuf> {
    let lookup_env = |name: &str| std::env::var(name).ok();
    let home = lookup_env("HOME").filter(|h| !h.is_empty());
    if let Some(config_path) = user_bunfig_path_with(&lookup_env)
        && let Ok(bytes) = fs::read(&config_path)
        && let Some(raw) = parse_bunfig_cache_dir(&bytes, parser)
    {
        let config_dir = config_path.parent().unwrap_or_else(|| Path::new(""));
        return Some(resolve_config_path(config_dir, &raw, home.as_deref()));
    }
    let npmrc_path = user_npmrc_path_with(cwd, &lookup_env, &Path::exists)?;
    parser.parse_npmrc_cache_dir(&npmrc_path)
}

fn cache_dir(cwd: &Path, parser: &dyn Transpiler) -> PathBuf {
    let configured = user_configured_cache_dir(cwd, parser);
    resolve_cache_dir_with(cwd, configured.as_deref(), |name| std::env::var(name).ok())
}

fn registry_key_with<F>(lookup_env: &F) -> String
where
    F: Fn(&str) -> Option<String>,
{
    for key in [
        "BUN_CONFIG_REGISTRY",
        "NPM_CONFIG_REGISTRY",
        "npm_config_registry",
    ] {
        let Some(val) = lookup_env(key) else {
            continue;
        };
        let trimmed = val.trim().trim_end_matches('/');
        if trimmed.is_empty() {
            continue;
        }
        if let Some(var) = trimmed.strip_prefix('$')
            && let Some(expanded) = lookup_env(var.trim_matches('/'))
            && expanded.len() > 1
        {
            return expanded.trim().trim_end_matches('/').to_owned();
        }
        return trimmed.to_owned();
    }
    DEFAULT_REGISTRY.to_owned()
}

fn read_ident(bytes: &[u8], start: usize) -> (&[u8], usize) {
    let mut end = start;
    while end < bytes.len() && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_') {
        end += 1;
    }
    (&bytes[start..end], end)
}

fn is_env_token_delim(byte: u8) -> bool {
    byte.is_ascii_whitespace()
        || matches!(
            byte,
            b'"' | b'\'' | b'/' | b'\\' | b'=' | b'#' | b';' | b',' | b'}' | b']' | b')' | b'$'
        )
}

fn read_extended_var(bytes: &[u8], start: usize) -> &[u8] {
    let mut end = start;
    while end < bytes.len() && !is_env_token_delim(bytes[end]) {
        end += 1;
    }
    &bytes[start..end]
}

fn insert_env_name(names: &mut BTreeSet<String>, raw: &[u8]) {
    if raw.is_empty() {
        return;
    }
    if let Ok(name) = core::str::from_utf8(raw) {
        names.insert(name.to_owned());
    }
}

fn collect_env_references(bytes: &[u8]) -> BTreeSet<String> {
    let mut names = BTreeSet::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'$' {
            i += 1;
            continue;
        }
        if bytes.get(i + 1) == Some(&b'{') {
            if let Some(end) = find_closing_brace(bytes, i + 2) {
                let raw = &bytes[i + 2..end];
                let name = raw.strip_suffix(b"?").unwrap_or(raw);
                insert_env_name(&mut names, name);
            }
            i += 2;
            continue;
        }
        let (ident, _) = read_ident(bytes, i + 1);
        insert_env_name(&mut names, ident);
        let extended = read_extended_var(bytes, i + 1);
        insert_env_name(&mut names, extended);
        i += 1;
    }
    names
}

fn hash_config_bytes<F>(hasher: &mut Sha256, label: &[u8], bytes: &[u8], lookup_env: &F)
where
    F: Fn(&str) -> Option<String>,
{
    hasher.update(label);
    hasher.update(bytes);
    for var in collect_env_references(bytes) {
        hasher.update(b"\0env\0");
        hasher.update(var.as_bytes());
        match lookup_env(&var) {
            Some(val) => {
                hasher.update(b"=1:");
                hasher.update(val.as_bytes());
            }
            None => hasher.update(b"=0"),
        }
    }
}

fn is_registry_config_env(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower.starts_with("npm_config_")
        || lower.starts_with("bun_config_")
        || lower == "bun_install_global_store"
}

fn hash_env_refs<F>(hasher: &mut Sha256, tag: &[u8], vars: &BTreeSet<String>, lookup_env: &F)
where
    F: Fn(&str) -> Option<String>,
{
    for var in vars {
        hasher.update(tag);
        hasher.update(var.as_bytes());
        match lookup_env(var) {
            Some(expanded) => {
                hasher.update(b"=1:");
                hasher.update(expanded.as_bytes());
            }
            None => hasher.update(b"=0"),
        }
    }
}

fn bunx_cache_hash_with<F>(
    name: &str,
    range: &str,
    configs: &[(&[u8], &[u8])],
    config_env: &BTreeMap<String, String>,
    lookup_env: F,
) -> String
where
    F: Fn(&str) -> Option<String>,
{
    let mut hasher = Sha256::new();
    let reg = registry_key_with(&lookup_env);
    hasher.update(reg.as_bytes());
    hasher.update(b"/");
    hasher.update(name.as_bytes());
    hasher.update(b"@");
    hasher.update(range.as_bytes());
    for (key, value) in config_env {
        hasher.update(b"\0cfg\0");
        hasher.update(key.as_bytes());
        hasher.update(b"=");
        hasher.update(value.as_bytes());
        let refs = collect_bunfig_string_env_refs(core::slice::from_ref(value));
        hash_env_refs(&mut hasher, b"\0cfgenv\0", &refs, &lookup_env);
    }
    for (label, bytes) in configs {
        hash_config_bytes(&mut hasher, label, bytes, &lookup_env);
    }
    format!("{:x}", hasher.finalize())
}

fn env_config_path_with<F>(cwd: &Path, keys: &[&str], lookup_env: &F) -> Option<PathBuf>
where
    F: Fn(&str) -> Option<String>,
{
    let home = lookup_env("HOME").filter(|h| !h.is_empty());
    for key in keys {
        if let Some(val) = lookup_env(key)
            && !val.is_empty()
        {
            return Some(resolve_config_path(cwd, &val, home.as_deref()));
        }
    }
    None
}

fn env_config_path(cwd: &Path, keys: &[&str]) -> Option<PathBuf> {
    env_config_path_with(cwd, keys, &|key| std::env::var(key).ok())
}

fn absolute_env_path_with<F>(key: &str, lookup_env: &F) -> Option<PathBuf>
where
    F: Fn(&str) -> Option<String>,
{
    let val = lookup_env(key)?;
    if val.is_empty() {
        return None;
    }
    let path = PathBuf::from(val);
    path.is_absolute().then_some(path)
}

/// Match upstream `bun_bunfig::arguments::get_home_config_path`:
/// ignore empty or relative `$XDG_CONFIG_HOME` / `$HOME`, and select only the
/// first absolute directory's `.bunfig.toml` without falling back to `$HOME`.
fn user_bunfig_path_with<F>(lookup_env: &F) -> Option<PathBuf>
where
    F: Fn(&str) -> Option<String>,
{
    let dir = absolute_env_path_with("XDG_CONFIG_HOME", lookup_env)
        .or_else(|| absolute_env_path_with("HOME", lookup_env))?;
    Some(normalize_with_base(&dir, Path::new(".bunfig.toml")))
}

fn read_distinct_file(path: Option<&Path>, exclude: Option<&Path>) -> Option<Vec<u8>> {
    let path = path?;
    if exclude.is_some_and(|other| other == path) {
        return None;
    }
    fs::read(path).ok()
}

fn user_bunfig_bytes(exclude: Option<&Path>) -> Option<Vec<u8>> {
    let candidate = user_bunfig_path_with(&|key| std::env::var(key).ok())?;
    read_distinct_file(Some(candidate.as_path()), exclude)
}

/// Match upstream `PackageManager::load_npmrc_files`:
/// `$NPM_CONFIG_USERCONFIG` replaces both candidates; otherwise an absolute
/// `$XDG_CONFIG_HOME/.npmrc` counts only when that file exists, else absolute `$HOME/.npmrc`.
fn user_npmrc_path_with<F, E>(cwd: &Path, lookup_env: &F, exists: &E) -> Option<PathBuf>
where
    F: Fn(&str) -> Option<String>,
    E: Fn(&Path) -> bool,
{
    if let Some(userconfig) = env_config_path_with(
        cwd,
        &["NPM_CONFIG_USERCONFIG", "npm_config_userconfig"],
        lookup_env,
    ) {
        return Some(userconfig);
    }
    if let Some(xdg) = absolute_env_path_with("XDG_CONFIG_HOME", lookup_env) {
        let candidate = normalize_with_base(&xdg, Path::new(".npmrc"));
        if exists(&candidate) {
            return Some(candidate);
        }
    }
    let home = absolute_env_path_with("HOME", lookup_env)?;
    Some(normalize_with_base(&home, Path::new(".npmrc")))
}

fn bunx_cache_hash(
    cwd: &Path,
    name: &str,
    range: &str,
    bunfig: Option<&Path>,
    npmrc: Option<&Path>,
    parser: &dyn Transpiler,
) -> String {
    let bunfig_bytes = bunfig.and_then(|path| fs::read(path).ok());
    let npmrc_bytes = npmrc.and_then(|path| fs::read(path).ok());
    let home_bunfig = user_bunfig_bytes(bunfig);
    let user_npmrc_path = user_npmrc_path_with(cwd, &|key| std::env::var(key).ok(), &Path::exists);
    let user_npmrc = read_distinct_file(user_npmrc_path.as_deref(), npmrc);
    let globalconfig_path =
        env_config_path(cwd, &["NPM_CONFIG_GLOBALCONFIG", "npm_config_globalconfig"]);
    let globalconfig_bytes = read_distinct_file(globalconfig_path.as_deref(), npmrc);
    let lookup_env = |var: &str| std::env::var(var).ok();
    let bunfig_decoded = bunfig_bytes.as_deref().map(|bytes| {
        let strings = bunfig_decoded_strings(bytes, parser);
        encode_bunfig_fingerprint(&strings, &lookup_env)
    });
    let home_bunfig_decoded = home_bunfig.as_deref().map(|bytes| {
        let strings = bunfig_decoded_strings(bytes, parser);
        encode_bunfig_fingerprint(&strings, &lookup_env)
    });
    let mut npmrc_paths: Vec<&Path> = Vec::new();
    for path in [
        user_npmrc_path.as_deref(),
        npmrc,
        globalconfig_path.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        if !npmrc_paths.contains(&path) {
            npmrc_paths.push(path);
        }
    }
    let npmrc_resolved = parser.fingerprint_npmrc(&npmrc_paths);
    let mut configs: Vec<(&[u8], &[u8])> = Vec::new();
    if let Some(bytes) = bunfig_bytes.as_deref() {
        configs.push((b"\0bunfig\0", bytes));
    }
    if let Some(bytes) = bunfig_decoded.as_deref() {
        configs.push((b"\0bunfig-decoded\0", bytes));
    }
    if let Some(bytes) = npmrc_bytes.as_deref() {
        configs.push((b"\0npmrc\0", bytes));
    }
    if let Some(bytes) = home_bunfig.as_deref() {
        configs.push((b"\0home-bunfig\0", bytes));
    }
    if let Some(bytes) = home_bunfig_decoded.as_deref() {
        configs.push((b"\0home-bunfig-decoded\0", bytes));
    }
    if let Some(bytes) = user_npmrc.as_deref() {
        configs.push((b"\0user-npmrc\0", bytes));
    }
    if let Some(bytes) = globalconfig_bytes.as_deref() {
        configs.push((b"\0globalconfig\0", bytes));
    }
    if !npmrc_resolved.is_empty() {
        configs.push((b"\0npmrc-resolved\0", &npmrc_resolved));
    }
    let config_env: BTreeMap<String, String> = std::env::vars()
        .filter(|(key, _)| is_registry_config_env(key))
        .collect();
    bunx_cache_hash_with(name, range, &configs, &config_env, |var| {
        std::env::var(var).ok()
    })
}

fn ensure_bunx_install(
    cwd: &Path,
    name: &str,
    range: &str,
    explicit_version: bool,
    bin_name: &str,
    no_install: bool,
    parser: &dyn Transpiler,
) -> Result<PathBuf> {
    let bunfig = find_ancestor_file(cwd, "bunfig.toml");
    let npmrc = find_ancestor_file(cwd, ".npmrc");
    let hash = bunx_cache_hash(
        cwd,
        name,
        range,
        bunfig.as_deref(),
        npmrc.as_deref(),
        parser,
    );
    let cache_root = cache_dir(cwd, parser);
    let cache = cache_root.join("bunx");
    let bucket = cache.join(hash);
    let force_fresh = !no_install && explicit_version && parser.is_dependency_dist_tag(range);
    if !force_fresh && let Some(ready) = find_and_lease_ready_entry(&bucket, name)? {
        return Ok(ready);
    }
    if no_install {
        return Err(format!("Executable not found: {bin_name}"));
    }
    fs::create_dir_all(&cache).map_err(|e| e.to_string())?;
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|e| e.to_string())?;
    let staging = cache.join(format!(".staging-{:x}", u128::from_le_bytes(random)));
    fs::create_dir(&staging).map_err(|e| e.to_string())?;
    let install_result = install_into_staging(
        &staging,
        &bucket,
        &cache_root,
        name,
        range,
        bunfig.as_deref(),
        npmrc.as_deref(),
        force_fresh,
    );
    if staging.exists() {
        let _ = fs::remove_dir_all(&staging);
    }
    install_result
}

const BUNX_ENTRY_PREFIX: &str = "ready-";

fn ready_entry_gen(file_name: &str) -> Option<u64> {
    let rest = file_name.strip_prefix(BUNX_ENTRY_PREFIX)?;
    let (hex_gen, _) = rest.split_once('-')?;
    if hex_gen.len() != 16 {
        return None;
    }
    u64::from_str_radix(hex_gen, 16).ok()
}

fn ready_entry_order(file_name: &str) -> (u8, u64, &str) {
    match ready_entry_gen(file_name) {
        Some(generation) => (1, generation, file_name),
        None => (0, 0, file_name),
    }
}

fn find_ready_entry(bucket: &Path, name: &str) -> Option<PathBuf> {
    if is_bunx_ready(bucket, name) {
        return Some(bucket.to_path_buf());
    }
    let entries = fs::read_dir(bucket).ok()?;
    let mut best: Option<(String, PathBuf)> = None;
    for entry in entries.flatten() {
        let Ok(file_name) = entry.file_name().into_string() else {
            continue;
        };
        if !file_name.starts_with(BUNX_ENTRY_PREFIX) {
            continue;
        }
        let path = entry.path();
        if !is_bunx_ready(&path, name) {
            continue;
        }
        let is_newer = best
            .as_ref()
            .is_none_or(|(current, _)| ready_entry_order(&file_name) > ready_entry_order(current));
        if is_newer {
            best = Some((file_name, path));
        }
    }
    best.map(|(_, path)| path)
}

fn next_ready_generation(bucket: &Path) -> u64 {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(1, |d| u64::try_from(d.as_nanos()).unwrap_or(u64::MAX))
        .max(1);
    let max_existing = fs::read_dir(bucket)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter_map(|name| ready_entry_gen(&name))
        .max()
        .unwrap_or(0);
    now.max(max_existing.saturating_add(1))
}

const MAX_RETAINED_BUNX_ENTRIES: usize = 2;
const BUNX_LEASES_DIR: &str = ".leases";
const BUCKET_LOCK_STALE_SECS: u64 = 10;
const BUCKET_LOCK_WAIT_SECS: u64 = 30;
const MAX_FINGERPRINT_ENTRIES: usize = 4096;
const MAX_FINGERPRINT_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Debug)]
struct BucketLock {
    choosing_path: Option<PathBuf>,
    lock_path: Option<PathBuf>,
    listener: Option<i32>,
}

impl Drop for BucketLock {
    fn drop(&mut self) {
        // Remove our unique choosing/ticket files while the liveness listener is still open.
        if let Some(choosing_path) = self.choosing_path.take() {
            let _ = fs::remove_file(choosing_path);
        }
        if let Some(lock_path) = self.lock_path.take() {
            let _ = fs::remove_file(lock_path);
        }
        if let Some(listener) = self.listener.take() {
            let _ = host::close(listener);
        }
    }
}

fn is_read_only_error(error: &std::io::Error) -> bool {
    matches!(
        error.kind(),
        std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::ReadOnlyFilesystem
    )
}

fn lock_file_is_stale(lock_path: &Path) -> bool {
    let age_secs = fs::metadata(lock_path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|mtime| SystemTime::now().duration_since(mtime).ok())
        .map_or(0, |age| age.as_secs());
    age_secs >= BUCKET_LOCK_STALE_SECS
}

fn lease_token_is_alive(text: &str) -> Option<bool> {
    let (kind, rest) = text.trim().split_once(':')?;
    match kind {
        "unix" => {
            let id = rest.split(':').next().unwrap_or("");
            (!id.is_empty()).then(|| abstract_lease_is_alive(id))
        }
        "tcp" => {
            let port = rest.split(':').next()?.parse::<u16>().ok()?;
            (port > 0).then(|| lease_socket_is_alive(port))
        }
        _ => None,
    }
}

fn check_bucket_lock_file(path: &Path) -> LeaseStatus {
    match fs::read(path) {
        Ok(bytes) => {
            if let Ok(text) = std::str::from_utf8(&bytes)
                && let Some(alive) = lease_token_is_alive(text)
            {
                return if alive {
                    LeaseStatus::Live
                } else {
                    LeaseStatus::Dead
                };
            }
            if lock_file_is_stale(path) {
                LeaseStatus::Dead
            } else {
                LeaseStatus::Live
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => LeaseStatus::Missing,
        Err(_) if lock_file_is_stale(path) => LeaseStatus::Dead,
        Err(_) => LeaseStatus::Live,
    }
}

struct BakeryPrefixes {
    dir: PathBuf,
    choosing: String,
    lock: String,
    tmp: String,
}

fn canonical_bucket_lock_prefixes(bucket: &Path) -> BakeryPrefixes {
    let (dir, key) = match (
        cache_fallback_leases_dir(bucket),
        bucket.file_name().and_then(|n| n.to_str()),
    ) {
        (Some(cache_leases), Some(bucket_name)) => (cache_leases, bucket_name.to_owned()),
        _ => (bucket.to_path_buf(), "bucket".to_owned()),
    };
    BakeryPrefixes {
        dir,
        choosing: format!(".choosing-{key}--"),
        lock: format!(".lock-{key}--"),
        tmp: format!(".tmp-lock-{key}--"),
    }
}

fn parse_bakery_ticket<'a>(name: &'a str, lock_prefix: &str) -> Option<(u64, &'a str)> {
    let rest = name.strip_prefix(lock_prefix)?;
    let Some((gen_str, id)) = rest.split_once('-') else {
        return Some((0, rest));
    };
    let generation = gen_str.parse::<u64>().unwrap_or(0);
    Some((generation, id))
}

fn max_bakery_generation(dir: &Path, lock_prefix: &str) -> std::io::Result<u64> {
    let mut max_gen = 0u64;
    for entry in fs::read_dir(dir)? {
        let Ok(entry) = entry else {
            continue;
        };
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if let Some((generation, _)) = parse_bakery_ticket(&name, lock_prefix) {
            max_gen = max_gen.max(generation);
        }
    }
    Ok(max_gen)
}

fn has_live_bakery_lock(prefixes: &BakeryPrefixes) -> bool {
    let Ok(entries) = fs::read_dir(&prefixes.dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if !name.starts_with(&prefixes.choosing) && !name.starts_with(&prefixes.lock) {
            continue;
        }
        if matches!(check_bucket_lock_file(&entry.path()), LeaseStatus::Live) {
            return true;
        }
    }
    false
}

fn wait_while_read_only_lock_live(prefixes: &BakeryPrefixes, deadline: SystemTime) -> Result<()> {
    while has_live_bakery_lock(prefixes) {
        if SystemTime::now() >= deadline {
            return Err(format!(
                "Timed out waiting for bunx cache lock in {}",
                prefixes.dir.display()
            ));
        }
        host::idle(5);
    }
    Ok(())
}

fn write_atomic_lock_file(
    tmp_path: &Path,
    dest_path: &Path,
    payload: &[u8],
) -> std::io::Result<()> {
    if let Err(err) = fs::write(tmp_path, payload) {
        let _ = fs::remove_file(tmp_path);
        return Err(err);
    }
    if let Err(err) = fs::rename(tmp_path, dest_path) {
        let _ = fs::remove_file(tmp_path);
        return Err(err);
    }
    Ok(())
}

fn open_lock_payload(bucket: &Path, id: &str) -> Result<(Option<i32>, String)> {
    let host_supports_locks = host::provided(16) || host::provided(6);
    if let Some((listener, handle)) = open_lease_listener() {
        let payload = match handle {
            LeaseHandle::Abstract(lease_id) => format!("unix:{lease_id}:{id}\n"),
            LeaseHandle::Tcp(port) => format!("tcp:{port}:{id}\n"),
        };
        return Ok((Some(listener), payload));
    }
    if host_supports_locks {
        return Err(format!(
            "Failed to lock bunx cache bucket {}: process-lifetime lock support is unavailable",
            bucket.display()
        ));
    }
    Ok((None, format!("marker:{id}\n")))
}

fn snapshot_other_choosing(prefixes: &BakeryPrefixes, my_choosing: &str) -> Vec<String> {
    let Ok(entries) = fs::read_dir(&prefixes.dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| name.starts_with(&prefixes.choosing) && name != my_choosing)
        .collect()
}

fn has_live_earlier_ticket(
    prefixes: &BakeryPrefixes,
    my_ticket: (u64, &str),
    my_lock_name: &str,
) -> Result<bool> {
    let entries = fs::read_dir(&prefixes.dir).map_err(|e| e.to_string())?;
    let mut blocked = false;
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if name == my_lock_name {
            continue;
        }
        let Some(other) = parse_bakery_ticket(&name, &prefixes.lock) else {
            continue;
        };
        if other >= my_ticket {
            continue;
        }
        match check_bucket_lock_file(&entry.path()) {
            LeaseStatus::Live => blocked = true,
            LeaseStatus::Dead => {
                let _ = fs::remove_file(entry.path());
            }
            LeaseStatus::Missing => {}
        }
    }
    Ok(blocked)
}

fn drain_initial_choosing(dir: &Path, pending: &mut Vec<String>) {
    pending.retain(|name| {
        let path = dir.join(name);
        match check_bucket_lock_file(&path) {
            LeaseStatus::Live => true,
            LeaseStatus::Dead => {
                let _ = fs::remove_file(path);
                false
            }
            LeaseStatus::Missing => false,
        }
    });
}

fn try_lock_bucket(bucket: &Path, create_bucket: bool) -> Result<Option<BucketLock>> {
    try_lock_bucket_with_wait(
        bucket,
        create_bucket,
        std::time::Duration::from_secs(BUCKET_LOCK_WAIT_SECS),
    )
}

fn try_lock_bucket_with_wait(
    bucket: &Path,
    create_bucket: bool,
    wait: std::time::Duration,
) -> Result<Option<BucketLock>> {
    if !create_bucket && !bucket.is_dir() {
        return Ok(None);
    }
    let prefixes = canonical_bucket_lock_prefixes(bucket);
    let create_dir = create_bucket || prefixes.dir != bucket;
    if create_dir && let Err(err) = fs::create_dir_all(&prefixes.dir) {
        if is_read_only_error(&err) {
            return Ok(None);
        }
        return Err(err.to_string());
    }
    if !prefixes.dir.is_dir() || fs::read_dir(&prefixes.dir).is_err() {
        return Ok(None);
    }
    let deadline = SystemTime::now() + wait;
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|e| e.to_string())?;
    let id = format!("{:032x}", u128::from_le_bytes(random));
    let (listener, payload) = open_lock_payload(bucket, &id)?;
    let mut guard = BucketLock {
        choosing_path: None,
        lock_path: None,
        listener,
    };
    let tmp_path = prefixes.dir.join(format!("{}{id}", prefixes.tmp));
    let choosing_name = format!("{}{id}", prefixes.choosing);
    let choosing_path = prefixes.dir.join(&choosing_name);
    if let Err(err) = write_atomic_lock_file(&tmp_path, &choosing_path, payload.as_bytes()) {
        if is_read_only_error(&err) || err.kind() == std::io::ErrorKind::NotFound {
            drop(guard);
            wait_while_read_only_lock_live(&prefixes, deadline)?;
            return Ok(None);
        }
        return Err(err.to_string());
    }
    guard.choosing_path = Some(choosing_path.clone());

    let max_gen =
        max_bakery_generation(&prefixes.dir, &prefixes.lock).map_err(|e| e.to_string())?;
    let my_gen = max_gen.saturating_add(1);
    let my_lock_name = format!("{}{my_gen:020}-{id}", prefixes.lock);
    let my_lock_path = prefixes.dir.join(&my_lock_name);
    if let Err(err) = write_atomic_lock_file(&tmp_path, &my_lock_path, payload.as_bytes()) {
        if is_read_only_error(&err) {
            drop(guard);
            wait_while_read_only_lock_live(&prefixes, deadline)?;
            return Ok(None);
        }
        return Err(err.to_string());
    }
    guard.lock_path = Some(my_lock_path);
    let _ = fs::remove_file(&choosing_path);
    guard.choosing_path = None;

    // Lamport Bakery wait: wait for peers that were already choosing before our ticket was
    // published, plus any peer with a strictly smaller `(generation, id)` ticket. Because every
    // ticket and choosing filename is globally unique, unlinking a proven-dead peer file can
    // never remove another live caller's lock.
    let mut pending_choosing = snapshot_other_choosing(&prefixes, &choosing_name);
    loop {
        drain_initial_choosing(&prefixes.dir, &mut pending_choosing);
        let blocked = has_live_earlier_ticket(&prefixes, (my_gen, &id), &my_lock_name)?;
        if pending_choosing.is_empty() && !blocked {
            return Ok(Some(guard));
        }
        if SystemTime::now() >= deadline {
            return Err(format!(
                "Timed out waiting for bunx cache lock in {}",
                prefixes.dir.display()
            ));
        }
        host::idle(5);
    }
}

struct ActiveBunxLease {
    lease_path: PathBuf,
    bucket: PathBuf,
    name: String,
    listener: i32,
}

static ACTIVE_BUNX_LEASE: std::sync::Mutex<Option<ActiveBunxLease>> = std::sync::Mutex::new(None);

enum LeaseHandle {
    Abstract(String),
    Tcp(u16),
}

const BUNX_LEASE_ID_PREFIX: &str = "bunx-lease-";

fn open_lease_listener() -> Option<(i32, LeaseHandle)> {
    // Prefer an abstract Unix socket when the host provides `listen_path` (slot 16),
    // such as the Browser Waffle host, so cache locks and leases never bind a TCP port
    // or fire dev-server preview listener callbacks.
    if host::provided(16) && host::provided(5) {
        let mut random = [0u8; 8];
        if getrandom::fill(&mut random).is_err() {
            return None;
        }
        let id = format!("{BUNX_LEASE_ID_PREFIX}{:016x}", u64::from_le_bytes(random));
        let abstract_name = format!("\0{id}");
        let listener = host::listen_path(&abstract_name, 0);
        if listener >= 0 {
            return Some((listener, LeaseHandle::Abstract(id)));
        }
        return None;
    }
    if !host::provided(6) || !host::provided(7) || !host::provided(5) {
        return None;
    }
    let listener = host::listen("127.0.0.1", 0);
    if listener < 0 {
        return None;
    }
    if host::provided(12) {
        let _ = host::shutdown(listener);
    }
    let port = host::local_port(listener);
    if let Ok(port) = u16::try_from(port)
        && port > 0
    {
        return Some((listener, LeaseHandle::Tcp(port)));
    }
    let _ = host::close(listener);
    None
}

fn abstract_lease_is_alive(id: &str) -> bool {
    if !host::provided(16) || !host::provided(5) {
        return true;
    }
    let abstract_name = format!("\0{id}");
    // Flag 1 marks a liveness probe (never retained as a new lease) so browser hosts
    // check Web Locks across tabs without holding the lock.
    let probe = host::listen_path(&abstract_name, 1);
    if probe >= 0 {
        let _ = host::close(probe);
        return false;
    }
    true
}

fn lease_socket_is_alive(port: u16) -> bool {
    if !host::provided(9) || !host::provided(11) || !host::provided(3) || !host::provided(5) {
        return true;
    }
    let conn = host::connect("127.0.0.1", i32::from(port));
    if conn < 0 {
        return false;
    }
    let deadline = SystemTime::now() + std::time::Duration::from_millis(500);
    let alive = loop {
        if host::peer_addr(conn).is_ok() {
            break true;
        }
        match host::read(conn, 1) {
            Ok(_) => break true,
            Err(-2) => {}
            Err(_) => break false,
        }
        if SystemTime::now() >= deadline {
            break true;
        }
        let _ = host::poll(25);
    };
    let _ = host::close(conn);
    alive
}

enum LeaseStatus {
    Live,
    Dead,
    Missing,
}

fn check_lease_file(path: &Path) -> LeaseStatus {
    match fs::read(path) {
        Ok(bytes) => {
            let Ok(text) = std::str::from_utf8(&bytes) else {
                return LeaseStatus::Live;
            };
            match lease_token_is_alive(text) {
                Some(false) => LeaseStatus::Dead,
                Some(true) | None => LeaseStatus::Live,
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => LeaseStatus::Missing,
        Err(_) => LeaseStatus::Live,
    }
}

fn cache_fallback_leases_dir(bucket: &Path) -> Option<PathBuf> {
    let parent = bucket.parent()?;
    if parent.file_name().and_then(|n| n.to_str()) != Some("bunx") {
        return None;
    }
    Some(parent.parent()?.join(".bunx-leases"))
}

fn lease_locations(bucket: &Path, entry_name: &str) -> Vec<(PathBuf, String)> {
    let mut locations = vec![(bucket.join(BUNX_LEASES_DIR), format!("{entry_name}--"))];
    let Some(bucket_name) = bucket.file_name().and_then(|n| n.to_str()) else {
        return locations;
    };
    if let Some(cache_leases) = cache_fallback_leases_dir(bucket) {
        locations.push((cache_leases, format!("{bucket_name}--{entry_name}--")));
    }
    locations
}

fn leases_dir_writable(bucket: &Path) -> bool {
    let leases_dir = bucket.join(BUNX_LEASES_DIR);
    if fs::create_dir_all(&leases_dir).is_err() || fs::read_dir(&leases_dir).is_err() {
        return false;
    }
    let mut random = [0u8; 8];
    if getrandom::fill(&mut random).is_err() {
        return false;
    }
    let check_path = leases_dir.join(format!(".write-check-{:016x}", u64::from_le_bytes(random)));
    if fs::write(&check_path, b"").is_err() {
        return false;
    }
    let _ = fs::remove_file(&check_path);
    true
}

fn dir_has_live_lease(dir: &Path, prefix: &str) -> bool {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return false,
        Err(_) => return true,
    };
    let mut live = false;
    for entry in entries.flatten() {
        let Ok(file_name) = entry.file_name().into_string() else {
            continue;
        };
        if !file_name.starts_with(prefix) {
            continue;
        }
        let path = entry.path();
        match check_lease_file(&path) {
            LeaseStatus::Live => live = true,
            LeaseStatus::Dead => {
                let _ = fs::remove_file(&path);
            }
            LeaseStatus::Missing => {}
        }
    }
    live
}

const BUNX_LEASE_TMP_PREFIX: &str = ".tmp-lease-";

fn lease_tmp_prefix(bucket: &Path, dir: &Path) -> String {
    if dir == bucket.join(BUNX_LEASES_DIR) {
        return BUNX_LEASE_TMP_PREFIX.to_owned();
    }
    let bucket_name = bucket
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("bucket");
    format!("{BUNX_LEASE_TMP_PREFIX}{bucket_name}-")
}

fn sweep_temp_leases_in_dir(dir: &Path, tmp_prefix: &str) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(file_name) = entry.file_name().into_string() else {
            continue;
        };
        if file_name.starts_with(tmp_prefix) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn sweep_stale_temp_locks(prefixes: &BakeryPrefixes) {
    let Ok(entries) = fs::read_dir(&prefixes.dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(file_name) = entry.file_name().into_string() else {
            continue;
        };
        if !file_name.starts_with(&prefixes.tmp) {
            continue;
        }
        let path = entry.path();
        if lock_file_is_stale(&path) {
            let _ = fs::remove_file(path);
        }
    }
}

fn sweep_dead_leases_locked(bucket: &Path) {
    let bucket_leases = bucket.join(BUNX_LEASES_DIR);
    let _ = dir_has_live_lease(&bucket_leases, BUNX_ENTRY_PREFIX);
    sweep_temp_leases_in_dir(&bucket_leases, BUNX_LEASE_TMP_PREFIX);
    sweep_stale_temp_locks(&canonical_bucket_lock_prefixes(bucket));
    let Some(bucket_name) = bucket.file_name().and_then(|n| n.to_str()) else {
        return;
    };
    if let Some(cache_leases) = cache_fallback_leases_dir(bucket) {
        let prefix = format!("{bucket_name}--{BUNX_ENTRY_PREFIX}");
        let _ = dir_has_live_lease(&cache_leases, &prefix);
        sweep_temp_leases_in_dir(
            &cache_leases,
            &format!("{BUNX_LEASE_TMP_PREFIX}{bucket_name}-"),
        );
    }
}

fn has_active_lease_locked(bucket: &Path, entry_name: &str) -> bool {
    let mut live = false;
    for (dir, prefix) in lease_locations(bucket, entry_name) {
        if dir_has_live_lease(&dir, &prefix) {
            live = true;
        }
    }
    live
}

fn try_write_lease_in_dir(
    dir: &Path,
    prefix: &str,
    tmp_prefix: &str,
    payload: &[u8],
) -> Option<PathBuf> {
    if fs::create_dir_all(dir).is_err() || fs::read_dir(dir).is_err() {
        return None;
    }
    let mut random = [0u8; 8];
    if getrandom::fill(&mut random).is_err() {
        return None;
    }
    let nonce = u64::from_le_bytes(random);
    let tmp_path = dir.join(format!("{tmp_prefix}{nonce:016x}"));
    let lease_path = dir.join(format!("{prefix}{nonce:016x}"));
    if fs::write(&tmp_path, payload).is_err() {
        let _ = fs::remove_file(&tmp_path);
        return None;
    }
    if fs::rename(&tmp_path, &lease_path).is_err() {
        let _ = fs::remove_file(&tmp_path);
        return None;
    }
    Some(lease_path)
}

fn replace_active_lease(next: ActiveBunxLease) {
    let previous = ACTIVE_BUNX_LEASE.lock().unwrap().replace(next);
    let Some(prev) = previous else {
        return;
    };
    let _ = fs::remove_file(&prev.lease_path);
    let _ = host::close(prev.listener);
}

fn open_and_write_lease(bucket: &Path, entry: &Path, entry_name: &str) -> Result<(i32, PathBuf)> {
    let Some((listener, handle)) = open_lease_listener() else {
        return Err(format!(
            "Failed to acquire bunx cache lease for {}: process-lifetime lock support is unavailable",
            entry.display()
        ));
    };
    let payload = match &handle {
        LeaseHandle::Abstract(id) => format!("unix:{id}\n"),
        LeaseHandle::Tcp(port) => format!("tcp:{port}\n"),
    };
    let Some(lease_path) =
        lease_locations(bucket, entry_name)
            .into_iter()
            .find_map(|(dir, prefix)| {
                let tmp_prefix = lease_tmp_prefix(bucket, &dir);
                try_write_lease_in_dir(&dir, &prefix, &tmp_prefix, payload.as_bytes())
            })
    else {
        let _ = host::close(listener);
        return Err(format!(
            "Failed to acquire bunx cache lease for {}: cache lease directories are not writable",
            entry.display()
        ));
    };
    Ok((listener, lease_path))
}

fn lease_entry_under_lock(bucket: &Path, entry: &Path, name: &str) -> Result<PathBuf> {
    let Some(entry_name) = entry.file_name().and_then(|n| n.to_str()) else {
        return Ok(entry.to_path_buf());
    };
    if !entry_name.starts_with(BUNX_ENTRY_PREFIX) {
        return Ok(entry.to_path_buf());
    }
    let (listener, lease_path) = open_and_write_lease(bucket, entry, entry_name)?;
    replace_active_lease(ActiveBunxLease {
        lease_path,
        bucket: bucket.to_path_buf(),
        name: name.to_owned(),
        listener,
    });
    Ok(entry.to_path_buf())
}

fn find_and_lease_ready_entry(bucket: &Path, name: &str) -> Result<Option<PathBuf>> {
    let lock = try_lock_bucket(bucket, false)?;
    let Some(ready) = find_ready_entry(bucket, name) else {
        return Ok(None);
    };
    if lock.is_none() {
        return Err(format!(
            "Failed to lock bunx cache bucket for {}: cache lock directories are not writable",
            ready.display()
        ));
    }
    let run_root = lease_entry_under_lock(bucket, &ready, name)?;
    Ok(Some(run_root))
}

fn drop_active_lease(lease: ActiveBunxLease) {
    let lock = try_lock_bucket(&lease.bucket, false).ok().flatten();
    let _ = fs::remove_file(&lease.lease_path);
    let _ = host::close(lease.listener);
    if lock.is_some() {
        prune_old_ready_entries_locked(&lease.bucket, &lease.name, MAX_RETAINED_BUNX_ENTRIES);
    }
}

/// Release any active `bun x` cache-entry lease held by this process and prune
/// superseded entries that are no longer referenced by live callers.
pub fn release_active_lease() {
    let lease = ACTIVE_BUNX_LEASE.lock().unwrap().take();
    if let Some(lease) = lease {
        drop_active_lease(lease);
    }
}

fn read_ready_fingerprint(entry: &Path) -> Option<Vec<u8>> {
    let bytes = fs::read(entry.join(BUNX_READY_MARKER)).ok()?;
    (!bytes.is_empty()).then_some(bytes)
}

struct TreeHashBudget {
    entries: usize,
    bytes: u64,
}

fn hash_installed_entry(
    hasher: &mut Sha256,
    staging: &Path,
    path: &Path,
    rel: &str,
    budget: &mut TreeHashBudget,
) -> Result<bool> {
    budget.entries += 1;
    if budget.entries > MAX_FINGERPRINT_ENTRIES {
        return Ok(false);
    }
    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if meta.file_type().is_symlink() {
        let target = fs::read_link(path).map_err(|e| e.to_string())?;
        let normalized = target.strip_prefix(staging).unwrap_or(&target);
        let target_str = normalized.to_string_lossy();
        hasher.update(b"L\0");
        hasher.update((rel.len() as u64).to_le_bytes());
        hasher.update(rel.as_bytes());
        hasher.update((target_str.len() as u64).to_le_bytes());
        hasher.update(target_str.as_bytes());
        return Ok(true);
    }
    if meta.is_dir() {
        hasher.update(b"D\0");
        hasher.update((rel.len() as u64).to_le_bytes());
        hasher.update(rel.as_bytes());
        return hash_installed_dir(hasher, staging, path, rel, budget);
    }
    budget.bytes = budget.bytes.saturating_add(meta.len());
    if budget.bytes > MAX_FINGERPRINT_BYTES {
        return Ok(false);
    }
    let contents = fs::read(path).map_err(|e| e.to_string())?;
    hasher.update(b"F\0");
    hasher.update((rel.len() as u64).to_le_bytes());
    hasher.update(rel.as_bytes());
    hasher.update((contents.len() as u64).to_le_bytes());
    hasher.update(&contents);
    Ok(true)
}

fn hash_installed_dir(
    hasher: &mut Sha256,
    staging: &Path,
    dir: &Path,
    prefix: &str,
    budget: &mut TreeHashBudget,
) -> Result<bool> {
    let mut children: Vec<(String, PathBuf)> = fs::read_dir(dir)
        .map_err(|e| e.to_string())?
        .flatten()
        .map(|entry| {
            (
                entry.file_name().to_string_lossy().into_owned(),
                entry.path(),
            )
        })
        .collect();
    children.sort_by(|(a, _), (b, _)| a.cmp(b));
    for (name, child_path) in children {
        let rel = if prefix.is_empty() {
            name
        } else {
            format!("{prefix}/{name}")
        };
        if !hash_installed_entry(hasher, staging, &child_path, &rel, budget)? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn sha256_hex(hasher: Sha256) -> String {
    use std::fmt::Write as _;

    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

fn resolved_install_fingerprint(staging: &Path, name: &str) -> Result<Option<String>> {
    if let Ok(lock) = fs::read(staging.join("bun.lock")) {
        let manifest_path = staging.join("node_modules").join(name).join("package.json");
        let manifest = fs::read(&manifest_path).map_err(|e| e.to_string())?;
        let mut hasher = Sha256::new();
        hasher.update(b"bunx-resolved-lock-v2\0");
        hasher.update((lock.len() as u64).to_le_bytes());
        hasher.update(&lock);
        hasher.update(b"\0pkg\0");
        hasher.update((manifest.len() as u64).to_le_bytes());
        hasher.update(&manifest);
        return Ok(Some(sha256_hex(hasher)));
    }
    let node_modules = staging.join("node_modules");
    let mut hasher = Sha256::new();
    hasher.update(b"bunx-resolved-tree-v2\0");
    let mut budget = TreeHashBudget {
        entries: 0,
        bytes: 0,
    };
    if !hash_installed_dir(&mut hasher, staging, &node_modules, "", &mut budget)? {
        return Ok(None);
    }
    Ok(Some(sha256_hex(hasher)))
}

fn prune_old_ready_entries_locked(bucket: &Path, name: &str, keep: usize) {
    sweep_dead_leases_locked(bucket);
    if !leases_dir_writable(bucket) {
        return;
    }
    let Ok(entries) = fs::read_dir(bucket) else {
        return;
    };
    let mut ready_entries: Vec<(String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let Ok(file_name) = entry.file_name().into_string() else {
            continue;
        };
        if !file_name.starts_with(BUNX_ENTRY_PREFIX) {
            continue;
        }
        let path = entry.path();
        if is_bunx_ready(&path, name) {
            ready_entries.push((file_name, path));
        }
    }
    if ready_entries.len() <= keep {
        return;
    }
    ready_entries.sort_by(|(a, _), (b, _)| ready_entry_order(b).cmp(&ready_entry_order(a)));
    for (file_name, stale) in ready_entries.into_iter().skip(keep) {
        if has_active_lease_locked(bucket, &file_name) {
            continue;
        }
        let _ = fs::remove_dir_all(stale);
    }
}

fn publish_and_lease_target(
    staging: &Path,
    bucket: &Path,
    target: &Path,
    entry_name: &str,
    name: &str,
) -> Result<PathBuf> {
    let (listener, lease_path) = open_and_write_lease(bucket, target, entry_name)?;
    if let Err(err) = fs::rename(staging, target) {
        let _ = fs::remove_file(&lease_path);
        let _ = host::close(listener);
        return Err(err.to_string());
    }
    replace_active_lease(ActiveBunxLease {
        lease_path,
        bucket: bucket.to_path_buf(),
        name: name.to_owned(),
        listener,
    });
    Ok(target.to_path_buf())
}

/// Publish a finished staging directory as a uniquely named, immutable child under `bucket`.
/// Acquires `BucketLock` around publication, optional lease acquisition, and pruning so
/// callers cannot acquire a lease on an entry that is being evicted.
fn publish_staging_inner(
    staging: &Path,
    bucket: &Path,
    name: &str,
    force_fresh: bool,
    acquire_lease: bool,
) -> Result<PathBuf> {
    let Some(_lock) = try_lock_bucket(bucket, true)? else {
        return Err(format!(
            "Failed to lock bunx cache bucket: {}",
            bucket.display()
        ));
    };
    if !force_fresh && let Some(ready) = find_ready_entry(bucket, name) {
        if acquire_lease {
            return lease_entry_under_lock(bucket, &ready, name);
        }
        return Ok(ready);
    }
    if force_fresh
        && let Some(existing) = find_ready_entry(bucket, name)
        && let Some(staging_fp) = read_ready_fingerprint(staging)
        && read_ready_fingerprint(&existing).as_deref() == Some(staging_fp.as_slice())
    {
        sweep_dead_leases_locked(bucket);
        if acquire_lease {
            return lease_entry_under_lock(bucket, &existing, name);
        }
        return Ok(existing);
    }
    fs::create_dir_all(bucket).map_err(|e| e.to_string())?;
    let generation = next_ready_generation(bucket);
    let mut random = [0u8; 8];
    getrandom::fill(&mut random).map_err(|e| e.to_string())?;
    let entry_name = format!(
        "{BUNX_ENTRY_PREFIX}{generation:016x}-{:016x}",
        u64::from_le_bytes(random)
    );
    let target = bucket.join(&entry_name);
    let run_root = if acquire_lease {
        publish_and_lease_target(staging, bucket, &target, &entry_name, name)?
    } else {
        fs::rename(staging, &target).map_err(|e| e.to_string())?;
        target
    };
    if force_fresh {
        prune_old_ready_entries_locked(bucket, name, MAX_RETAINED_BUNX_ENTRIES);
    }
    Ok(run_root)
}

#[cfg(test)]
fn publish_staging(
    staging: &Path,
    bucket: &Path,
    name: &str,
    force_fresh: bool,
) -> Result<PathBuf> {
    publish_staging_inner(staging, bucket, name, force_fresh, false)
}

#[allow(clippy::too_many_arguments)]
fn install_into_staging(
    staging: &Path,
    bucket: &Path,
    cache_root: &Path,
    name: &str,
    range: &str,
    bunfig: Option<&Path>,
    npmrc: Option<&Path>,
    force_fresh: bool,
) -> Result<PathBuf> {
    let manifest = json!({ "dependencies": { name: range } }).to_string();
    fs::write(staging.join("package.json"), manifest).map_err(|e| e.to_string())?;
    let code = run_bun_install_with_cache(
        staging,
        true,
        bunfig,
        npmrc,
        Some(cache_root),
        true,
        force_fresh,
    );
    if code != 0 {
        return Err(format!("Failed to install {name}@{range} (exit {code})"));
    }
    let installed_manifest = staging.join("node_modules").join(name).join("package.json");
    if !installed_manifest.is_file() {
        return Err(format!(
            "Failed to install {name}@{range}: missing {}",
            installed_manifest.display()
        ));
    }
    let fingerprint = resolved_install_fingerprint(staging, name)?.unwrap_or_default();
    fs::write(staging.join(BUNX_READY_MARKER), fingerprint.as_bytes())
        .map_err(|e| e.to_string())?;
    publish_staging_inner(staging, bucket, name, force_fresh, true)
}

fn decode_graph_value(value: &Value, nodes: &[Value], depth: usize) -> Result<Value> {
    if depth > 128 {
        return Err("Package manifest exceeds nesting limit".into());
    }
    match value[0].as_u64() {
        Some(0) => Ok(value[1].clone()),
        Some(4) => {
            serde_json::from_str(value[1].as_str().unwrap_or("null")).map_err(|e| e.to_string())
        }
        Some(5) => decode_graph_string(value)
            .map(Value::String)
            .ok_or_else(|| "Invalid UTF-16 string in package manifest".into()),
        Some(1) => {
            let idx = value[1].as_u64().ok_or("Invalid data reference")? as usize;
            let node = nodes.get(idx).ok_or("Out-of-bounds data reference")?;
            decode_graph_node(node, nodes, depth + 1)
        }
        _ => Err("Unsupported value in package manifest".into()),
    }
}

fn decode_graph_node(node: &Value, nodes: &[Value], depth: usize) -> Result<Value> {
    let items = node[1]
        .as_array()
        .ok_or("Invalid parsed package manifest")?;
    if node[0] == "array" {
        return items
            .iter()
            .map(|item| decode_graph_value(item, nodes, depth))
            .collect();
    }
    let mut object = serde_json::Map::new();
    for item in items {
        let key = decode_graph_value(&item[0], nodes, depth)?;
        let key = key.as_str().ok_or("Invalid property name")?.to_owned();
        object.insert(key, decode_graph_value(&item[1], nodes, depth)?);
    }
    Ok(Value::Object(object))
}

fn read_json(path: &Path, parser: &dyn Transpiler) -> Result<Value> {
    let bytes = fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let decoded = decode_utf_bom(&bytes);
    let graph_raw = parser
        .parse_data(&decoded, "JSON")
        .map_err(|e| format!("{}: {}", path.display(), e.message))?;
    let graph: Value =
        serde_json::from_str(&graph_raw).map_err(|e| format!("{}: {e}", path.display()))?;
    let nodes = graph["nodes"]
        .as_array()
        .ok_or_else(|| format!("{}: invalid parsed JSON graph", path.display()))?;
    decode_graph_value(&graph["root"], nodes, 0).map_err(|e| format!("{}: {e}", path.display()))
}

fn binary_entry(name: &str, file: &str) -> Option<(String, PathBuf)> {
    let file = PathBuf::from(file);
    if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\']) {
        return None;
    }
    if file.as_os_str().is_empty() || file.is_absolute() {
        return None;
    }
    let safe = file
        .components()
        .all(|part| matches!(part, Component::Normal(_) | Component::CurDir));
    if !safe {
        return None;
    }
    Some((name.to_owned(), file))
}

fn binary_entries(meta: &Value, base: &Path) -> Result<Vec<(String, PathBuf)>> {
    let mut entries = Vec::new();
    if let Some(bin) = meta["bin"].as_str() {
        let name = meta["name"]
            .as_str()
            .and_then(|n| n.rsplit('/').next())
            .ok_or("Binary package needs a name")?;
        entries.extend(binary_entry(name, bin));
        return Ok(entries);
    }
    if let Some(bins) = meta["bin"].as_object() {
        for (name, file) in bins {
            entries.extend(file.as_str().and_then(|file| binary_entry(name, file)));
        }
        return Ok(entries);
    }
    let Some(dir) = meta["directories"]["bin"].as_str() else {
        return Ok(entries);
    };
    let dir = PathBuf::from(dir);
    for entry in fs::read_dir(base.join(&dir)).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if !entry.file_type().map_err(|e| e.to_string())?.is_file() {
            continue;
        }
        let file_name = entry.file_name();
        let rel = dir.join(&file_name);
        entries.extend(binary_entry(
            &file_name.to_string_lossy(),
            &rel.to_string_lossy(),
        ));
    }
    Ok(entries)
}

fn package_binary(
    meta: &Value,
    base: &Path,
    bin_name: &str,
    explicit: bool,
) -> Result<Option<PathBuf>> {
    let bins = binary_entries(meta, base)?;
    if let Some((_, file)) = bins
        .iter()
        .find(|(bin, file)| bin == bin_name && base.join(file).is_file())
    {
        return Ok(Some(base.join(file)));
    }
    if explicit {
        return Ok(None);
    }
    Ok(bins
        .iter()
        .map(|(_, file)| base.join(file))
        .find(|file| file.is_file()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_staged(dir: &Path, name: &str, marker: &str) {
        let pkg = dir.join("node_modules").join(name);
        fs::create_dir_all(&pkg).unwrap();
        fs::write(
            pkg.join("package.json"),
            format!(r#"{{"name":"{name}","marker":"{marker}"}}"#),
        )
        .unwrap();
        let fingerprint = resolved_install_fingerprint(dir, name).unwrap().unwrap();
        fs::write(dir.join(BUNX_READY_MARKER), fingerprint.as_bytes()).unwrap();
    }

    #[test]
    fn publish_staging_preserves_concurrent_winner_and_replaces_corrupt_entry() {
        let root = std::env::temp_dir().join(format!("bunx-publish-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();

        // 1. Existing completed entry (concurrent winner) must never be deleted or overwritten.
        let bucket = root.join("bucket-ready");
        let existing = bucket.join("ready-winner");
        make_staged(&existing, "demo", "winner");
        let loser = root.join(".staging-loser");
        make_staged(&loser, "demo", "loser");
        let returned = publish_staging(&loser, &bucket, "demo", false).unwrap();
        assert_eq!(returned, existing);
        let kept = fs::read_to_string(existing.join("node_modules/demo/package.json")).unwrap();
        assert!(kept.contains("winner"));

        // 2. Corrupt/incomplete bucket contents (missing package.json + broken ready-* subdir)
        // are skipped cleanly and a fresh immutable entry is published beside them.
        let corrupt = root.join("bucket-corrupt");
        fs::create_dir_all(corrupt.join("ready-broken")).unwrap();
        fs::write(corrupt.join("package.json"), "{}").unwrap();
        fs::write(corrupt.join("ready-broken/package.json"), "{}").unwrap();
        let fresh = root.join(".staging-fresh");
        make_staged(&fresh, "demo", "fresh");
        let published = publish_staging(&fresh, &corrupt, "demo", false).unwrap();
        let replaced =
            fs::read_to_string(published.join("node_modules/demo/package.json")).unwrap();
        assert!(replaced.contains("fresh"));
        assert_eq!(
            find_ready_entry(&corrupt, "demo").as_deref(),
            Some(published.as_path())
        );

        // 3. Forced refresh (explicit dist-tags) publishes a newer generation when the resolved
        // install changes, reuses the newest entry when unchanged, and bounds retention to 2 trees.
        let refresh_v1 = root.join(".staging-v1");
        make_staged(&refresh_v1, "demo", "v1");
        let pub_v1 = publish_staging(&refresh_v1, &bucket, "demo", true).unwrap();
        assert_eq!(
            find_ready_entry(&bucket, "demo").as_deref(),
            Some(pub_v1.as_path())
        );
        let refresh_v2 = root.join(".staging-v2");
        make_staged(&refresh_v2, "demo", "v2");
        let pub_v2 = publish_staging(&refresh_v2, &bucket, "demo", true).unwrap();
        assert_ne!(pub_v1, pub_v2);
        assert_eq!(
            find_ready_entry(&bucket, "demo").as_deref(),
            Some(pub_v2.as_path())
        );
        let refresh_v2_again = root.join(".staging-v2-again");
        make_staged(&refresh_v2_again, "demo", "v2");
        let pub_v2_again = publish_staging(&refresh_v2_again, &bucket, "demo", true).unwrap();
        assert_eq!(pub_v2_again, pub_v2);
        let refresh_v3 = root.join(".staging-v3");
        make_staged(&refresh_v3, "demo", "v3");
        let pub_v3 = publish_staging(&refresh_v3, &bucket, "demo", true).unwrap();
        assert_eq!(
            find_ready_entry(&bucket, "demo").as_deref(),
            Some(pub_v3.as_path())
        );
        let retained: Vec<_> = fs::read_dir(&bucket)
            .unwrap()
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with(BUNX_ENTRY_PREFIX)
            })
            .collect();
        assert_eq!(retained.len(), MAX_RETAINED_BUNX_ENTRIES);
        assert!(pub_v2.is_dir());
        assert!(pub_v3.is_dir());
        let newest = fs::read_to_string(pub_v3.join("node_modules/demo/package.json")).unwrap();
        assert!(newest.contains("v3"));

        // 4. Without a process-lifetime host lease, both warm lease acquisition and fresh
        // publication fail closed (leaving bucket retention unchanged and zero unowned markers),
        // while a live lease file in `.leases` protects its tree across refreshes.
        {
            let _lock = try_lock_bucket(&bucket, false).unwrap();
            assert!(lease_entry_under_lock(&bucket, &pub_v2, "demo").is_err());
        }
        let unleased_refresh = root.join(".staging-unleased");
        make_staged(&unleased_refresh, "demo", "v-unleased");
        assert!(publish_staging_inner(&unleased_refresh, &bucket, "demo", true, true).is_err());
        assert!(
            unleased_refresh.is_dir(),
            "failed publication must leave staging intact for caller cleanup"
        );
        let retained_after_failed_publish = fs::read_dir(&bucket)
            .unwrap()
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with(BUNX_ENTRY_PREFIX)
            })
            .count();
        assert_eq!(retained_after_failed_publish, MAX_RETAINED_BUNX_ENTRIES);
        let leases_dir = bucket.join(BUNX_LEASES_DIR);
        let pub_v2_name = pub_v2.file_name().unwrap().to_str().unwrap();
        let synthetic_lease = leases_dir.join(format!("{pub_v2_name}--live0001"));
        fs::create_dir_all(&leases_dir).unwrap();
        fs::write(&synthetic_lease, b"unix:unit-test-live\n").unwrap();

        let refresh_v4 = root.join(".staging-v4");
        make_staged(&refresh_v4, "demo", "v4");
        let pub_v4 = publish_staging(&refresh_v4, &bucket, "demo", true).unwrap();
        let refresh_v5 = root.join(".staging-v5");
        make_staged(&refresh_v5, "demo", "v5");
        let pub_v5 = publish_staging(&refresh_v5, &bucket, "demo", true).unwrap();
        assert!(
            pub_v2.is_dir(),
            "actively leased entry must survive pruning"
        );
        assert!(pub_v4.is_dir());
        assert!(pub_v5.is_dir());
        let _ = fs::remove_file(&synthetic_lease);
        {
            let _lock = try_lock_bucket(&bucket, false).unwrap();
            prune_old_ready_entries_locked(&bucket, "demo", MAX_RETAINED_BUNX_ENTRIES);
        }
        assert!(
            !pub_v2.exists(),
            "superseded entry must prune once its lease is removed"
        );

        // 5. Without bun.lock, transitive dependency changes alter the resolved fingerprint.
        let tree_a = root.join(".staging-tree-a");
        make_staged(&tree_a, "demo", "v1");
        fs::create_dir_all(tree_a.join("node_modules/leaf")).unwrap();
        fs::write(
            tree_a.join("node_modules/leaf/package.json"),
            r#"{"version":"1.0.0"}"#,
        )
        .unwrap();
        let tree_b = root.join(".staging-tree-b");
        make_staged(&tree_b, "demo", "v1");
        fs::create_dir_all(tree_b.join("node_modules/leaf")).unwrap();
        fs::write(
            tree_b.join("node_modules/leaf/package.json"),
            r#"{"version":"2.0.0"}"#,
        )
        .unwrap();
        let fp_a = resolved_install_fingerprint(&tree_a, "demo")
            .unwrap()
            .unwrap();
        let fp_b = resolved_install_fingerprint(&tree_b, "demo")
            .unwrap()
            .unwrap();
        assert_ne!(fp_a, fp_b);

        // 6. A live bucket lock must never be deleted on wait timeout.
        let lock_dir = root.join("bucket-live-lock");
        let held = try_lock_bucket(&lock_dir, true).unwrap().unwrap();
        let held_path = held.lock_path.clone().expect("expected held ticket path");
        let waited =
            try_lock_bucket_with_wait(&lock_dir, false, std::time::Duration::from_millis(40));
        assert!(
            waited.is_err(),
            "waiter must time out instead of breaking a live lock"
        );
        assert!(held_path.is_file());
        drop(held);
        assert!(!held_path.exists());

        let _ = fs::remove_dir_all(&root);
    }

    fn watch_ready_entry(bucket: &Path, done: &std::sync::atomic::AtomicBool) {
        let mut observed: Option<PathBuf> = None;
        while !done.load(std::sync::atomic::Ordering::Acquire) {
            if observed.is_none() {
                observed = find_ready_entry(bucket, "demo");
            }
            let Some(entry) = observed.as_deref() else {
                continue;
            };
            assert!(
                is_bunx_ready(entry, "demo"),
                "ready bunx entry disappeared during concurrent recovery"
            );
            let manifest = fs::read_to_string(entry.join("node_modules/demo/package.json"))
                .expect("ready bunx manifest unreadable during concurrent recovery");
            assert!(manifest.contains("publisher-"));
        }
    }

    fn run_corrupt_recovery_round(round_dir: &Path) {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::{Arc, Barrier};

        let bucket = round_dir.join("entry");
        fs::create_dir_all(bucket.join("ready-corrupt")).unwrap();
        fs::write(bucket.join("package.json"), "{}").unwrap();
        fs::write(bucket.join("ready-corrupt/package.json"), "{}").unwrap();

        let publishers = 4;
        let barrier = Arc::new(Barrier::new(publishers + 1));
        let done = Arc::new(AtomicBool::new(false));

        let reader_bucket = bucket.clone();
        let reader_barrier = Arc::clone(&barrier);
        let reader_done = Arc::clone(&done);
        let reader = std::thread::spawn(move || {
            reader_barrier.wait();
            watch_ready_entry(&reader_bucket, &reader_done);
        });

        let mut handles = Vec::with_capacity(publishers);
        for id in 0..publishers {
            let staging = round_dir.join(format!(".staging-{id}"));
            make_staged(&staging, "demo", &format!("publisher-{id}"));
            let target = bucket.clone();
            let start = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                start.wait();
                let published = publish_staging(&staging, &target, "demo", false).unwrap();
                if staging.exists() {
                    let _ = fs::remove_dir_all(&staging);
                }
                published
            }));
        }

        let mut published_entries = Vec::with_capacity(publishers);
        for handle in handles {
            published_entries.push(handle.join().unwrap());
        }
        done.store(true, Ordering::Release);
        reader.join().unwrap();
        for entry in &published_entries {
            assert!(is_bunx_ready(entry, "demo"));
            let manifest =
                fs::read_to_string(entry.join("node_modules/demo/package.json")).unwrap();
            assert!(manifest.contains("publisher-"));
        }
        assert!(find_ready_entry(&bucket, "demo").is_some());
    }

    #[test]
    fn publish_staging_never_hides_ready_entry_during_concurrent_corrupt_recovery() {
        let root =
            std::env::temp_dir().join(format!("bunx-publish-race-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();

        for round in 0..20 {
            run_corrupt_recovery_round(&root.join(format!("round-{round}")));
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn cache_hash_changes_when_env_referenced_in_npmrc_or_bunfig_changes() {
        let empty = BTreeMap::new();
        let npmrc: &[(&[u8], &[u8])] = &[(b"\0npmrc\0", b"registry=${FIXTURE_REGISTRY}\n")];
        let hash_a = bunx_cache_hash_with("tool", "1.0.0", npmrc, &empty, |k| {
            (k == "FIXTURE_REGISTRY").then(|| "http://127.0.0.1:1111".to_owned())
        });
        let hash_b = bunx_cache_hash_with("tool", "1.0.0", npmrc, &empty, |k| {
            (k == "FIXTURE_REGISTRY").then(|| "http://127.0.0.1:2222".to_owned())
        });
        assert_ne!(hash_a, hash_b);

        let bunfig: &[(&[u8], &[u8])] = &[(
            b"\0bunfig\0",
            b"[install]\nregistry = \"$FIXTURE_REGISTRY\"\n",
        )];
        let bunfig_a = bunx_cache_hash_with("tool", "1.0.0", bunfig, &empty, |k| {
            (k == "FIXTURE_REGISTRY").then(|| "http://127.0.0.1:1111".to_owned())
        });
        let bunfig_b = bunx_cache_hash_with("tool", "1.0.0", bunfig, &empty, |k| {
            (k == "FIXTURE_REGISTRY").then(|| "http://127.0.0.1:2222".to_owned())
        });
        assert_ne!(bunfig_a, bunfig_b);
    }

    #[test]
    fn cache_dir_matches_upstream_precedence_and_cwd_fallback() {
        let cwd = Path::new("/proj");
        let empty = |_: &str| None;
        assert_eq!(
            resolve_cache_dir_with(cwd, None, empty),
            PathBuf::from("/proj/node_modules/.bun-cache")
        );
        assert_eq!(
            resolve_cache_dir_with(cwd, None, |k| (k == "HOME").then(|| "/home/u".to_owned())),
            PathBuf::from("/home/u/.bun/install/cache")
        );
        assert_eq!(
            resolve_cache_dir_with(cwd, None, |k| match k {
                "HOME" => Some("/home/u".to_owned()),
                "XDG_CACHE_HOME" => Some("/xdg".to_owned()),
                _ => None,
            }),
            PathBuf::from("/xdg/.bun/install/cache")
        );
        assert_eq!(
            resolve_cache_dir_with(cwd, None, |k| match k {
                "HOME" => Some("/home/u".to_owned()),
                "BUN_INSTALL" => Some("~/custom-bun".to_owned()),
                _ => None,
            }),
            PathBuf::from("/home/u/custom-bun/install/cache")
        );
        assert_eq!(
            resolve_cache_dir_with(
                cwd,
                Some(Path::new("/home/u/.cache/from-bunfig")),
                |k| match k {
                    "HOME" => Some("/home/u".to_owned()),
                    "BUN_INSTALL" => Some("/opt/bun".to_owned()),
                    _ => None,
                }
            ),
            PathBuf::from("/home/u/.cache/from-bunfig")
        );
        assert_eq!(
            resolve_cache_dir_with(cwd, Some(Path::new("/from-bunfig")), |k| {
                (k == "BUN_INSTALL_CACHE_DIR").then(|| "rel-cache".to_owned())
            }),
            PathBuf::from("/proj/rel-cache")
        );
        assert_eq!(
            resolve_config_path(Path::new("/home/u"), "cache-dir", Some("/home/u")),
            PathBuf::from("/home/u/cache-dir")
        );
        assert_eq!(
            resolve_config_path(Path::new("/proj"), "~/custom.npmrc", Some("/home/u")),
            PathBuf::from("/home/u/custom.npmrc")
        );
        struct GraphParser(&'static str);
        impl Transpiler for GraphParser {
            fn parse_data(
                &self,
                _source: &[u8],
                _format: &str,
            ) -> std::result::Result<String, crate::data::NativeError> {
                Ok(self.0.to_owned())
            }
            fn transpile(
                &self,
                _source: &str,
                _path: &str,
                _loader: crate::Loader,
            ) -> std::result::Result<String, String> {
                unreachable!()
            }
        }
        let table_graph = GraphParser(
            r#"{"root":[1,0],"nodes":[["object",[[[0,"install"],[1,1]]]],["object",[[[0,"cache"],[1,2]]]],["object",[[[0,"dir"],[0,"/inline-cache"]]]]]}"#,
        );
        assert_eq!(
            parse_bunfig_cache_dir(b"", &table_graph).as_deref(),
            Some("/inline-cache")
        );
        let str_graph = GraphParser(
            r#"{"root":[1,0],"nodes":[["object",[[[0,"install"],[1,1]]]],["object",[[[0,"cache"],[0,"local-cache"]]]]]}"#,
        );
        assert_eq!(
            parse_bunfig_cache_dir(b"", &str_graph).as_deref(),
            Some("local-cache")
        );
    }

    #[test]
    fn user_config_lookup_matches_upstream_xdg_rules() {
        let cwd = Path::new("/proj");
        // Absolute XDG_CONFIG_HOME selects only XDG .bunfig.toml without falling back to HOME.
        let abs_xdg = |k: &str| match k {
            "XDG_CONFIG_HOME" => Some("/xdg".to_owned()),
            "HOME" => Some("/home/u".to_owned()),
            _ => None,
        };
        assert_eq!(
            user_bunfig_path_with(&abs_xdg),
            Some(PathBuf::from("/xdg/.bunfig.toml"))
        );
        // Relative XDG_CONFIG_HOME is ignored per XDG spec and falls back to absolute HOME.
        let rel_xdg = |k: &str| match k {
            "XDG_CONFIG_HOME" => Some("config".to_owned()),
            "HOME" => Some("/home/u".to_owned()),
            _ => None,
        };
        assert_eq!(
            user_bunfig_path_with(&rel_xdg),
            Some(PathBuf::from("/home/u/.bunfig.toml"))
        );
        // Relative HOME is also ignored.
        let rel_both = |k: &str| match k {
            "XDG_CONFIG_HOME" => Some("config".to_owned()),
            "HOME" => Some("rel-home".to_owned()),
            _ => None,
        };
        assert_eq!(user_bunfig_path_with(&rel_both), None);

        // User .npmrc uses absolute XDG only when the file exists, else falls back to absolute HOME.
        assert_eq!(
            user_npmrc_path_with(cwd, &abs_xdg, &|p| p == Path::new("/xdg/.npmrc")),
            Some(PathBuf::from("/xdg/.npmrc"))
        );
        assert_eq!(
            user_npmrc_path_with(cwd, &abs_xdg, &|_| false),
            Some(PathBuf::from("/home/u/.npmrc"))
        );
        assert_eq!(
            user_npmrc_path_with(cwd, &rel_xdg, &|_| true),
            Some(PathBuf::from("/home/u/.npmrc"))
        );
        // NPM_CONFIG_USERCONFIG resolves relative to cwd, expands ~/, and replaces XDG and HOME.
        let userconfig = |k: &str| match k {
            "NPM_CONFIG_USERCONFIG" => Some("custom.npmrc".to_owned()),
            "XDG_CONFIG_HOME" => Some("/xdg".to_owned()),
            "HOME" => Some("/home/u".to_owned()),
            _ => None,
        };
        assert_eq!(
            user_npmrc_path_with(cwd, &userconfig, &|_| true),
            Some(PathBuf::from("/proj/custom.npmrc"))
        );
        let tilde_userconfig = |k: &str| match k {
            "NPM_CONFIG_USERCONFIG" => Some("~/custom.npmrc".to_owned()),
            "XDG_CONFIG_HOME" => Some("/xdg".to_owned()),
            "HOME" => Some("/home/u".to_owned()),
            _ => None,
        };
        assert_eq!(
            user_npmrc_path_with(cwd, &tilde_userconfig, &|_| true),
            Some(PathBuf::from("/home/u/custom.npmrc"))
        );
        // Dot-dot segments in config paths normalize lexically even when intermediate dirs do not exist.
        let dotdot_userconfig = |k: &str| match k {
            "NPM_CONFIG_USERCONFIG" => Some("~/unused/../custom.npmrc".to_owned()),
            "HOME" => Some("/home/u".to_owned()),
            _ => None,
        };
        assert_eq!(
            user_npmrc_path_with(cwd, &dotdot_userconfig, &|_| true),
            Some(PathBuf::from("/home/u/custom.npmrc"))
        );
        // Dotted and optional env var references in .npmrc and bunfig must be collected in full.
        let refs = collect_env_references(
            b"registry=${REVIEW_REGISTRY.URL}\nother=${OPT.VAR?}\nbunfig=\"$DOTTED.REG/\"\n",
        );
        assert!(refs.contains("REVIEW_REGISTRY.URL"));
        assert!(refs.contains("OPT.VAR"));
        assert!(refs.contains("DOTTED.REG"));
        // Decoded bunfig strings starting with `$` must collect the full name (including `/`).
        let bunfig_refs = collect_bunfig_string_env_refs(&[
            "$REVIEW_REGISTRY/URL".to_owned(),
            "$SLASHED/NAME/".to_owned(),
        ]);
        assert!(bunfig_refs.contains("REVIEW_REGISTRY/URL"));
        assert!(bunfig_refs.contains("SLASHED/NAME"));

        // Indirect registry override env vars must hash their expanded target values.
        for key in [
            "BUN_CONFIG_REGISTRY",
            "NPM_CONFIG_REGISTRY",
            "npm_config_registry",
        ] {
            let mut env_map = BTreeMap::new();
            env_map.insert(key.to_owned(), "$REVIEW_REGISTRY/URL".to_owned());
            let h1 = bunx_cache_hash_with("tool", "latest", &[], &env_map, |k| match k {
                "REVIEW_REGISTRY/URL" => Some("http://127.0.0.1:1111".to_owned()),
                other if other == key => Some("$REVIEW_REGISTRY/URL".to_owned()),
                _ => None,
            });
            let h2 = bunx_cache_hash_with("tool", "latest", &[], &env_map, |k| match k {
                "REVIEW_REGISTRY/URL" => Some("http://127.0.0.1:2222".to_owned()),
                other if other == key => Some("$REVIEW_REGISTRY/URL".to_owned()),
                _ => None,
            });
            assert_ne!(h1, h2);
        }

        // Specifier validation rejects path traversal and invalid package names.
        assert!(split_spec("../fixture-tool").is_err());
        assert!(split_spec("./fixture-tool").is_err());
        assert!(split_spec("/etc/passwd").is_err());
        assert!(split_spec("@scope/..").is_err());
        assert!(split_spec("@scope/a/b").is_err());
        assert_eq!(
            split_spec("@scope/tool@1.0.0").unwrap(),
            ("@scope/tool".to_owned(), "1.0.0".to_owned(), true)
        );
        assert_eq!(
            split_spec("review-cli").unwrap(),
            ("review-cli".to_owned(), "latest".to_owned(), false)
        );
        assert_eq!(
            split_spec("review-cli@latest").unwrap(),
            ("review-cli".to_owned(), "latest".to_owned(), true)
        );
        assert_eq!(
            split_spec("review-cli@2x").unwrap(),
            ("review-cli".to_owned(), "2x".to_owned(), true)
        );

        // Multi-bin selection prefers the bin matching the package name, while explicit -p requires an exact match.
        let bin_root = std::env::temp_dir().join(format!("bunx-bin-select-{}", std::process::id()));
        let _ = fs::remove_dir_all(&bin_root);
        fs::create_dir_all(&bin_root).unwrap();
        fs::write(bin_root.join("aaa.js"), "").unwrap();
        fs::write(bin_root.join("review-cli.js"), "").unwrap();
        let meta = json!({
            "name": "review-cli",
            "bin": { "aaa": "aaa.js", "review-cli": "review-cli.js" }
        });
        assert_eq!(
            package_binary(&meta, &bin_root, "review-cli", false).unwrap(),
            Some(bin_root.join("review-cli.js"))
        );
        assert_eq!(
            package_binary(&meta, &bin_root, "aaa", true).unwrap(),
            Some(bin_root.join("aaa.js"))
        );
        assert_eq!(
            package_binary(&meta, &bin_root, "missing", true).unwrap(),
            None
        );
        assert_eq!(
            package_binary(&meta, &bin_root, "other", false).unwrap(),
            Some(bin_root.join("aaa.js"))
        );
        let _ = fs::remove_dir_all(&bin_root);
    }

    #[cfg(unix)]
    #[test]
    fn read_only_bucket_with_stale_lock_returns_none_without_hanging() {
        use std::os::unix::fs::PermissionsExt as _;
        use std::sync::Arc;
        use std::sync::atomic::{AtomicBool, Ordering};

        let root = std::env::temp_dir().join(format!("bunx-ro-lock-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let bucket = root.join("bunx").join("bucket-a");
        let cache_leases = root.join(".bunx-leases");
        fs::create_dir_all(&bucket).unwrap();
        fs::create_dir_all(&cache_leases).unwrap();
        let prefixes = canonical_bucket_lock_prefixes(&bucket);
        assert_eq!(prefixes.dir, cache_leases);
        let lock_path = prefixes.dir.join(format!(
            "{}00000000000000000001-00000000000000000000000000000001",
            prefixes.lock
        ));
        let file = fs::File::create(&lock_path).unwrap();
        file.set_times(
            fs::FileTimes::new()
                .set_modified(SystemTime::now() - std::time::Duration::from_secs(60)),
        )
        .unwrap();
        drop(file);

        // 1. Read-only `.bunx-leases` with a stale canonical lock returns Ok(None) without hanging
        // for BOTH readers and writers, even when `bucket` itself is writable (no split-brain).
        fs::set_permissions(&cache_leases, fs::Permissions::from_mode(0o555)).unwrap();
        let ro_reader =
            try_lock_bucket_with_wait(&bucket, false, std::time::Duration::from_secs(5));
        let ro_writer = try_lock_bucket_with_wait(&bucket, true, std::time::Duration::from_secs(5));
        fs::set_permissions(&cache_leases, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(ro_reader.unwrap().is_none());
        assert!(ro_writer.unwrap().is_none());

        // 2. Read-only bucket with writable `.bunx-leases` acquires the single canonical lock
        // and excludes a writer even if the bucket becomes writable mid-flight.
        fs::set_permissions(&bucket, fs::Permissions::from_mode(0o555)).unwrap();
        let ro_guard = try_lock_bucket_with_wait(&bucket, false, std::time::Duration::from_secs(5))
            .expect("read-only bucket lock failed")
            .expect("expected canonical cache lock");

        fs::set_permissions(&bucket, fs::Permissions::from_mode(0o755)).unwrap();
        let writer_acquired = Arc::new(AtomicBool::new(false));
        let writer_flag = Arc::clone(&writer_acquired);
        let writer_bucket = bucket.clone();
        let writer = std::thread::spawn(move || {
            let guard =
                try_lock_bucket_with_wait(&writer_bucket, true, std::time::Duration::from_secs(5))
                    .expect("writer lock failed")
                    .expect("expected writer guard");
            writer_flag.store(true, Ordering::SeqCst);
            drop(guard);
        });
        std::thread::sleep(std::time::Duration::from_millis(60));
        assert!(
            !writer_acquired.load(Ordering::SeqCst),
            "writer must block while read-only-bucket reader holds the canonical lock"
        );
        drop(ro_guard);
        writer.join().unwrap();
        assert!(writer_acquired.load(Ordering::SeqCst));

        // 3. When `.bunx-leases` becomes read-only while a live canonical lock is held, a second
        // caller must wait until the live lock holder releases or expires rather than bypassing.
        let live_guard =
            try_lock_bucket_with_wait(&bucket, true, std::time::Duration::from_secs(5))
                .expect("live lock failed")
                .expect("expected live lock");
        fs::set_permissions(&cache_leases, fs::Permissions::from_mode(0o555)).unwrap();
        let blocked =
            try_lock_bucket_with_wait(&bucket, false, std::time::Duration::from_millis(80));
        fs::set_permissions(&cache_leases, fs::Permissions::from_mode(0o755)).unwrap();
        drop(live_guard);
        assert!(
            blocked.is_err(),
            "caller must not bypass a live canonical lock under temporary 0555 transition"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn unreadable_lease_marker_preserves_entry_and_blocks_pruning() {
        use std::os::unix::fs::PermissionsExt as _;

        let root =
            std::env::temp_dir().join(format!("bunx-unreadable-lease-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let bucket = root.join("bunx").join("bucket-a");
        let leases_dir = bucket.join(BUNX_LEASES_DIR);
        let cache_leases = root.join(".bunx-leases");
        fs::create_dir_all(&leases_dir).unwrap();
        fs::create_dir_all(&cache_leases).unwrap();

        // Atomic lease write publishes complete token via rename and leaves zero `.tmp-lease-*` files.
        let published = try_write_lease_in_dir(
            &leases_dir,
            "ready-0001--",
            BUNX_LEASE_TMP_PREFIX,
            b"tcp:1\n",
        )
        .expect("atomic lease write failed");
        assert_eq!(fs::read(&published).unwrap(), b"tcp:1\n");
        assert!(!fs::read_dir(&leases_dir).unwrap().flatten().any(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with(BUNX_LEASE_TMP_PREFIX)
        }));

        // An empty interrupted `.tmp-lease-*` file is ignored by live-lease checks and swept under lock.
        let stale_tmp_bucket = leases_dir.join(".tmp-lease-0000000000000001");
        let stale_tmp_cache = cache_leases.join(".tmp-lease-bucket-a-0000000000000002");
        let other_bucket_tmp = cache_leases.join(".tmp-lease-bucket-b-0000000000000003");
        fs::write(&stale_tmp_bucket, b"").unwrap();
        fs::write(&stale_tmp_cache, b"").unwrap();
        fs::write(&other_bucket_tmp, b"").unwrap();
        assert!(!dir_has_live_lease(&leases_dir, "ready-0002--"));

        // Mode 0000 unreadable marker is preserved conservatively and never unlinked by pruner.
        fs::set_permissions(&published, fs::Permissions::from_mode(0o000)).unwrap();
        let live = dir_has_live_lease(&leases_dir, "ready-0001--");
        sweep_dead_leases_locked(&bucket);
        let still_exists = published.exists();
        fs::set_permissions(&published, fs::Permissions::from_mode(0o644)).unwrap();

        assert!(live, "unreadable lease marker must be treated as live");
        assert!(
            still_exists,
            "unreadable lease marker must not be unlinked by pruner"
        );
        assert!(
            !stale_tmp_bucket.exists(),
            "interrupted temp lease in .leases must be swept"
        );
        assert!(
            !stale_tmp_cache.exists(),
            "interrupted temp lease in .bunx-leases must be swept"
        );
        assert!(
            other_bucket_tmp.exists(),
            "sweep must not remove another bucket's in-flight temp lease"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn lease_locations_stay_inside_cache_and_are_mount_independent() {
        let root = std::env::temp_dir().join(format!("bunx-lease-loc-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let bucket_a = root.join("cache-a").join("bunx").join("same-bucket");
        let bucket_b = root.join("cache-b").join("bunx").join("same-bucket");
        fs::create_dir_all(&bucket_a).unwrap();
        fs::create_dir_all(&bucket_b).unwrap();

        let locs_a = lease_locations(&bucket_a, "ready-0001");
        let locs_b = lease_locations(&bucket_b, "ready-0001");
        assert_eq!(locs_a.len(), 2);
        assert_eq!(locs_a[0].0, bucket_a.join(BUNX_LEASES_DIR));
        assert_eq!(locs_a[1].0, root.join("cache-a").join(".bunx-leases"));
        // Prefix depends only on bucket leaf + entry name so two mount points of the same cache match.
        assert_eq!(locs_a[1].1, "same-bucket--ready-0001--");
        assert_eq!(locs_a[1].1, locs_b[1].1);

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn stale_non_utf8_and_unreadable_lock_reclaim_preserves_mutual_exclusion() {
        use std::os::unix::fs::PermissionsExt as _;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{Arc, Barrier};

        for (label, bytes, mode) in [
            ("non-utf8", b"\xff\xfe\x00stale".as_slice(), 0o644u32),
            ("unreadable", b"marker:stale\n".as_slice(), 0o000u32),
        ] {
            let root =
                std::env::temp_dir().join(format!("bunx-lock-race-{label}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&root);
            let bucket = root.join("bunx").join("bucket");
            fs::create_dir_all(&bucket).unwrap();
            let prefixes = canonical_bucket_lock_prefixes(&bucket);
            fs::create_dir_all(&prefixes.dir).unwrap();
            let lock_path = prefixes.dir.join(format!(
                "{}00000000000000000001-00000000000000000000000000000001",
                prefixes.lock
            ));
            let choosing_path = prefixes.dir.join(format!(
                "{}00000000000000000000000000000001",
                prefixes.choosing
            ));
            for stale in [&lock_path, &choosing_path] {
                fs::write(stale, bytes).unwrap();
                let file = fs::File::open(stale).unwrap();
                file.set_times(
                    fs::FileTimes::new()
                        .set_modified(SystemTime::now() - std::time::Duration::from_secs(60)),
                )
                .unwrap();
                drop(file);
                fs::set_permissions(stale, fs::Permissions::from_mode(mode)).unwrap();
            }

            let contenders = 6usize;
            let barrier = Arc::new(Barrier::new(contenders));
            let active = Arc::new(AtomicUsize::new(0));
            let max_active = Arc::new(AtomicUsize::new(0));
            let completed = Arc::new(AtomicUsize::new(0));
            let mut handles = Vec::with_capacity(contenders);
            for _ in 0..contenders {
                let bucket = bucket.clone();
                let barrier = barrier.clone();
                let active = active.clone();
                let max_active = max_active.clone();
                let completed = completed.clone();
                handles.push(std::thread::spawn(move || {
                    barrier.wait();
                    let guard = try_lock_bucket_with_wait(
                        &bucket,
                        false,
                        std::time::Duration::from_secs(5),
                    )
                    .expect("lock acquire failed")
                    .expect("expected lock guard");
                    let now = active.fetch_add(1, Ordering::SeqCst) + 1;
                    max_active.fetch_max(now, Ordering::SeqCst);
                    std::thread::sleep(std::time::Duration::from_millis(25));
                    active.fetch_sub(1, Ordering::SeqCst);
                    drop(guard);
                    completed.fetch_add(1, Ordering::SeqCst);
                }));
            }
            for handle in handles {
                handle.join().unwrap();
            }
            for stale in [&lock_path, &choosing_path] {
                if stale.exists() {
                    let _ = fs::set_permissions(stale, fs::Permissions::from_mode(0o644));
                }
            }
            assert!(
                !lock_path.exists(),
                "{label}: stale ticket must be reclaimed"
            );
            assert!(
                !choosing_path.exists(),
                "{label}: stale choosing marker must be reclaimed"
            );
            let _ = fs::remove_dir_all(&root);

            assert_eq!(completed.load(Ordering::SeqCst), contenders, "{label}");
            assert_eq!(
                max_active.load(Ordering::SeqCst),
                1,
                "{label}: concurrent owners entered critical section"
            );
        }
    }

    #[test]
    fn bucket_lock_drop_preserves_peer_ticket_lock() {
        let root = std::env::temp_dir().join(format!("bunx-lock-drop-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let bucket = root.join("bunx").join("bucket");
        fs::create_dir_all(&bucket).unwrap();
        let prefixes = canonical_bucket_lock_prefixes(&bucket);

        let guard = try_lock_bucket_with_wait(&bucket, true, std::time::Duration::from_secs(5))
            .unwrap()
            .unwrap();
        let my_ticket = guard.lock_path.clone().expect("expected ticket path");
        assert!(my_ticket.is_file());
        let peer_ticket = prefixes.dir.join(format!(
            "{}00000000000000000002-ffffffffffffffffffffffffffffffff",
            prefixes.lock
        ));
        fs::write(&peer_ticket, b"marker:newer-owner\n").unwrap();
        drop(guard);
        assert!(!my_ticket.exists());
        assert_eq!(
            fs::read(&peer_ticket).unwrap(),
            b"marker:newer-owner\n",
            "dropping a guard must only remove its own unique ticket"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
