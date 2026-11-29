//! `bun x` / `bunx` binary resolution and delegation of package installation to
//! `bun-pm.wasm` via `runtime_proc`.

use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, SystemTime};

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
    run_bun_install_with_cache(cwd, silent, config_path, None)
}

fn run_bun_install_with_cache(
    cwd: &Path,
    silent: bool,
    config_path: Option<&Path>,
    cache_dir: Option<&Path>,
) -> i32 {
    let (executable, argv0) = resolve_install_executable();
    let mut argv = vec![argv0, "install".to_owned()];
    if silent {
        argv.push("--silent".to_owned());
    }
    if let Some(config) = config_path {
        argv.push(format!("--config={}", config.to_string_lossy()));
    }
    let cwd_str = cwd.to_string_lossy().into_owned();
    let mut env: BTreeMap<String, String> = std::env::vars().collect();
    env.remove("BUN_OPTIONS");
    env.insert("PWD".to_owned(), cwd_str.clone());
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
    let (name, range) = split_spec(input)?;
    let cwd = std::env::current_dir().map_err(|e| e.to_string())?;
    let bin_name = if parsed.package.is_some() {
        parsed.binary.as_str()
    } else {
        name.rsplit('/').next().unwrap_or(&name)
    };
    if input == name
        && let Some(file) = find_local_bin(&cwd, &name, bin_name, parsed.package.is_some(), parser)?
    {
        return Ok((file.to_string_lossy().into_owned(), parsed.rest));
    }
    let destination = ensure_bunx_install(&cwd, &name, &range, bin_name, parsed.no_install)?;
    let base = destination.join("node_modules").join(&name);
    let meta = read_json(&base.join("package.json"), parser)?;
    let requested = parsed.package.as_ref().map(|_| bin_name);
    let file = package_binary(&meta, &base, requested)?
        .ok_or_else(|| format!("Could not determine executable for package {name}"))?;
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

fn split_spec(input: &str) -> Result<(String, String)> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err("Empty package specifier".into());
    }
    let search_from = usize::from(trimmed.starts_with('@'));
    let Some(offset) = trimmed[search_from..].find('@') else {
        return Ok((trimmed.to_owned(), "latest".to_owned()));
    };
    let at = search_from + offset;
    let name = &trimmed[..at];
    let range = trimmed[at + 1..].trim();
    if name.is_empty() {
        return Err(format!("Invalid package specifier: {input}"));
    }
    let version = if range.is_empty() { "latest" } else { range };
    Ok((name.to_owned(), version.to_owned()))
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
        let requested = explicit_package.then_some(bin_name);
        if let Some(file) = package_binary(&meta, &base, requested)? {
            return Ok(Some(file));
        }
    }
    Ok(None)
}

fn cache_dir(cwd: &Path) -> PathBuf {
    if let Ok(path) = std::env::var("BUN_INSTALL_CACHE_DIR")
        && !path.is_empty()
    {
        return cwd.join(path);
    }
    if let Ok(home) = std::env::var("HOME")
        && !home.is_empty()
    {
        return cwd.join(home).join(".bun/install/cache");
    }
    cwd.join(".bun/install/cache")
}

fn registry_key() -> String {
    for key in [
        "BUN_CONFIG_REGISTRY",
        "NPM_CONFIG_REGISTRY",
        "npm_config_registry",
    ] {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim().trim_end_matches('/');
            if !trimmed.is_empty() {
                return trimmed.to_owned();
            }
        }
    }
    DEFAULT_REGISTRY.to_owned()
}

fn bunx_cache_hash(name: &str, range: &str, bunfig: Option<&Path>, npmrc: Option<&Path>) -> String {
    let mut hasher = Sha256::new();
    hasher.update(registry_key().as_bytes());
    hasher.update(b"/");
    hasher.update(name.as_bytes());
    hasher.update(b"@");
    hasher.update(range.as_bytes());
    if let Some(path) = bunfig
        && let Ok(bytes) = fs::read(path)
    {
        hasher.update(b"\0bunfig\0");
        hasher.update(&bytes);
    }
    if let Some(path) = npmrc
        && let Ok(bytes) = fs::read(path)
    {
        hasher.update(b"\0npmrc\0");
        hasher.update(&bytes);
    }
    format!("{:x}", hasher.finalize())
}

