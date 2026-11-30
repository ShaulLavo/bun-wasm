//! WASI `bun_spawn` backend wired to Waffle / `runtime_proc` imports.

use core::cell::{Cell, RefCell};
use core::ffi::{CStr, c_char};
use std::collections::BTreeMap;

use bun_errno::SystemErrno;
use bun_io::pipe_reader::PosixBufferedReader;
use bun_spawn::process::{
    Argv, Envp, Exited, PosixSpawnOptions, PosixSpawnResult, PosixStdio, Process, Status,
    rusage_zeroed,
};
use bun_spawn::sync::{Options as SyncOptions, Result as SyncResult, Stdio as SyncStdio};
use bun_sys::{Fd, Maybe};
use serde_json::json;

use crate::host;

const EAGAIN_NEG: i32 = -6;
const MAX_PIPE_READ_BYTES: usize = 64 * 1024;

thread_local! {
    static WATCHED: RefCell<Vec<*mut Process>> = const { RefCell::new(Vec::new()) };
    static WATCHED_PIPES: RefCell<Vec<(*mut PosixBufferedReader, Fd)>> = const { RefCell::new(Vec::new()) };
    static DRAIN_FDS: RefCell<Vec<i32>> = const { RefCell::new(Vec::new()) };
    static PIPE_READ_PROGRESSED: Cell<bool> = const { Cell::new(false) };
}

pub fn has_pending() -> bool {
    WATCHED.with(|list| !list.borrow().is_empty())
        || WATCHED_PIPES.with(|list| !list.borrow().is_empty())
}

pub fn tick(blocking: bool) -> bool {
    let mut progressed = drain_discarded();
    progressed |= poll_watched_pipes();
    progressed |= poll_watched();
    if !progressed && blocking && has_pending() {
        let subs = build_poll_subscriptions();
        let _ = host::proc_poll(&subs, 25);
        progressed |= drain_discarded();
        progressed |= poll_watched_pipes();
        progressed |= poll_watched();
    }
    progressed
}

fn build_poll_subscriptions() -> Vec<u8> {
    let mut bytes = Vec::new();
    WATCHED_PIPES.with(|cell| {
        for &(_, fd) in cell.borrow().iter() {
            bytes.extend_from_slice(&0u32.to_le_bytes());
            bytes.extend_from_slice(&(fd.native() as u32).to_le_bytes());
            bytes.extend_from_slice(&0u64.to_le_bytes());
        }
    });
    DRAIN_FDS.with(|cell| {
        for &fd in cell.borrow().iter() {
            bytes.extend_from_slice(&0u32.to_le_bytes());
            bytes.extend_from_slice(&(fd as u32).to_le_bytes());
            bytes.extend_from_slice(&0u64.to_le_bytes());
        }
    });
    WATCHED.with(|cell| {
        for &proc_ptr in cell.borrow().iter() {
            // SAFETY: registered by `__bun_wasi_process_watch`; stays live until exit.
            let pid = unsafe { (*proc_ptr).pid };
            bytes.extend_from_slice(&2u32.to_le_bytes());
            bytes.extend_from_slice(&(pid as u32).to_le_bytes());
            bytes.extend_from_slice(&0u64.to_le_bytes());
        }
    });
    bytes
}

fn unwatch_pipe(reader: *mut PosixBufferedReader) {
    WATCHED_PIPES.with(|cell| {
        cell.borrow_mut().retain(|(r, _)| *r != reader);
    });
}

