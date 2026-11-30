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
pub(crate) const BUNX_STAGING_PREFIX: &str = ".staging-";
pub(crate) const BUNX_STAGING_LEASE_PREFIX: &str = ".staging-lease-";
pub(crate) const BUNX_STAGING_TMP_PREFIX: &str = ".tmp-staging-lease-";
pub(crate) const BUCKET_LOCK_STALE_SECS: u64 = 10;
pub(crate) const BUCKET_LOCK_WAIT_SECS: u64 = 30;

type Result<T> = std::result::Result<T, String>;

#[derive(Debug)]
pub(crate) struct BucketLock {
    pub(crate) choosing_path: Option<PathBuf>,
    pub(crate) lock_path: Option<PathBuf>,
    pub(crate) listener: Option<i32>,
}

pub(crate) fn remove_empty_cache_leases_dir(path: &Path) {
    if let Some(parent) = path.parent()
        && parent.file_name().and_then(|n| n.to_str()) == Some(".bunx-leases")
    {
        let _ = fs::remove_dir(parent);
    }
}

impl Drop for BucketLock {
    fn drop(&mut self) {
        // Remove our unique choosing/ticket files while the liveness listener is still open.
        let mut lock_dir_file = None;
        if let Some(choosing_path) = self.choosing_path.take() {
            let _ = fs::remove_file(&choosing_path);
            lock_dir_file = Some(choosing_path);
        }
        if let Some(lock_path) = self.lock_path.take() {
            let _ = fs::remove_file(&lock_path);
            lock_dir_file = Some(lock_path);
        }
        if let Some(listener) = self.listener.take() {
            let _ = host::close(listener);
        }
        if let Some(path) = lock_dir_file {
            remove_empty_cache_leases_dir(&path);
        }
    }
}

#[derive(Debug)]
pub(crate) struct StagingLease {
    staging_path: PathBuf,
    lease_path: PathBuf,
    listener: Option<i32>,
}