fn ensure_bunx_install(
    cwd: &Path,
    name: &str,
    range: &str,
    bin_name: &str,
    no_install: bool,
) -> Result<PathBuf> {
    let bunfig = find_ancestor_file(cwd, "bunfig.toml");
    let npmrc = find_ancestor_file(cwd, ".npmrc");
    let hash = bunx_cache_hash(name, range, bunfig.as_deref(), npmrc.as_deref());
    let cache_root = cache_dir(cwd);
    let cache = cache_root.join("bunx");
    let destination = cache.join(hash);
    if is_bunx_ready(&destination, name) {
        return Ok(destination);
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
        &destination,
        &cache_root,
        name,
        range,
        bunfig.as_deref(),
        npmrc.as_deref(),
    );
    if staging.exists() {
        let _ = fs::remove_dir_all(&staging);
    }
    install_result?;
    Ok(destination)
}

const BUNX_LOCK_ATTEMPTS: usize = 200;
const BUNX_LOCK_WAIT: Duration = Duration::from_millis(10);
const BUNX_LOCK_STALE: Duration = Duration::from_secs(30);

struct PublishLock {
    path: PathBuf,
}

impl Drop for PublishLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

fn lock_path_for(destination: &Path) -> Result<PathBuf> {
    let parent = destination
        .parent()
        .ok_or_else(|| format!("bunx destination has no parent: {}", destination.display()))?;
    let name = destination
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| {
            format!(
                "bunx destination has no file name: {}",
                destination.display()
            )
        })?;
    Ok(parent.join(format!(".{name}.lock")))
}

fn is_lock_stale(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    let Ok(modified) = meta.modified() else {
        return false;
    };
    SystemTime::now()
        .duration_since(modified)
        .is_ok_and(|age| age >= BUNX_LOCK_STALE)
}

fn try_open_lock(path: &Path) -> Result<Option<PublishLock>> {
    match OpenOptions::new().write(true).create_new(true).open(path) {
        Ok(_) => Ok(Some(PublishLock {
            path: path.to_path_buf(),
        })),
        Err(err) if err.kind() == ErrorKind::AlreadyExists => Ok(None),
        Err(err) => Err(err.to_string()),
    }
}

fn acquire_publish_lock(destination: &Path, name: &str) -> Result<Option<PublishLock>> {
    let lock_path = lock_path_for(destination)?;
    for _ in 0..BUNX_LOCK_ATTEMPTS {
        if is_bunx_ready(destination, name) {
            return Ok(None);
        }
        if let Some(lock) = try_open_lock(&lock_path)? {
            return Ok(Some(lock));
        }
        if is_lock_stale(&lock_path) {
            let _ = fs::remove_file(&lock_path);
            continue;
        }
        std::thread::sleep(BUNX_LOCK_WAIT);
    }
    if is_bunx_ready(destination, name) {
        return Ok(None);
    }
    Err(format!(
        "Timed out waiting for bunx cache lock {}",
        lock_path.display()
    ))
}

fn move_corrupt_destination(destination: &Path) -> Result<Option<PathBuf>> {
    let parent = destination
        .parent()
        .ok_or_else(|| format!("bunx destination has no parent: {}", destination.display()))?;
    let mut random = [0u8; 8];
    getrandom::fill(&mut random).map_err(|e| e.to_string())?;
    let stale = parent.join(format!(".stale-{:x}", u64::from_le_bytes(random)));
    match fs::rename(destination, &stale) {
        Ok(()) => Ok(Some(stale)),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err.to_string()),
    }
}

fn publish_staging(staging: &Path, destination: &Path, name: &str) -> Result<()> {
    if is_bunx_ready(destination, name) {
        return Ok(());
    }
    let Some(lock) = acquire_publish_lock(destination, name)? else {
        return Ok(());
    };
    if is_bunx_ready(destination, name) {
        return Ok(());
    }
    let stale = match fs::rename(staging, destination) {
        Ok(()) => None,
        Err(_) => {
            let moved = move_corrupt_destination(destination)?;
            fs::rename(staging, destination).map_err(|e| e.to_string())?;
            moved
        }
    };
    drop(lock);
    if let Some(stale) = stale {
        let _ = fs::remove_dir_all(&stale);
    }
    Ok(())
}

fn install_into_staging(
    staging: &Path,
    destination: &Path,
    cache_root: &Path,
    name: &str,
    range: &str,
    bunfig: Option<&Path>,
    npmrc: Option<&Path>,
) -> Result<()> {
    let manifest = json!({ "dependencies": { name: range } }).to_string();
    fs::write(staging.join("package.json"), manifest).map_err(|e| e.to_string())?;
    let staged_npmrc = staging.join(".npmrc");
    if let Some(src_npmrc) = npmrc
        && let Ok(bytes) = fs::read(src_npmrc)
    {
        fs::write(&staged_npmrc, bytes).map_err(|e| e.to_string())?;
    }
    let code = run_bun_install_with_cache(staging, true, bunfig, Some(cache_root));
    let _ = fs::remove_file(&staged_npmrc);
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
    fs::write(staging.join(BUNX_READY_MARKER), b"").map_err(|e| e.to_string())?;
    publish_staging(staging, destination, name)
}