fn poll_watched_pipes() -> bool {
    let snapshot: Vec<(*mut PosixBufferedReader, Fd)> =
        WATCHED_PIPES.with(|cell| cell.borrow().clone());
    if snapshot.is_empty() {
        return false;
    }
    let mut progressed = false;
    for (reader, _fd) in snapshot {
        let still_watched =
            WATCHED_PIPES.with(|cell| cell.borrow().iter().any(|(r, _)| *r == reader));
        if !still_watched {
            continue;
        }
        // SAFETY: `reader` is still registered in `WATCHED_PIPES`, so it has not
        // been closed, unwatched, or dropped yet.
        if unsafe { (*reader).is_done() } {
            unwatch_pipe(reader);
            continue;
        }
        PIPE_READ_PROGRESSED.with(|flag| flag.set(false));
        // SAFETY: `reader` is live; `read` may invoke callbacks that unwatch it.
        unsafe { PosixBufferedReader::read(reader) };
        if PIPE_READ_PROGRESSED.with(Cell::get) {
            progressed = true;
        }
    }
    progressed
}

#[unsafe(no_mangle)]
pub fn __bun_wasi_pipe_read(fd: Fd, buf: &mut [u8]) -> bun_sys::Result<usize> {
    if buf.is_empty() {
        return Ok(0);
    }
    let want = buf.len().min(MAX_PIPE_READ_BYTES);
    match host::proc_read(fd.native(), want) {
        Ok(bytes) => {
            let len = bytes.len().min(buf.len());
            buf[..len].copy_from_slice(&bytes[..len]);
            PIPE_READ_PROGRESSED.with(|flag| flag.set(true));
            Ok(len)
        }
        Err(EAGAIN_NEG) => Err(bun_sys::Error::retry().with_fd(fd)),
        Err(code) => {
            PIPE_READ_PROGRESSED.with(|flag| flag.set(true));
            Err(wasi_neg_errno_to_sys(code).with_fd(fd))
        }
    }
}

#[unsafe(no_mangle)]
pub fn __bun_wasi_pipe_watch(reader: *mut PosixBufferedReader, fd: Fd) {
    WATCHED_PIPES.with(|cell| {
        let mut list = cell.borrow_mut();
        if let Some(entry) = list.iter_mut().find(|(r, _)| *r == reader) {
            entry.1 = fd;
            return;
        }
        list.push((reader, fd));
    });
}

#[unsafe(no_mangle)]
pub fn __bun_wasi_pipe_unwatch(reader: *mut PosixBufferedReader) {
    unwatch_pipe(reader);
}

#[unsafe(no_mangle)]
pub fn __bun_wasi_pipe_close(fd: Fd) {
    host::proc_close(fd.native());
}

fn drain_discarded() -> bool {
    let mut progressed = false;
    DRAIN_FDS.with(|cell| {
        let mut list = cell.borrow_mut();
        let mut i = 0;
        while i < list.len() {
            let fd = list[i];
            match host::proc_read(fd, 16 * 1024) {
                Ok(bytes) if bytes.is_empty() => {
                    host::proc_close(fd);
                    list.swap_remove(i);
                    progressed = true;
                }
                Ok(_) => {
                    progressed = true;
                }
                Err(EAGAIN_NEG) => i += 1,
                Err(_) => {
                    host::proc_close(fd);
                    list.swap_remove(i);
                    progressed = true;
                }
            }
        }
    });
    progressed
}

fn poll_watched() -> bool {
    let mut exited: Vec<(*mut Process, Status)> = Vec::new();
    WATCHED.with(|cell| {
        let mut list = cell.borrow_mut();
        let mut i = 0;
        while i < list.len() {
            let proc_ptr = list[i];
            // SAFETY: registered by `__bun_wasi_process_watch`; stays live until exit.
            let (pid, already_exited) = unsafe { ((*proc_ptr).pid, (*proc_ptr).has_exited()) };
            if already_exited {
                list.swap_remove(i);
                continue;
            }
            match host::proc_wait(pid) {
                Ok((kind, code)) => {
                    list.swap_remove(i);
                    exited.push((proc_ptr, status_from_wait(kind, code)));
                }
                Err(EAGAIN_NEG) => i += 1,
                Err(_) => {
                    list.swap_remove(i);
                    exited.push((proc_ptr, Status::Err(sys_err(SystemErrno::ECHILD))));
                }
            }
        }
    });
    let did_progress = !exited.is_empty();
    let rusage = rusage_zeroed();
    for (proc_ptr, status) in exited {
        // SAFETY: `proc_ptr` is live; exit handler consumes the completion.
        unsafe { (*proc_ptr).on_exit(status, &rusage) };
    }
    did_progress
}

