//! Shared `bun x` bucket locking and cache-entry lease coordination.
//!
//! Included by both `bunwasm-runtime` (`bun x`) and `bunwasm-pm` (`bun pm cache rm`)
//! so cache eviction, refresh pruning, and cache clearing coordinate on the same
//! canonical Bakery locks and live-lease markers.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use crate::host;

pub(crate) const BUNX_ENTRY_PREFIX: &str = "ready-";
pub(crate) const BUNX_LEASES_DIR: &str = ".leases";
pub(crate) const BUNX_LEASE_ID_PREFIX: &str = "bunx-lease-";
pub(crate) const BUNX_LEASE_TMP_PREFIX: &str = ".tmp-lease-";
pub(crate) const BUCKET_LOCK_STALE_SECS: u64 = 10;
pub(crate) const BUCKET_LOCK_WAIT_SECS: u64 = 30;

type Result<T> = std::result::Result<T, String>;

#[derive(Debug)]
pub(crate) struct BucketLock {
    pub(crate) choosing_path: Option<PathBuf>,
    pub(crate) lock_path: Option<PathBuf>,
    pub(crate) listener: Option<i32>,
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

pub(crate) enum LeaseHandle {
    Abstract(String),
    Tcp(u16),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LeaseStatus {
    Live,
    Dead,
    Missing,
}

pub(crate) struct BakeryPrefixes {
    pub(crate) dir: PathBuf,
    pub(crate) choosing: String,
    pub(crate) lock: String,
    pub(crate) tmp: String,
}

fn is_read_only_error(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::PermissionDenied | io::ErrorKind::ReadOnlyFilesystem
    )
}

pub(crate) fn lock_file_is_stale(lock_path: &Path) -> bool {
    let age_secs = fs::metadata(lock_path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|mtime| SystemTime::now().duration_since(mtime).ok())
        .map_or(0, |age| age.as_secs());
    age_secs >= BUCKET_LOCK_STALE_SECS
}

pub(crate) fn open_lease_listener() -> Option<(i32, LeaseHandle)> {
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
    if !host::provided(6) || !host::provided(5) {
        return true;
    }
    // Probe liveness by attempting to bind the same loopback port: a successful bind
    // proves the OS kernel closed the owner's listener, whereas EADDRINUSE, EMFILE,
    // EACCES, or any transient host error returns < 0 and preserves the live entry.
    let probe = host::listen("127.0.0.1", i32::from(port));
    if probe >= 0 {
        let _ = host::close(probe);
        return false;
    }
    true
}

pub(crate) fn lease_token_is_alive(text: &str) -> Option<bool> {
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

pub(crate) fn check_bucket_lock_file(path: &Path) -> LeaseStatus {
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
        Err(err) if err.kind() == io::ErrorKind::NotFound => LeaseStatus::Missing,
        Err(_) if lock_file_is_stale(path) => LeaseStatus::Dead,
        Err(_) => LeaseStatus::Live,
    }
}

pub(crate) fn check_lease_file(path: &Path) -> LeaseStatus {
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
        Err(err) if err.kind() == io::ErrorKind::NotFound => LeaseStatus::Missing,
        Err(_) => LeaseStatus::Live,
    }
}

pub(crate) fn cache_fallback_leases_dir(bucket: &Path) -> Option<PathBuf> {
    let parent = bucket.parent()?;
    if parent.file_name().and_then(|n| n.to_str()) != Some("bunx") {
        return None;
    }
    Some(parent.parent()?.join(".bunx-leases"))
}