fn read_json(path: &Path, parser: &dyn Transpiler) -> Result<Value> {
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    let text = String::from_utf8(bytes).map_err(|e| e.to_string())?;
    let normalized = parser
        .transpile(&path.to_string_lossy(), &text, crate::Loader::Json)
        .unwrap_or(text);
    serde_json::from_str(&normalized).map_err(|e| format!("{}: {e}", path.display()))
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

fn package_binary(meta: &Value, base: &Path, requested: Option<&str>) -> Result<Option<PathBuf>> {
    let bins = binary_entries(meta, base)?;
    Ok(bins
        .iter()
        .find(|(bin, file)| requested.is_none_or(|name| bin == name) && base.join(file).is_file())
        .map(|(_, file)| base.join(file))
        .filter(|file| file.is_file()))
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
        fs::write(dir.join(BUNX_READY_MARKER), b"").unwrap();
    }

    #[test]
    fn publish_staging_preserves_concurrent_winner_and_replaces_corrupt_entry() {
        let root = std::env::temp_dir().join(format!("bunx-publish-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();

        // 1. Existing completed destination (concurrent winner) must never be deleted or overwritten.
        let dest = root.join("dest-ready");
        make_staged(&dest, "demo", "winner");
        let loser = root.join(".staging-loser");
        make_staged(&loser, "demo", "loser");
        publish_staging(&loser, &dest, "demo").unwrap();
        let kept = fs::read_to_string(dest.join("node_modules/demo/package.json")).unwrap();
        assert!(kept.contains("winner"));

        // 2. Corrupt/incomplete destination (missing package.json) is replaced cleanly.
        let corrupt = root.join("dest-corrupt");
        fs::create_dir_all(&corrupt).unwrap();
        fs::write(corrupt.join("package.json"), "{}").unwrap();
        let fresh = root.join(".staging-fresh");
        make_staged(&fresh, "demo", "fresh");
        publish_staging(&fresh, &corrupt, "demo").unwrap();
        let replaced = fs::read_to_string(corrupt.join("node_modules/demo/package.json")).unwrap();
        assert!(replaced.contains("fresh"));
        assert!(is_bunx_ready(&corrupt, "demo"));

        let _ = fs::remove_dir_all(&root);
    }

    fn watch_ready_entry(dest: &Path, done: &std::sync::atomic::AtomicBool) {
        let mut saw_ready = false;
        while !done.load(std::sync::atomic::Ordering::Acquire) {
            if !saw_ready && is_bunx_ready(dest, "demo") {
                saw_ready = true;
            }
            if !saw_ready {
                continue;
            }
            assert!(
                is_bunx_ready(dest, "demo"),
                "ready bunx entry disappeared during concurrent recovery"
            );
            let manifest = fs::read_to_string(dest.join("node_modules/demo/package.json"))
                .expect("ready bunx manifest unreadable during concurrent recovery");
            assert!(manifest.contains("publisher-"));
        }
    }

    fn run_corrupt_recovery_round(round_dir: &Path) {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::{Arc, Barrier};

        let dest = round_dir.join("entry");
        fs::create_dir_all(&dest).unwrap();
        fs::write(dest.join("package.json"), "{}").unwrap();

        let publishers = 4;
        let barrier = Arc::new(Barrier::new(publishers + 1));
        let done = Arc::new(AtomicBool::new(false));

        let reader_dest = dest.clone();
        let reader_barrier = Arc::clone(&barrier);
        let reader_done = Arc::clone(&done);
        let reader = std::thread::spawn(move || {
            reader_barrier.wait();
            watch_ready_entry(&reader_dest, &reader_done);
        });

        let mut handles = Vec::with_capacity(publishers);
        for id in 0..publishers {
            let staging = round_dir.join(format!(".staging-{id}"));
            make_staged(&staging, "demo", &format!("publisher-{id}"));
            let target = dest.clone();
            let start = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                start.wait();
                publish_staging(&staging, &target, "demo").unwrap();
                if staging.exists() {
                    let _ = fs::remove_dir_all(&staging);
                }
            }));
        }

        for handle in handles {
            handle.join().unwrap();
        }
        done.store(true, Ordering::Release);
        reader.join().unwrap();
        assert!(is_bunx_ready(&dest, "demo"));
        assert!(!lock_path_for(&dest).unwrap().exists());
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
}