#[unsafe(no_mangle)]
pub unsafe fn __bun_wasi_spawn_process(
    options: &PosixSpawnOptions,
    argv: Argv,
    envp: Envp,
) -> Result<bun_sys::Result<PosixSpawnResult>, bun_spawn::Error> {
    let argv_vec = unsafe { read_cstr_array(argv) };
    let Some(executable) = argv_vec.first().cloned() else {
        return Ok(Err(sys_err(SystemErrno::EINVAL)));
    };
    let mut env_map = unsafe { read_env_map(envp) };
    ensure_bin_on_path(&mut env_map);
    let cwd = resolve_cwd(&options.cwd);

    let mut fds = Vec::new();
    let mut to_close_after_spawn = Vec::new();
    let stdin_fd = setup_stdio(&options.stdin, 0, true, &mut fds, &mut to_close_after_spawn)?;
    let stdout_fd = setup_stdio(
        &options.stdout,
        1,
        false,
        &mut fds,
        &mut to_close_after_spawn,
    )?;
    let stderr_fd = setup_stdio(
        &options.stderr,
        2,
        false,
        &mut fds,
        &mut to_close_after_spawn,
    )?;

    let request = json!({
        "executable": executable,
        "argv": argv_vec,
        "cwd": cwd,
        "env": env_map,
        "job": -1,
        "fds": fds,
    });
    let pid = host::proc_spawn(request.to_string().as_bytes());
    for fd in to_close_after_spawn {
        host::proc_close(fd);
    }
    if pid < 0 {
        close_opt_fd(stdin_fd);
        close_opt_fd(stdout_fd);
        close_opt_fd(stderr_fd);
        return Ok(Err(wasi_neg_errno_to_sys(pid)));
    }
    Ok(Ok(PosixSpawnResult::from_wasi(
        pid, stdin_fd, stdout_fd, stderr_fd,
    )))
}

#[unsafe(no_mangle)]
pub fn __bun_wasi_process_watch(process: &mut Process) -> bun_sys::Result<()> {
    let ptr = core::ptr::from_mut(process);
    WATCHED.with(|cell| {
        let mut list = cell.borrow_mut();
        if !list.contains(&ptr) {
            list.push(ptr);
        }
    });
    Ok(())
}

#[unsafe(no_mangle)]
pub fn __bun_wasi_process_wait(process: &mut Process, sync_: bool) {
    if process.has_exited() {
        return;
    }
    loop {
        match host::proc_wait(process.pid) {
            Ok((kind, code)) => {
                let rusage = rusage_zeroed();
                process.on_exit(status_from_wait(kind, code), &rusage);
                return;
            }
            Err(EAGAIN_NEG) if sync_ => {
                let _ = host::proc_poll(&[], 25);
            }
            Err(EAGAIN_NEG) => return,
            Err(_) => {
                let rusage = rusage_zeroed();
                process.on_exit(Status::Err(sys_err(SystemErrno::ECHILD)), &rusage);
                return;
            }
        }
    }
}

#[unsafe(no_mangle)]
pub fn __bun_wasi_process_kill(process: &mut Process, signal: u8) -> Maybe<()> {
    let rc = host::proc_kill(process.pid, i32::from(signal));
    if rc < 0 {
        return Err(wasi_neg_errno_to_sys(rc));
    }
    Ok(())
}