impl Drop for StagingLease {
    fn drop(&mut self) {
        // Remove any unpublished staging tree while the staging lease and listener
        // remain live so concurrent `bun pm cache rm` never races with cleanup.
        if self.staging_path.exists() {
            let _ = fs::remove_dir_all(&self.staging_path);
        }
        let _ = fs::remove_file(&self.lease_path);
        if let Some(listener) = self.listener.take() {
            let _ = host::close(listener);
        }
        remove_empty_cache_leases_dir(&self.lease_path);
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

pub(crate) fn canonical_cache_lock_prefixes(cache_dir: &Path) -> BakeryPrefixes {
    BakeryPrefixes {
        dir: cache_dir.join(".bunx-leases"),
        choosing: ".choosing-cache-root--".to_owned(),
        lock: ".lock-cache-root--".to_owned(),
        tmp: ".tmp-lock-cache-root--".to_owned(),
    }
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

fn collect_dir_entries(dir: &Path) -> io::Result<Vec<fs::DirEntry>> {
    let mut entries = Vec::new();
    for entry in fs::read_dir(dir)? {
        entries.push(entry?);
    }
    Ok(entries)
}

pub(crate) fn retry_existing_dir_read<T, F>(dir: &Path, mut read_once: F) -> io::Result<T>
where
    F: FnMut(&Path) -> io::Result<T>,
{
    for attempt in 0..64 {
        match read_once(dir) {
            Ok(value) => return Ok(value),
            Err(err) if err.kind() == io::ErrorKind::NotFound && dir.is_dir() => {
                if attempt < 63 {
                    host::idle(1);
                    continue;
                }
                return Err(io::Error::new(
                    io::ErrorKind::Interrupted,
                    format!(
                        "Directory scan in {} remained inconclusive after retries: {err}",
                        dir.display()
                    ),
                ));
            }
            Err(err) => return Err(err),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::Interrupted,
        format!("Directory scan in {} remained inconclusive", dir.display()),
    ))
}

/// Read all directory entries, retrying when a WASI preview1 `fd_readdir` host
/// (such as Wasmtime 39 `p1::fd_readdir` calling `metadata_hash_at` per entry)
/// aborts with `ENOENT` because a concurrent peer unlinked a sibling lock/lease
/// file mid-scan while `dir` itself still exists.
///
/// If retries are exhausted while `dir` still exists, returns `ErrorKind::Interrupted`
/// instead of `ErrorKind::NotFound` so lease/lock callers fail closed and never treat
/// an inconclusive scan as proof that a lease directory is absent.
fn read_dir_entries_retrying(dir: &Path) -> io::Result<Vec<fs::DirEntry>> {
    retry_existing_dir_read(dir, collect_dir_entries)
}

fn max_bakery_generation(dir: &Path, lock_prefix: &str) -> io::Result<u64> {
    let mut max_gen = 0u64;
    for entry in read_dir_entries_retrying(dir)? {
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
    let entries = match read_dir_entries_retrying(&prefixes.dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return false,
        Err(_) => return true,
    };
    for entry in entries {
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
    let entries = read_dir_entries_retrying(&prefixes.dir).map_err(|e| e.to_string())?;
    let mut choosing = Vec::new();
    for entry in entries {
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
    let entries = read_dir_entries_retrying(&prefixes.dir).map_err(|e| e.to_string())?;
    let mut blocked = false;
    for entry in entries {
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

fn is_retryable_dir_race(dir: &Path, err: &io::Error) -> bool {
    match err.kind() {
        io::ErrorKind::NotFound => true,
        io::ErrorKind::AlreadyExists => !dir.exists() || dir.is_dir(),
        _ => false,
    }
}

fn retry_not_found(attempts: &mut u32, deadline: SystemTime) -> bool {
    if SystemTime::now() >= deadline {
        return false;
    }
    *attempts = attempts.saturating_add(1);
    if *attempts > 1 {
        host::idle(1);
    }
    true
}

fn create_choosing_file(
    prefixes: &BakeryPrefixes,
    create_dir: bool,
    tmp_path: &Path,
    choosing_path: &Path,
    payload: &[u8],
    deadline: SystemTime,
) -> Result<bool> {
    let mut attempts = 0u32;
    loop {
        if create_dir && let Err(err) = fs::create_dir_all(&prefixes.dir) {
            if is_read_only_error(&err) {
                return Ok(false);
            }
            if is_retryable_dir_race(&prefixes.dir, &err)
                && retry_not_found(&mut attempts, deadline)
            {
                continue;
            }
            return Err(err.to_string());
        }
        match read_dir_entries_retrying(&prefixes.dir) {
            Ok(_) => {}
            Err(err)
                if err.kind() == io::ErrorKind::NotFound
                    && create_dir
                    && retry_not_found(&mut attempts, deadline) =>
            {
                continue;
            }
            Err(_) => return Ok(false),
        }
        match write_atomic_lock_file(tmp_path, choosing_path, payload) {
            Ok(()) => return Ok(true),
            Err(err)
                if err.kind() == io::ErrorKind::NotFound
                    && create_dir
                    && retry_not_found(&mut attempts, deadline) =>
            {
                continue;
            }
            Err(err) if is_read_only_error(&err) || err.kind() == io::ErrorKind::NotFound => {
                wait_while_read_only_lock_live(prefixes, deadline)?;
                return Ok(false);
            }
            Err(err) => return Err(err.to_string()),
        }
    }
}

fn try_lock_prefixes(
    prefixes: &BakeryPrefixes,
    target: &Path,
    create_dir: bool,
    wait: Duration,
) -> Result<Option<BucketLock>> {
    let deadline = SystemTime::now() + wait;
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|e| e.to_string())?;
    let id = format!("{:032x}", u128::from_le_bytes(random));
    let (listener, payload) = open_lock_payload(target, &id)?;
    let mut guard = BucketLock {
        choosing_path: None,
        lock_path: None,
        listener,
    };
    let tmp_path = prefixes.dir.join(format!("{}{id}", prefixes.tmp));
    let choosing_name = format!("{}{id}", prefixes.choosing);
    let choosing_path = prefixes.dir.join(&choosing_name);
    if !create_choosing_file(
        prefixes,
        create_dir,
        &tmp_path,
        &choosing_path,
        payload.as_bytes(),
        deadline,
    )? {
        drop(guard);
        return Ok(None);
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
            wait_while_read_only_lock_live(prefixes, deadline)?;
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
    let mut pending_choosing = snapshot_other_choosing(prefixes, &choosing_name)?;
    loop {
        drain_initial_choosing(&prefixes.dir, &mut pending_choosing);
        let blocked = has_live_earlier_ticket(prefixes, (my_gen, &id), &my_lock_name)?;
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

pub(crate) fn try_lock_cache(cache_dir: &Path) -> Result<Option<BucketLock>> {
    if !cache_dir.is_dir() {
        return Ok(None);
    }
    let prefixes = canonical_cache_lock_prefixes(cache_dir);
    try_lock_prefixes(
        &prefixes,
        cache_dir,
        true,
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
    try_lock_prefixes(&prefixes, bucket, create_dir, wait)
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
    if ensure_dir_all_retrying(&leases_dir).is_err()
        || read_dir_entries_retrying(&leases_dir).is_err()
    {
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
    let entries = match read_dir_entries_retrying(dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return false,
        Err(_) => return true,
    };
    let mut live = false;
    for entry in entries {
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
    let Ok(entries) = read_dir_entries_retrying(dir) else {
        return;
    };
    for entry in entries {
        let Ok(file_name) = entry.file_name().into_string() else {
            continue;
        };
        if file_name.starts_with(tmp_prefix) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

pub(crate) fn sweep_stale_temp_locks(prefixes: &BakeryPrefixes) {
    let Ok(entries) = read_dir_entries_retrying(&prefixes.dir) else {
        return;
    };
    for entry in entries {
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
    if ensure_dir_all_retrying(dir).is_err() || read_dir_entries_retrying(dir).is_err() {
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

fn ensure_dir_all_retrying(dir: &Path) -> Result<()> {
    let deadline = SystemTime::now() + Duration::from_secs(BUCKET_LOCK_WAIT_SECS);
    let mut attempts = 0u32;
    loop {
        match fs::create_dir_all(dir) {
            Ok(()) => return Ok(()),
            Err(err)
                if is_retryable_dir_race(dir, &err) && retry_not_found(&mut attempts, deadline) =>
            {
                continue;
            }
            Err(err) => return Err(err.to_string()),
        }
    }
}

fn write_staging_lease_file(
    leases_dir: &Path,
    tmp_path: &Path,
    lease_path: &Path,
    payload: &[u8],
) -> Result<()> {
    let deadline = SystemTime::now() + Duration::from_secs(BUCKET_LOCK_WAIT_SECS);
    let mut attempts = 0u32;
    loop {
        ensure_dir_all_retrying(leases_dir)?;
        match write_atomic_lock_file(tmp_path, lease_path, payload) {
            Ok(()) => return Ok(()),
            Err(err)
                if err.kind() == io::ErrorKind::NotFound
                    && retry_not_found(&mut attempts, deadline) =>
            {
                continue;
            }
            Err(err) => return Err(err.to_string()),
        }
    }
}

fn create_staging_dir_with_retry(bunx_dir: &Path, staging_path: &Path) -> Result<()> {
    let deadline = SystemTime::now() + Duration::from_secs(BUCKET_LOCK_WAIT_SECS);
    let mut attempts = 0u32;
    loop {
        ensure_dir_all_retrying(bunx_dir)?;
        match fs::create_dir(staging_path) {
            Ok(()) => return Ok(()),
            Err(err)
                if err.kind() == io::ErrorKind::NotFound
                    && retry_not_found(&mut attempts, deadline) =>
            {
                continue;
            }
            Err(err) => return Err(err.to_string()),
        }
    }
}

pub(crate) fn create_leased_staging_dir(
    cache_root: &Path,
    bunx_dir: &Path,
) -> Result<(PathBuf, StagingLease)> {
    fs::create_dir_all(cache_root).map_err(|e| e.to_string())?;
    let _cache_lock = try_lock_cache(cache_root)?;
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|e| e.to_string())?;
    let id = format!("{:032x}", u128::from_le_bytes(random));
    let staging_name = format!("{BUNX_STAGING_PREFIX}{id}");
    let staging_path = bunx_dir.join(&staging_name);
    let leases_dir = cache_root.join(".bunx-leases");
    let tmp_path = leases_dir.join(format!("{BUNX_STAGING_TMP_PREFIX}{id}"));
    let lease_path = leases_dir.join(format!("{BUNX_STAGING_LEASE_PREFIX}{staging_name}"));
    let (listener, payload) = open_lock_payload(bunx_dir, &id)?;
    if let Err(err) =
        write_staging_lease_file(&leases_dir, &tmp_path, &lease_path, payload.as_bytes())
    {
        if let Some(listener) = listener {
            let _ = host::close(listener);
        }
        return Err(err);
    }
    let lease = StagingLease {
        staging_path: staging_path.clone(),
        lease_path,
        listener,
    };
    create_staging_dir_with_retry(bunx_dir, &staging_path)?;
    Ok((staging_path, lease))
}

fn remove_path_no_follow(path: &Path) -> io::Result<()> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };
    let result = if meta.file_type().is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    };
    match result {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

fn clear_bunx_bucket(bucket: &Path) -> io::Result<()> {
    let Some(_lock) = try_lock_bucket(bucket, false).map_err(io::Error::other)? else {
        if !bucket.exists() {
            return Ok(());
        }
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("Could not lock bunx cache bucket {}", bucket.display()),
        ));
    };
    sweep_dead_leases_locked(bucket);
    let entries = match read_dir_entries_retrying(bucket) {
        Ok(entries) => entries,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };
    let mut kept_any = false;
    let mut other_entries = Vec::new();
    for entry in entries {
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

fn clear_staging_entry(cache_dir: &Path, name: &str, path: &Path) -> io::Result<()> {
    let lease_path = cache_dir
        .join(".bunx-leases")
        .join(format!("{BUNX_STAGING_LEASE_PREFIX}{name}"));
    match check_lease_file(&lease_path) {
        LeaseStatus::Live => Ok(()),
        LeaseStatus::Dead => {
            remove_path_no_follow(path)?;
            let _ = fs::remove_file(&lease_path);
            Ok(())
        }
        LeaseStatus::Missing => {
            if lock_file_is_stale(path) {
                remove_path_no_follow(path)?;
            }
            Ok(())
        }
    }
}

fn sweep_dead_staging_leases(leases_dir: &Path) {
    let Ok(entries) = read_dir_entries_retrying(leases_dir) else {
        return;
    };
    for entry in entries {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let path = entry.path();
        if name.starts_with(BUNX_STAGING_LEASE_PREFIX) {
            if matches!(check_lease_file(&path), LeaseStatus::Dead) {
                let _ = fs::remove_file(path);
            }
            continue;
        }
        if name.starts_with(BUNX_STAGING_TMP_PREFIX)
            && matches!(check_bucket_lock_file(&path), LeaseStatus::Dead)
        {
            let _ = fs::remove_file(path);
        }
    }
}

fn clear_bunx_dir(cache_dir: &Path, bunx_dir: &Path) -> io::Result<()> {
    let entries = match read_dir_entries_retrying(bunx_dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };
    for entry in entries {
        let path = entry.path();
        let Ok(name) = entry.file_name().into_string() else {
            remove_path_no_follow(&path)?;
            continue;
        };
        if name.starts_with(BUNX_STAGING_PREFIX) {
            clear_staging_entry(cache_dir, &name, &path)?;
            continue;
        }
        let file_type = match entry.file_type() {
            Ok(file_type) => file_type,
            Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
            Err(err) => return Err(err),
        };
        if file_type.is_dir() {
            clear_bunx_bucket(&path)?;
        } else {
            remove_path_no_follow(&path)?;
        }
    }
    let _ = fs::remove_dir(bunx_dir);
    Ok(())
}

fn has_live_staging_lease(leases_dir: &Path) -> bool {
    let entries = match read_dir_entries_retrying(leases_dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return false,
        Err(_) => return true,
    };
    for entry in entries {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let path = entry.path();
        if name.starts_with(BUNX_STAGING_LEASE_PREFIX)
            && matches!(check_lease_file(&path), LeaseStatus::Live)
        {
            return true;
        }
        if name.starts_with(BUNX_STAGING_TMP_PREFIX)
            && matches!(check_bucket_lock_file(&path), LeaseStatus::Live)
        {
            return true;
        }
    }
    false
}

fn clear_top_level_cache_entries(
    cache_dir: &Path,
    preserve_working_cache: bool,
) -> io::Result<bool> {
    let entries = match read_dir_entries_retrying(cache_dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(err),
    };
    let mut has_bunx = false;
    for entry in entries {
        let Ok(name) = entry.file_name().into_string() else {
            if !preserve_working_cache {
                remove_path_no_follow(&entry.path())?;
            }
            continue;
        };
        if name == "bunx" {
            let file_type = match entry.file_type() {
                Ok(file_type) => file_type,
                Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
                Err(err) => return Err(err),
            };
            if file_type.is_dir() {
                has_bunx = true;
                continue;
            }
        }
        if name == ".bunx-leases" || preserve_working_cache {
            continue;
        }
        remove_path_no_follow(&entry.path())?;
    }
    Ok(has_bunx)
}

fn path_absent_no_follow(path: &Path) -> bool {
    matches!(
        fs::symlink_metadata(path),
        Err(err) if err.kind() == io::ErrorKind::NotFound
    )
}

fn remove_path_no_follow_retrying(path: &Path) -> io::Result<bool> {
    for attempt in 0..64 {
        let meta = match fs::symlink_metadata(path) {
            Ok(meta) => meta,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(err) => return Err(err),
        };
        let result = if meta.file_type().is_dir() {
            fs::remove_dir_all(path)
        } else {
            fs::remove_file(path)
        };
        match result {
            Ok(()) => return Ok(true),
            Err(err) if err.kind() == io::ErrorKind::NotFound && path_absent_no_follow(path) => {
                return Ok(false);
            }
            Err(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::NotFound
                        | io::ErrorKind::DirectoryNotEmpty
                        | io::ErrorKind::Interrupted
                ) && attempt < 63 =>
            {
                host::idle(1);
                continue;
            }
            Err(err) => return Err(err),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::Interrupted,
        format!("Failed to delete {} after retries", path.display()),
    ))
}

pub struct LegacyTmpBunxOutcome {
    pub deleted: usize,
    pub dry_matches: Vec<String>,
    pub delete_errors: Vec<(String, io::Error)>,
}

/// Scan or remove legacy `.bunx-<uid>` / `bunx-<uid>-*` entries inside `tmp_dir`
/// safely when multiple `bun pm cache rm` callers share a `TMPDIR`.
/// Returns `Ok(None)` if `tmp_dir` does not exist. Per-entry deletion failures are
/// collected in `delete_errors` so remaining entries are still cleared.
pub fn clear_legacy_tmp_bunx_entries(
    tmp_dir: &Path,
    bunx_root_name: &[u8],
    prefix: &[u8],
    dry_run: bool,
) -> io::Result<Option<LegacyTmpBunxOutcome>> {
    let entries = match read_dir_entries_retrying(tmp_dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err),
    };
    let mut outcome = LegacyTmpBunxOutcome {
        deleted: 0,
        dry_matches: Vec::new(),
        delete_errors: Vec::new(),
    };
    for entry in entries {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let name_bytes = name.as_bytes();
        let is_bunx_root = name_bytes == bunx_root_name;
        if !is_bunx_root && !name_bytes.starts_with(prefix) {
            continue;
        }
        let path = entry.path();
        let packages = if is_bunx_root {
            match read_dir_entries_retrying(&path) {
                Ok(children) => children.len(),
                Err(err) if err.kind() == io::ErrorKind::NotFound => 0,
                Err(_) => 1,
            }
        } else {
            1
        };
        if dry_run {
            outcome.dry_matches.push(name);
            outcome.deleted += packages;
            continue;
        }
        match remove_path_no_follow_retrying(&path) {
            Ok(true) => outcome.deleted += packages,
            Ok(false) => {}
            Err(err) => outcome.delete_errors.push((name, err)),
        }
    }
    Ok(Some(outcome))
}

/// Clear a `bun install` cache directory while coordinating with active `bun x`
/// bucket locks, live ready-tree leases, and in-flight cold-install staging leases.
pub fn clear_cache_dir_preserving_live_bunx(cache_dir: &Path) -> io::Result<()> {
    if !cache_dir.is_dir() {
        return Ok(());
    }
    let cache_lock = try_lock_cache(cache_dir).map_err(io::Error::other)?;
    if cache_lock.is_none() {
        let entries = match read_dir_entries_retrying(cache_dir) {
            Ok(entries) => entries,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(err),
        };
        if entries.is_empty() {
            return Ok(());
        }
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("Could not lock bun install cache {}", cache_dir.display()),
        ));
    }
    let leases_dir = cache_dir.join(".bunx-leases");
    let staging_active = has_live_staging_lease(&leases_dir);
    let has_bunx = clear_top_level_cache_entries(cache_dir, staging_active)?;
    if has_bunx {
        clear_bunx_dir(cache_dir, &cache_dir.join("bunx"))?;
    }
    sweep_dead_staging_leases(&leases_dir);
    sweep_stale_temp_locks(&canonical_cache_lock_prefixes(cache_dir));
    drop(cache_lock);
    let _ = fs::remove_dir(leases_dir);
    Ok(())
}