pub(crate) fn canonical_bucket_lock_prefixes(bucket: &Path) -> BakeryPrefixes {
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

fn max_bakery_generation(dir: &Path, lock_prefix: &str) -> io::Result<u64> {
    let mut max_gen = 0u64;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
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
    let entries = match fs::read_dir(&prefixes.dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return false,
        Err(_) => return true,
    };
    for entry in entries {
        let Ok(entry) = entry else {
            return true;
        };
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

fn write_atomic_lock_file(tmp_path: &Path, dest_path: &Path, payload: &[u8]) -> io::Result<()> {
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

pub(crate) fn snapshot_other_choosing(
    prefixes: &BakeryPrefixes,
    my_choosing: &str,
) -> Result<Vec<String>> {
    let entries = fs::read_dir(&prefixes.dir).map_err(|e| e.to_string())?;
    let mut choosing = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if name.starts_with(&prefixes.choosing) && name != my_choosing {
            choosing.push(name);
        }
    }
    Ok(choosing)
}

fn has_live_earlier_ticket(
    prefixes: &BakeryPrefixes,
    my_ticket: (u64, &str),
    my_lock_name: &str,
) -> Result<bool> {
    let entries = fs::read_dir(&prefixes.dir).map_err(|e| e.to_string())?;
    let mut blocked = false;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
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

pub(crate) fn try_lock_bucket(bucket: &Path, create_bucket: bool) -> Result<Option<BucketLock>> {
    try_lock_bucket_with_wait(
        bucket,
        create_bucket,
        Duration::from_secs(BUCKET_LOCK_WAIT_SECS),
    )
}

pub(crate) fn try_lock_bucket_with_wait(
    bucket: &Path,
    create_bucket: bool,
    wait: Duration,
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
        if is_read_only_error(&err) || err.kind() == io::ErrorKind::NotFound {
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
    let mut pending_choosing = snapshot_other_choosing(&prefixes, &choosing_name)?;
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

pub(crate) fn lease_locations(bucket: &Path, entry_name: &str) -> Vec<(PathBuf, String)> {
    let mut locations = vec![(bucket.join(BUNX_LEASES_DIR), format!("{entry_name}--"))];
    let Some(bucket_name) = bucket.file_name().and_then(|n| n.to_str()) else {
        return locations;
    };
    if let Some(cache_leases) = cache_fallback_leases_dir(bucket) {
        locations.push((cache_leases, format!("{bucket_name}--{entry_name}--")));
    }
    locations
}

pub(crate) fn leases_dir_writable(bucket: &Path) -> bool {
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

pub(crate) fn dir_has_live_lease(dir: &Path, prefix: &str) -> bool {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return false,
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

pub(crate) fn lease_tmp_prefix(bucket: &Path, dir: &Path) -> String {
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

pub(crate) fn sweep_stale_temp_locks(prefixes: &BakeryPrefixes) {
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
        if matches!(check_bucket_lock_file(&path), LeaseStatus::Dead) {
            let _ = fs::remove_file(path);
        }
    }
}

pub(crate) fn sweep_dead_leases_locked(bucket: &Path) {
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

pub(crate) fn has_active_lease_locked(bucket: &Path, entry_name: &str) -> bool {
    let mut live = false;
    for (dir, prefix) in lease_locations(bucket, entry_name) {
        if dir_has_live_lease(&dir, &prefix) {
            live = true;
        }
    }
    live
}

pub(crate) fn try_write_lease_in_dir(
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

fn remove_path_no_follow(path: &Path) -> io::Result<()> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };
    if meta.file_type().is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    }
}

fn clear_bunx_bucket(bucket: &Path) -> io::Result<()> {
    let _lock = try_lock_bucket(bucket, false)
        .map_err(io::Error::other)?
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("Could not lock bunx cache bucket {}", bucket.display()),
            )
        })?;
    sweep_dead_leases_locked(bucket);
    let mut kept_any = false;
    let mut other_entries = Vec::new();
    for entry in fs::read_dir(bucket)? {
        let entry = entry?;
        let Ok(name) = entry.file_name().into_string() else {
            other_entries.push(entry.path());
            continue;
        };
        if name == BUNX_LEASES_DIR {
            continue;
        }
        if name.starts_with(BUNX_ENTRY_PREFIX) {
            if has_active_lease_locked(bucket, &name) {
                kept_any = true;
            } else {
                remove_path_no_follow(&entry.path())?;
            }
            continue;
        }
        other_entries.push(entry.path());
    }
    if !kept_any {
        for path in other_entries {
            remove_path_no_follow(&path)?;
        }
    }
    let _ = fs::remove_dir(bucket.join(BUNX_LEASES_DIR));
    if !kept_any {
        let _ = fs::remove_dir(bucket);
    }
    Ok(())
}

fn clear_bunx_dir(bunx_dir: &Path) -> io::Result<()> {
    let entries = match fs::read_dir(bunx_dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };
    for entry in entries {
        let entry = entry?;
        let path = entry.path();
        let Ok(name) = entry.file_name().into_string() else {
            remove_path_no_follow(&path)?;
            continue;
        };
        if name.starts_with(".staging-") {
            if lock_file_is_stale(&path) {
                remove_path_no_follow(&path)?;
            }
            continue;
        }
        if entry.file_type()?.is_dir() {
            clear_bunx_bucket(&path)?;
        } else {
            remove_path_no_follow(&path)?;
        }
    }
    let _ = fs::remove_dir(bunx_dir);
    Ok(())
}

/// Clear a `bun install` cache directory while coordinating with active `bun x`
/// bucket locks and live leases so running `bun x` callers never lose their trees.
pub fn clear_cache_dir_preserving_live_bunx(cache_dir: &Path) -> io::Result<()> {
    let entries = match fs::read_dir(cache_dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };
    let mut has_bunx = false;
    for entry in entries {
        let entry = entry?;
        let Ok(name) = entry.file_name().into_string() else {
            remove_path_no_follow(&entry.path())?;
            continue;
        };
        if name == "bunx" && entry.file_type()?.is_dir() {
            has_bunx = true;
            continue;
        }
        if name == ".bunx-leases" {
            continue;
        }
        remove_path_no_follow(&entry.path())?;
    }
    if has_bunx {
        clear_bunx_dir(&cache_dir.join("bunx"))?;
    }
    let _ = fs::remove_dir(cache_dir.join(".bunx-leases"));
    Ok(())
}