#[unsafe(no_mangle)]
pub unsafe fn __bun_wasi_spawn_sync(
    options: &SyncOptions,
    argv: *const *const c_char,
    envp: *const *const c_char,
) -> Result<Maybe<SyncResult>, bun_spawn::Error> {
    let spawn_opts = PosixSpawnOptions {
        stdin: sync_stdio_to_posix(options.stdin),
        stdout: sync_stdio_to_posix(options.stdout),
        stderr: sync_stdio_to_posix(options.stderr),
        cwd: options.cwd.clone(),
        ..Default::default()
    };
    let spawned = match unsafe { __bun_wasi_spawn_process(&spawn_opts, argv, envp)? } {
        Ok(s) => s,
        Err(err) => return Ok(Err(err)),
    };
    let mut stdout_buf = Vec::new();
    let mut stderr_buf = Vec::new();
    let mut stdout_open = spawned.stdout.map(|fd| fd.native());
    let mut stderr_open = spawned.stderr.map(|fd| fd.native());
    let mut status: Option<Status> = None;

    while status.is_none() || stdout_open.is_some() || stderr_open.is_some() {
        let mut progressed = false;
        progressed |= drain_pipe(&mut stdout_open, &mut stdout_buf);
        progressed |= drain_pipe(&mut stderr_open, &mut stderr_buf);
        if status.is_none() {
            match host::proc_wait(spawned.pid) {
                Ok((kind, code)) => {
                    status = Some(status_from_wait(kind, code));
                    progressed = true;
                }
                Err(EAGAIN_NEG) => {}
                Err(_) => {
                    status = Some(Status::Err(sys_err(SystemErrno::ECHILD)));
                    progressed = true;
                }
            }
        }
        if !progressed {
            let _ = host::proc_poll(&[], 25);
        }
    }

    Ok(Ok(SyncResult {
        status: status.unwrap_or(Status::Running),
        stdout: stdout_buf,
        stderr: stderr_buf,
    }))
}

fn drain_pipe(open: &mut Option<i32>, out: &mut Vec<u8>) -> bool {
    let Some(fd) = *open else {
        return false;
    };
    let mut progressed = false;
    loop {
        match host::proc_read(fd, 16 * 1024) {
            Ok(bytes) if bytes.is_empty() => {
                host::proc_close(fd);
                *open = None;
                return true;
            }
            Ok(bytes) => {
                out.extend_from_slice(&bytes);
                progressed = true;
            }
            Err(EAGAIN_NEG) => return progressed,
            Err(_) => {
                host::proc_close(fd);
                *open = None;
                return true;
            }
        }
    }
}

fn sync_stdio_to_posix(stdio: SyncStdio) -> PosixStdio {
    match stdio {
        SyncStdio::Inherit => PosixStdio::Inherit,
        SyncStdio::Ignore => PosixStdio::Ignore,
        SyncStdio::Buffer => PosixStdio::Buffer,
        SyncStdio::Pipe(fd) => PosixStdio::Pipe(fd),
    }
}

fn setup_stdio(
    stdio: &PosixStdio,
    child_fd: i32,
    is_stdin: bool,
    fds: &mut Vec<serde_json::Value>,
    to_close: &mut Vec<i32>,
) -> Result<Option<Fd>, bun_spawn::Error> {
    match stdio {
        PosixStdio::Inherit => {
            fds.push(json!({ "child": child_fd, "parent": child_fd }));
            Ok(None)
        }
        PosixStdio::Ignore => {
            let (read_fd, write_fd) =
                host::proc_pipe().map_err(|_| bun_spawn::Error::Sys(SystemErrno::EMFILE))?;
            if is_stdin {
                // Ignored stdin: pass read end to child and close writer immediately so child reads EOF.
                host::proc_close(write_fd as i32);
                fds.push(json!({ "child": child_fd, "parent": read_fd as i32 }));
                to_close.push(read_fd as i32);
            } else {
                // Ignored output: pass write end to child and drain read end until EOF.
                fds.push(json!({ "child": child_fd, "parent": write_fd as i32 }));
                to_close.push(write_fd as i32);
                DRAIN_FDS.with(|cell| cell.borrow_mut().push(read_fd as i32));
            }
            Ok(None)
        }
        PosixStdio::Pipe(fd) => {
            fds.push(json!({ "child": child_fd, "parent": fd.native() }));
            Ok(None)
        }
        PosixStdio::Buffer => {
            let (read_fd, write_fd) =
                host::proc_pipe().map_err(|_| bun_spawn::Error::Sys(SystemErrno::EMFILE))?;
            let (parent_end, child_end) = if is_stdin {
                (write_fd as i32, read_fd as i32)
            } else {
                (read_fd as i32, write_fd as i32)
            };
            fds.push(json!({ "child": child_fd, "parent": child_end }));
            to_close.push(child_end);
            Ok(Some(Fd::from_native(parent_end)))
        }
        _ => Ok(None),
    }
}

fn ensure_bin_on_path(env: &mut BTreeMap<String, String>) {
    let entry = env.entry("PATH".to_owned()).or_default();
    if entry.split(':').any(|part| part == "/bin") {
        return;
    }
    if entry.is_empty() {
        *entry = "/bin".to_owned();
        return;
    }
    entry.push_str(":/bin");
}

fn close_opt_fd(fd: Option<Fd>) {
    if let Some(fd) = fd {
        host::proc_close(fd.native());
    }
}

fn sys_err(errno: SystemErrno) -> bun_sys::Error {
    bun_sys::Error::new(errno, bun_sys::Tag::posix_spawn)
}

fn status_from_wait(kind: u32, code: i32) -> Status {
    match kind {
        0 => Status::Exited(Exited {
            code: code.clamp(0, 255) as u8,
            signal: 0,
        }),
        1 => Status::Signaled(code.clamp(0, 255) as u8),
        _ => Status::Err(sys_err(SystemErrno::ENOENT)),
    }
}

fn wasi_neg_errno_to_sys(code: i32) -> bun_sys::Error {
    let errno = match -code {
        44 => SystemErrno::ENOENT,
        2 => SystemErrno::EACCES,
        6 => SystemErrno::EAGAIN,
        28 => SystemErrno::EINVAL,
        _ => SystemErrno::ENOSYS,
    };
    sys_err(errno)
}

fn resolve_cwd(raw: &[u8]) -> String {
    let base = if !raw.is_empty()
        && let Ok(s) = core::str::from_utf8(raw)
    {
        s.to_owned()
    } else {
        std::env::current_dir()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|_| "/".to_owned())
    };
    normalize_posix_path(&base)
}

fn normalize_posix_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    let mut prev_slash = false;
    for ch in path.chars() {
        if ch == '/' {
            if !prev_slash {
                out.push('/');
            }
            prev_slash = true;
            continue;
        }
        prev_slash = false;
        out.push(ch);
    }
    if out.len() > 1 && out.ends_with('/') {
        out.pop();
    }
    if out.is_empty() { "/".to_owned() } else { out }
}

unsafe fn read_cstr_array(ptr: *const *const c_char) -> Vec<String> {
    let mut out = Vec::new();
    if ptr.is_null() {
        return out;
    }
    let mut i = 0usize;
    loop {
        // SAFETY: caller provides a null-terminated array of NUL-terminated C strings.
        let elem = unsafe { *ptr.add(i) };
        if elem.is_null() {
            break;
        }
        let s = unsafe { CStr::from_ptr(elem) }
            .to_string_lossy()
            .into_owned();
        out.push(s);
        i += 1;
    }
    out
}

unsafe fn read_env_map(envp: *const *const c_char) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    if envp.is_null() {
        for (k, v) in std::env::vars() {
            map.insert(k, v);
        }
        return map;
    }
    for entry in unsafe { read_cstr_array(envp) } {
        if let Some((k, v)) = entry.split_once('=') {
            map.insert(k.to_owned(), v.to_owned());
        }
    }
    map
}
