//! Preview1 and runtime_proc use the same effective descriptor namespace. The
//! process-owned streams are intercepted here; regular files opened through
//! preview1 can be inherited by spawned children, while directories stay private.
use anyhow::{Context, Result};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use wasmtime::{Caller, Func, Linker, Store, Val, ValType};

use super::descriptors::{Endpoint, descriptor_flag_error};
use super::{AGAIN, BADF, FAULT, INVAL};
use crate::Host;
use crate::guest::GuestMemory;
use wasmtime_wasi::WasiView as _;
use wasmtime_wasi::filesystem::{Descriptor, FilePerms, OpenMode};

const ALL_FILE_RIGHTS: u64 = (1u64 << 29) - 1;
const RIGHTS_SET_MODE: u64 = (1u64 << 32) | (1u64 << 33);
const ALL_DIR_RIGHTS: u64 = ALL_FILE_RIGHTS | RIGHTS_SET_MODE;
const RIGHT_READ: u64 = 1 << 1;
const RIGHT_SEEK: u64 = 1 << 2;
const RIGHT_TELL: u64 = 1 << 5;
const RIGHT_WRITE: u64 = 1 << 6;
const RIGHT_ALLOCATE: u64 = 1 << 8;
const RIGHT_PATH_CREATE_FILE: u64 = 1 << 10;
const RIGHT_PATH_OPEN: u64 = 1 << 13;
const RIGHT_READDIR: u64 = 1 << 14;
const RIGHT_PATH_FILESTAT_SET_SIZE: u64 = 1 << 19;
const RIGHT_FILESTAT_GET: u64 = 1 << 21;
const RIGHT_SET_SIZE: u64 = 1 << 22;

fn required_dir_fd_right(name: &str) -> u64 {
    match name {
        "fd_datasync" => 1 << 0,
        "fd_seek" => RIGHT_SEEK,
        "fd_fdstat_set_flags" => 1 << 3,
        "fd_sync" => 1 << 4,
        "fd_tell" => RIGHT_TELL,
        "fd_advise" => 1 << 7,
        "fd_allocate" => RIGHT_ALLOCATE,
        "fd_pread" => RIGHT_READ | RIGHT_SEEK,
        "fd_pwrite" => RIGHT_WRITE | RIGHT_SEEK,
        "fd_readdir" => RIGHT_READDIR,
        "fd_filestat_set_size" => RIGHT_SET_SIZE,
        "fd_filestat_set_times" => RIGHT_SET_TIMES,
        _ => 0,
    }
}
const RIGHT_SET_TIMES: u64 = 1 << 23;

fn file_descriptor_ptrs(caller: &mut Caller<'_, Host>) -> Vec<usize> {
    caller
        .data_mut()
        .wasi
        .ctx()
        .table
        .iter_mut()
        .filter_map(|entry| match entry.downcast_ref::<Descriptor>() {
            Some(Descriptor::File(file)) => Some(Arc::as_ptr(&file.file) as usize),
            _ => None,
        })
        .collect()
}

fn file_rights(perms: FilePerms, open_mode: OpenMode) -> u64 {
    let mut rights = ALL_FILE_RIGHTS;
    if !open_mode.contains(OpenMode::READ) {
        rights &= !(RIGHT_READ | RIGHT_READDIR);
    }
    if !open_mode.contains(OpenMode::WRITE) {
        rights &= !RIGHT_WRITE;
    }
    if !perms.contains(FilePerms::WRITE) {
        rights &= !(RIGHT_WRITE | RIGHT_SET_SIZE | RIGHT_SET_TIMES | RIGHT_ALLOCATE);
    }
    rights
}

/// Adopt the exact regular file handle that Wasmtime's `path_open` just opened into
/// `WasiP1Ctx`'s resource table, without re-resolving the pathname or reopening it.
fn adopt_opened_regular_file(
    caller: &mut Caller<'_, Host>,
    closing: &Delegated,
    opened: i32,
    existing: &[usize],
    rights_base: u64,
    rights_inheriting: u64,
    fdflags: i32,
) -> Result<Option<Arc<Endpoint>>> {
    let mut found = None;
    for entry in caller.data_mut().wasi.ctx().table.iter_mut() {
        let Some(Descriptor::File(file)) = entry.downcast_ref::<Descriptor>() else {
            continue;
        };
        let ptr = Arc::as_ptr(&file.file) as usize;
        if existing.contains(&ptr) {
            continue;
        }
        if !file.file.metadata().ok().is_some_and(|meta| meta.is_file()) {
            return Ok(None);
        }
        if found.is_some() {
            return Ok(None);
        }
        found = Some((Arc::clone(&file.file), file.perms, file.open_mode));
    }
    let Some((file, perms, open_mode)) = found else {
        return Ok(None);
    };
    let _ = call(closing, caller, &[opened])?;
    let std_file = match Arc::try_unwrap(file) {
        Ok(file) => file.into_std(),
        Err(arc) => match arc.try_clone() {
            Ok(cloned) => cloned.into_std(),
            Err(_) => return Ok(None),
        },
    };
    let available = file_rights(perms, open_mode);
    Ok(Some(Endpoint::file(
        std_file,
        available & rights_base,
        available & rights_inheriting,
        (fdflags as u16) & 0b11111,
        open_mode.contains(OpenMode::WRITE),
    )))
}

pub(crate) mod links;

/// Start sections run before instantiate returns, but already expose memory to imports.
pub(crate) fn memory(caller: &mut Caller<'_, Host>) -> Result<GuestMemory> {
    if let Some(memory) = &caller.data().memory {
        return Ok(memory.clone());
    }
    let memory = caller
        .get_export("memory")
        .and_then(GuestMemory::from_extern)
        .context("bun.wasm exports no memory")?;
    caller.data_mut().memory = Some(memory.clone());
    Ok(memory)
}

/// A host-to-host Func::call has no caller memory export. Re-enter a tiny
/// original Wasm adapter sharing the guest memory before invoking preview1.
struct Delegated {
    original: Func,
    /// The adapter over a private memory, and over a memory group's shared memory.
    module: wasmtime::Module,
    shared: wasmtime::Module,
    cached: std::sync::Mutex<Option<Func>>,
}
fn original(linker: &Linker<Host>, store: &mut Store<Host>, name: &str) -> Result<Delegated> {
    let original = linker
        .get(&mut *store, "wasi_snapshot_preview1", name)
        .with_context(|| format!("missing WASI {name}"))?
        .into_func()
        .with_context(|| format!("{name} is not a function"))?;
    fn section(wasm: &mut Vec<u8>, id: u8, bytes: &[u8]) {
        assert!(bytes.len() < 128);
        wasm.extend_from_slice(&[id, bytes.len() as u8]);
        wasm.extend_from_slice(bytes);
    }
    let count = original.ty(&*store).params().len() as u8;
    let mut wasm = b"\0asm\x01\0\0\0".to_vec();
    let mut signature = vec![1, 0x60, count];
    signature.extend(original.ty(&*store).params().map(|ty| match ty {
        ValType::I32 => 0x7f,
        ValType::I64 => 0x7e,
        _ => unreachable!("preview1 parameter"),
    }));
    signature.extend_from_slice(&[1, 0x7f]);
    section(&mut wasm, 1, &signature);
    let header = wasm.clone();
    // Private limits {min 0}; shared limits {min 0, max 65536 pages}.
    let module = |limits: &[u8]| -> Result<wasmtime::Module> {
        let mut wasm = header.clone();
        let mut imports = vec![2, 1, b't', 1, b'f', 0, 0, 1, b't', 1, b'm', 2];
        imports.extend_from_slice(limits);
        section(&mut wasm, 2, &imports);
        delegate_body(&mut wasm, count);
        wasmtime::Module::new(store.engine(), wasm)
    };
    Ok(Delegated {
        original,
        module: module(&[0, 0])?,
        shared: module(&[3, 0, 0x80, 0x80, 0x04])?,
        cached: std::sync::Mutex::new(None),
    })
}

/// The adapter's function, export and code sections after its imports.
fn delegate_body(wasm: &mut Vec<u8>, count: u8) {
    fn section(wasm: &mut Vec<u8>, id: u8, bytes: &[u8]) {
        assert!(bytes.len() < 128);
        wasm.extend_from_slice(&[id, bytes.len() as u8]);
        wasm.extend_from_slice(bytes);
    }
    section(wasm, 3, &[1, 0]);
    section(
        wasm,
        7,
        &[
            2, 6, b'm', b'e', b'm', b'o', b'r', b'y', 2, 0, 3, b'r', b'u', b'n', 0, 1,
        ],
    );
    let mut body = vec![0];
    for arg in 0..count {
        body.extend_from_slice(&[0x20, arg]);
    }
    body.extend_from_slice(&[0x10, 0, 0x0b]);
    let mut code = vec![1, body.len() as u8];
    code.extend(body);
    section(wasm, 10, &code);
}
fn call(delegate: &Delegated, caller: &mut Caller<'_, Host>, args: &[i32]) -> Result<i32> {
    let args: Vec<Val> = args.iter().map(|&arg| Val::I32(arg)).collect();
    call_values(delegate, caller, &args)
}
fn call_values(delegate: &Delegated, caller: &mut Caller<'_, Host>, args: &[Val]) -> Result<i32> {
    call_values_in(delegate, caller, args, None)
}
fn call_values_in(
    delegate: &Delegated,
    caller: &mut Caller<'_, Host>,
    args: &[Val],
    supplied_memory: Option<wasmtime::Memory>,
) -> Result<i32> {
    let function = {
        let mut cached = delegate.cached.lock().unwrap();
        if let Some(function) = *cached {
            function
        } else {
            let mut linker = Linker::new(caller.engine());
            linker.define(&mut *caller, "t", "f", delegate.original)?;
            let memory = match supplied_memory {
                Some(memory) => GuestMemory::Private(memory),
                None => memory(caller)?,
            };
            let module = if memory.is_shared() {
                &delegate.shared
            } else {
                &delegate.module
            };
            // SAFETY: the delegate instance lives in this caller's Store. A group member's Store
            // owner keeps the group backing alive past the Store (`Programs::instantiate`).
            let export = unsafe { memory.export_for_admission() };
            linker.define(&mut *caller, "t", "m", export)?;
            let instance = linker.instantiate(&mut *caller, module)?;
            let function = instance
                .get_func(&mut *caller, "run")
                .context("missing adapter")?;
            *cached = Some(function);
            function
        }
    };
    let mut result = [Val::I32(0)];
    function.call(caller, args, &mut result)?;
    Ok(result[0].unwrap_i32())
}

fn span(size: usize, ptr: i32, len: usize) -> Option<std::ops::Range<usize>> {
    let start = ptr as u32 as usize;
    let end = start.checked_add(len)?;
    (end <= size).then_some(start..end)
}

struct ParsedIovecs {
    iovecs: Vec<std::ops::Range<usize>>,
    output: std::ops::Range<usize>,
}

/// Validate and decode a preview1 iovec table together with its 4-byte output word.
fn read_iovecs(
    caller: &Caller<'_, Host>,
    memory: &GuestMemory,
    ptr: i32,
    count: i32,
    out: i32,
) -> Result<Result<ParsedIovecs, i32>> {
    let size = memory.len(caller);
    let Some(len) = (count as u32 as usize).checked_mul(8) else {
        return Ok(Err(-FAULT));
    };
    let (Some(input), Some(output)) = (span(size, ptr, len), span(size, out, 4)) else {
        return Ok(Err(-FAULT));
    };
    let table = memory.read(caller, input).context("iovec table")?;
    let mut iovecs = Vec::new();
    for iovec in table.as_chunks::<8>().0.iter() {
        let ptr = i32::from_le_bytes(iovec[..4].try_into().unwrap());
        let len = u32::from_le_bytes(iovec[4..].try_into().unwrap()) as usize;
        let Some(at) = span(size, ptr, len) else {
            return Ok(Err(-FAULT));
        };
        iovecs.push(at);
    }
    Ok(Ok(ParsedIovecs { iovecs, output }))
}

/// WASI fd_read/fd_write block, unlike their immediate runtime_proc variants.
/// Validate the complete iovec and output before doing any observable I/O.
fn io(
    caller: &mut Caller<'_, Host>,
    write: bool,
    fd: i32,
    ptr: i32,
    count: i32,
    out: i32,
) -> Result<i32> {
    let memory = memory(caller)?;
    let ParsedIovecs { iovecs, output } = match read_iovecs(&*caller, &memory, ptr, count, out)? {
        Ok(parsed) => parsed,
        Err(errno) => return Ok(errno),
    };
    let mut total = 0u32;
    for at in iovecs {
        if at.is_empty() {
            continue;
        }
        loop {
            caller.data().cancel.check()?;
            let result = if write {
                memory.view(&mut *caller, std::slice::from_ref(&at), |bytes, host| {
                    host.processes.write(fd, bytes[0])
                })
            } else {
                memory.fill(&mut *caller, at.clone(), |bytes, host| {
                    host.processes.read(fd, bytes)
                })
            }
            .context("validated iovec")?;
            if result == AGAIN && total == 0 {
                std::thread::sleep(std::time::Duration::from_millis(10));
                continue;
            }
            if result < 0 {
                if total == 0 {
                    return Ok(-result);
                }
                store_word(&memory, caller, output.start, total)?;
                return Ok(0);
            }
            total += result as u32;
            if result as usize != at.len() {
                store_word(&memory, caller, output.start, total)?;
                return Ok(0);
            }
            break;
        }
    }
    store_word(&memory, caller, output.start, total)?;
    Ok(0)
}

/// Whether two guest spans share a byte; an empty span overlaps nothing.
fn overlaps(a: &std::ops::Range<usize>, b: &std::ops::Range<usize>) -> bool {
    !a.is_empty() && !b.is_empty() && a.start < b.end && b.start < a.end
}

/// Store one little-endian word at an already validated guest offset.
fn store_word(
    memory: &GuestMemory,
    caller: &mut Caller<'_, Host>,
    at: usize,
    word: u32,
) -> Result<()> {
    memory
        .write(caller, at, &word.to_le_bytes())
        .context("validated output word")
}

/// Store one little-endian 64-bit word at an already validated guest offset.
fn store_u64(
    memory: &GuestMemory,
    caller: &mut Caller<'_, Host>,
    at: usize,
    word: u64,
) -> Result<()> {
    memory
        .write(caller, at, &word.to_le_bytes())
        .context("validated output u64")
}

fn patch_dir_rights(
    caller: &mut Caller<'_, Host>,
    out: i32,
    dir_base: Option<u64>,
    dir_inheriting: Option<u64>,
) -> Result<()> {
    let memory = memory(caller)?;
    let Some(at) = span(memory.len(&*caller), out, 24) else {
        return Ok(());
    };
    if memory.read(&*caller, at.start..at.start + 1).as_deref() != Some(&[3]) {
        return Ok(());
    }
    if let Some(base) = dir_base {
        let current = u64::from_le_bytes(
            memory
                .read(&*caller, at.start + 8..at.start + 16)
                .context("validated fdstat base")?
                .try_into()
                .unwrap(),
        );
        store_u64(&memory, caller, at.start + 8, current & base)?;
    }
    if let Some(inheriting) = dir_inheriting {
        store_u64(&memory, caller, at.start + 16, inheriting)?;
    }
    Ok(())
}

/// Positioned I/O (`fd_pread` / `fd_pwrite`) on a promoted or inherited regular file.
fn pio(
    caller: &mut Caller<'_, Host>,
    write: bool,
    fd: i32,
    ptr: i32,
    count: i32,
    offset: u64,
    out: i32,
) -> Result<i32> {
    let memory = memory(caller)?;
    let ParsedIovecs { iovecs, output } = match read_iovecs(&*caller, &memory, ptr, count, out)? {
        Ok(parsed) => parsed,
        Err(errno) => return Ok(errno),
    };
    let mut total = 0u32;
    let mut cursor = offset;
    for at in iovecs {
        if at.is_empty() {
            continue;
        }
        let result = if write {
            memory.view(&mut *caller, std::slice::from_ref(&at), |bytes, host| {
                host.processes.pwrite(fd, bytes[0], cursor)
            })
        } else {
            memory.fill(&mut *caller, at.clone(), |bytes, host| {
                host.processes.pread(fd, bytes, cursor)
            })
        }
        .context("validated iovec")?;
        if result < 0 {
            if total == 0 {
                return Ok(-result);
            }
            break;
        }
        total += result as u32;
        cursor = cursor.saturating_add(result as u64);
        if result as usize != at.len() {
            break;
        }
    }
    store_word(&memory, caller, output.start, total)?;
    Ok(0)
}

fn promoted_readdir(caller: &mut Caller<'_, Host>, fd: i32, args: &[Val]) -> Result<i32> {
    let memory = memory(caller)?;
    let size = memory.len(&*caller);
    let Some(buf_at) = span(
        size,
        args[1].unwrap_i32(),
        args[2].unwrap_i32() as u32 as usize,
    ) else {
        return Ok(-FAULT);
    };
    let Some(out_at) = span(size, args[4].unwrap_i32(), 4) else {
        return Ok(-FAULT);
    };
    let cookie = args[3].unwrap_i64() as u64;
    let mut scratch = vec![0u8; buf_at.len()];
    let written = match caller.data().processes.readdir(fd, &mut scratch, cookie) {
        Ok(written) => written,
        Err(error) => return Ok(-error),
    };
    memory
        .write(&mut *caller, buf_at.start, &scratch[..written])
        .context("validated readdir buffer")?;
    store_word(&memory, caller, out_at.start, written as u32)?;
    Ok(0)
}

/// Dispatch preview1 file-only descriptor calls for promoted/inherited regular files.
fn promoted_file_call(caller: &mut Caller<'_, Host>, name: &str, args: &[Val]) -> Result<i32> {
    let fd = args[0].unwrap_i32();
    match name {
        "fd_seek" => {
            let memory = memory(caller)?;
            let Some(out) = span(memory.len(&*caller), args[3].unwrap_i32(), 8) else {
                return Ok(-FAULT);
            };
            match caller
                .data()
                .processes
                .seek(fd, args[1].unwrap_i64(), args[2].unwrap_i32())
            {
                Ok(pos) => {
                    store_u64(&memory, caller, out.start, pos)?;
                    Ok(0)
                }
                Err(error) => Ok(-error),
            }
        }
        "fd_tell" => {
            let memory = memory(caller)?;
            let Some(out) = span(memory.len(&*caller), args[1].unwrap_i32(), 8) else {
                return Ok(-FAULT);
            };
            match caller.data().processes.tell(fd) {
                Ok(pos) => {
                    store_u64(&memory, caller, out.start, pos)?;
                    Ok(0)
                }
                Err(error) => Ok(-error),
            }
        }
        "fd_pread" | "fd_pwrite" => pio(
            caller,
            name == "fd_pwrite",
            fd,
            args[1].unwrap_i32(),
            args[2].unwrap_i32(),
            args[3].unwrap_i64() as u64,
            args[4].unwrap_i32(),
        ),
        "fd_advise" => Ok(-caller.data().processes.advise(fd)),
        "fd_allocate" => Ok(-caller.data().processes.allocate(
            fd,
            args[1].unwrap_i64() as u64,
            args[2].unwrap_i64() as u64,
        )),
        "fd_fdstat_set_flags" => Ok(-caller
            .data()
            .processes
            .set_flags(fd, args[1].unwrap_i32() as u16)),
        "fd_fdstat_set_rights" => Ok(-caller.data().processes.set_rights(
            fd,
            args[1].unwrap_i64() as u64,
            args[2].unwrap_i64() as u64,
        )),
        "fd_filestat_set_times" => Ok(-caller.data().processes.set_times(
            fd,
            args[1].unwrap_i64() as u64,
            args[2].unwrap_i64() as u64,
            args[3].unwrap_i32() as u32,
        )),
        "fd_readdir" => promoted_readdir(caller, fd, args),
        "fd_sync" | "fd_datasync" => Ok(-caller.data().processes.sync(fd, name == "fd_datasync")),
        "fd_filestat_set_size" => Ok(-caller
            .data()
            .processes
            .set_size(fd, args[1].unwrap_i64() as u64)),
        _ => Ok(-BADF),
    }
}

/// Merge stream, filesystem and clock readiness with nonblocking preview1 scans.
/// The delegate uses private memory, so no guest buffers are temporarily changed.
// Keep the preview1 call's four positional arguments alongside its delegate context.
#[allow(clippy::too_many_arguments)]
fn poll_oneoff(
    caller: &mut Caller<'_, Host>,
    delegate: &Delegated,
    scratch: wasmtime::Memory,
    namespace: &Namespace,
    input: i32,
    output: i32,
    count: i32,
    out_count: i32,
) -> Result<i32> {
    let memory = memory(caller)?;
    let count = count as u32 as usize;
    if count == 0 {
        return Ok(-INVAL);
    }
    let size = memory.len(&*caller);
    let (Some(input_bytes), Some(output_bytes), Some(count_bytes)) = (
        count.checked_mul(48).and_then(|len| span(size, input, len)),
        count
            .checked_mul(32)
            .and_then(|len| span(size, output, len)),
        span(size, out_count, 4),
    ) else {
        return Ok(-FAULT);
    };
    let subscriptions = memory
        .read(&*caller, input_bytes)
        .context("validated subscriptions")?;
    let process = |sub: &[u8], host: &Host| {
        (sub[8] == 1 || sub[8] == 2)
            && host
                .processes
                .owns(i32::from_le_bytes(sub[16..20].try_into().unwrap()))
    };
    let mut marker = u64::MAX;
    while subscriptions
        .as_chunks::<48>()
        .0
        .iter()
        .any(|sub| u64::from_le_bytes(sub[..8].try_into().unwrap()) == marker)
    {
        marker -= 1;
    }
    let needed = (count + 1) * 80 + 4;
    let pages = needed.div_ceil(65536) as u64;
    let current_pages = scratch.size(&*caller);
    if pages > current_pages && scratch.grow(&mut *caller, pages - current_pages).is_err() {
        return Ok(48);
    } // ENOMEM
    let started = std::time::Instant::now();
    loop {
        caller.data().cancel.check()?;
        if caller.data().cancel.interrupted() {
            return Ok(-super::INTR);
        }
        let mut events = Vec::new();
        let mut delegated = Vec::new();
        for sub in subscriptions.as_chunks::<48>().0.iter() {
            if process(sub, caller.data()) {
                let fd = i32::from_le_bytes(sub[16..20].try_into().unwrap());
                let readiness = caller.data().processes.poll_readiness(fd, sub[8] == 2);
                if !matches!(readiness, Ok((false, false, _))) {
                    let mut event = [0; 32];
                    event[..8].copy_from_slice(&sub[..8]);
                    event[10] = sub[8];
                    match readiness {
                        Ok((_, hungup, nbytes)) => {
                            event[16..24].copy_from_slice(&nbytes.to_le_bytes());
                            event[24..26].copy_from_slice(&u16::from(hungup).to_le_bytes());
                        }
                        Err(error) => event[8..10].copy_from_slice(&(-error as u16).to_le_bytes()),
                    }
                    events.extend_from_slice(&event);
                }
            } else {
                let mut sub = *sub;
                if sub[8] == 1 || sub[8] == 2 {
                    let external = i32::from_le_bytes(sub[16..20].try_into().unwrap());
                    let Some(actual) = namespace.files.get(&external) else {
                        let mut event = [0; 32];
                        event[..8].copy_from_slice(&sub[..8]);
                        event[8..10].copy_from_slice(&(-BADF as u16).to_le_bytes());
                        event[10] = sub[8];
                        events.extend_from_slice(&event);
                        continue;
                    };
                    sub[16..20].copy_from_slice(&actual.to_le_bytes());
                }
                if sub[8] == 0 && u16::from_le_bytes(sub[40..42].try_into().unwrap()) & 1 == 0 {
                    let timeout = u64::from_le_bytes(sub[24..32].try_into().unwrap());
                    let elapsed = u64::try_from(started.elapsed().as_nanos()).unwrap_or(u64::MAX);
                    sub[24..32].copy_from_slice(&timeout.saturating_sub(elapsed).to_le_bytes());
                }
                delegated.extend_from_slice(&sub);
            }
        }
        if !delegated.is_empty() {
            let mut clock = [0; 48];
            clock[..8].copy_from_slice(&marker.to_le_bytes());
            clock[16..20].copy_from_slice(&1u32.to_le_bytes()); // monotonic, relative zero
            delegated.extend_from_slice(&clock);
            let output_at = delegated.len();
            let count_at = output_at + (delegated.len() / 48) * 32;
            scratch.data_mut(&mut *caller)[..delegated.len()].copy_from_slice(&delegated);
            let result = call_values_in(
                delegate,
                caller,
                &[
                    Val::I32(0),
                    Val::I32(output_at as i32),
                    Val::I32((delegated.len() / 48) as i32),
                    Val::I32(count_at as i32),
                ],
                Some(scratch),
            )?;
            if result != 0 {
                return Ok(result);
            }
            let bytes = scratch.data(&*caller);
            let amount =
                u32::from_le_bytes(bytes[count_at..count_at + 4].try_into().unwrap()) as usize;
            for event in bytes[output_at..output_at + amount * 32]
                .as_chunks::<32>()
                .0
                .iter()
            {
                if event[10] != 0 || u64::from_le_bytes(event[..8].try_into().unwrap()) != marker {
                    events.extend_from_slice(event);
                }
            }
        }
        if !events.is_empty() {
            memory
                .write(&mut *caller, output_bytes.start, &events)
                .context("validated events")?;
            store_word(
                &memory,
                caller,
                count_bytes.start,
                (events.len() / 32) as u32,
            )?;
            return Ok(0);
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
}

/// runtime_proc has no iovec parameter. Use private memory for the retained
/// preview1 file operation, then copy only its accepted bytes to/from the guest.
/// Stream operations continue using their shared nonblocking open description.
fn file_io(
    caller: &mut Caller<'_, Host>,
    delegate: &Delegated,
    scratch: wasmtime::Memory,
    memory: GuestMemory,
    actual: i32,
    bytes: std::ops::Range<usize>,
    write: bool,
) -> Result<i32> {
    let pages = (bytes.len() + 32).div_ceil(65536) as u64;
    let current = scratch.size(&*caller);
    if pages > current && scratch.grow(&mut *caller, pages - current).is_err() {
        return Ok(-48);
    }
    scratch.data_mut(&mut *caller)[..4].copy_from_slice(&32u32.to_le_bytes());
    scratch.data_mut(&mut *caller)[4..8].copy_from_slice(&(bytes.len() as u32).to_le_bytes());
    if write {
        let source = memory
            .read(&*caller, bytes.clone())
            .context("validated file bytes")?;
        scratch.data_mut(&mut *caller)[32..32 + source.len()].copy_from_slice(&source);
    }
    let result = call_values_in(
        delegate,
        caller,
        &[Val::I32(actual), Val::I32(0), Val::I32(1), Val::I32(16)],
        Some(scratch),
    )?;
    if result != 0 {
        return Ok(-result);
    }
    let count = u32::from_le_bytes(scratch.data(&*caller)[16..20].try_into().unwrap()) as usize;
    anyhow::ensure!(
        count <= bytes.len(),
        "preview1 returned an oversized file operation"
    );
    if !write {
        let read = scratch.data(&*caller)[32..32 + count].to_vec();
        memory
            .write(&mut *caller, bytes.start, &read)
            .context("validated file bytes")?;
    }
    Ok(count as i32)
}

/// Files remain in Wasmtime's private table, but its descriptor numbers are
/// never exposed directly. This map keeps streams and files in one namespace,
/// including when the underlying table reuses a number occupied by a pipe.
/// A directory descriptor's canonical guest path as bytes, resolved when it was opened, and that
/// directory's `(dev, ino)` then. A preopen has none: its mount holds it.
#[derive(Clone)]
struct Held {
    path: Vec<u8>,
    id: Option<(u64, u64)>,
}

impl Held {
    fn preopen(path: Vec<u8>) -> Self {
        Self { path, id: None }
    }
}

struct Namespace {
    initialized: bool,
    closing: Arc<Delegated>,
    files: HashMap<i32, i32>,
    preopens: HashSet<i32>,
    /// Preserved `fs_rights_base` for directories whose rights were narrowed (e.g. via
    /// `path_open`, `fd_reopen_alias`, or `fd_fdstat_set_rights`).
    dir_base: HashMap<i32, u64>,
    /// Preserved `fs_rights_inheriting` for non-preopen directories opened via `path_open`.
    /// Wasmtime's preview1 `fd_fdstat_get` copies a subdirectory's stripped `fs_rights_base`
    /// into `fs_rights_inheriting`, dropping `FD_WRITE`/`FD_SEEK`/`FD_FILESTAT_SET_SIZE`.
    dir_inheriting: HashMap<i32, u64>,
    /// The directory each directory descriptor holds, where guest-namespace walks from it start
    /// (`links`).
    paths: HashMap<i32, Held>,
    roots: links::Roots,
    /// Actual Wasmtime descriptor of a synthetic read-only `/` preopen for shell children.
    virtual_root: Option<i32>,
}
impl Namespace {
    fn new(
        dirs: Vec<(std::path::PathBuf, String)>,
        closing: Arc<Delegated>,
        virtual_root: Option<i32>,
    ) -> Self {
        let preopens: HashSet<i32> = (3..3 + dirs.len() as i32).collect();
        Self {
            initialized: false,
            closing,
            files: preopens.iter().map(|&fd| (fd, fd)).collect(),
            preopens,
            dir_base: HashMap::new(),
            dir_inheriting: HashMap::new(),
            paths: (3..)
                .zip(
                    dirs.iter()
                        .map(|(_, guest)| Held::preopen(guest.clone().into_bytes())),
                )
                .collect(),
            roots: links::Roots::new(dirs),
            virtual_root,
        }
    }
    pub(super) fn is_virtual_root(&self, fd: i32) -> bool {
        self.virtual_root
            .is_some_and(|root| self.files.get(&fd) == Some(&root))
    }
    pub(super) fn dir_base_rights(&self, fd: i32) -> u64 {
        self.dir_base.get(&fd).copied().unwrap_or(ALL_DIR_RIGHTS)
    }
    fn dir_inheriting_rights(&self, fd: i32) -> u64 {
        self.dir_inheriting
            .get(&fd)
            .copied()
            .unwrap_or(ALL_DIR_RIGHTS)
    }
    fn effective_dir_rights(&self, fd: i32) -> (u64, u64) {
        (self.dir_base_rights(fd), self.dir_inheriting_rights(fd))
    }
    fn root_preopen_fd(&self) -> Option<i32> {
        self.preopens
            .iter()
            .copied()
            .find(|fd| self.paths.get(fd).is_some_and(|held| held.path == b"/"))
    }
    fn is_root_preopen(&self, fd: i32) -> bool {
        self.preopens.contains(&fd) && self.paths.get(&fd).is_some_and(|held| held.path == b"/")
    }
    /// Wasmtime's descriptor for preopen `index`, while some guest descriptor still holds it.
    fn root_fd(&self, index: usize) -> Option<i32> {
        let actual = 3 + index as i32;
        self.preopens
            .iter()
            .any(|fd| self.files.get(fd) == Some(&actual))
            .then_some(actual)
    }
    fn initialize(&mut self, caller: &mut Caller<'_, Host>) -> Result<()> {
        if self.initialized {
            return Ok(());
        }
        // All stdio is owned by the process table, including absent bindings.
        // Remove preview1's weak/default views so they can never reappear.
        for fd in 0..3 {
            let result = call(&self.closing, caller, &[fd])?;
            anyhow::ensure!(result == 0, "closing private stdio: WASI errno {result}");
        }
        let mut preopens: Vec<i32> = self.preopens.iter().copied().collect();
        preopens.sort_unstable();
        for fd in preopens {
            if caller.data().processes.owns(fd) {
                // Waffle installs inherited bindings after preopens: the
                // inherited binding replaces, rather than moves, the preopen.
                let result = self.close(caller, fd)?;
                anyhow::ensure!(result == 0, "closing replaced preopen: WASI errno {result}");
            }
        }
        self.initialized = true;
        Ok(())
    }
    fn available(&self, host: &Host) -> Option<i32> {
        (0..i32::MAX).find(|fd| !self.files.contains_key(fd) && !host.processes.owns(*fd))
    }
    fn remove(&mut self, fd: i32) {
        self.files.remove(&fd);
        self.preopens.remove(&fd);
        self.dir_base.remove(&fd);
        self.dir_inheriting.remove(&fd);
        self.paths.remove(&fd);
    }
    fn close(&mut self, caller: &mut Caller<'_, Host>, fd: i32) -> Result<i32> {
        let Some(&actual) = self.files.get(&fd) else {
            return Ok(-BADF);
        };
        let result = call(&self.closing, caller, &[actual])?;
        if result == 0 {
            self.remove(fd);
        }
        Ok(result)
    }
}

fn set_dir_rights(state: &mut Namespace, fd: i32, next_base: u64, next_inh: u64) -> i32 {
    let current_base = state.dir_base_rights(fd);
    let current_inh = state.dir_inheriting_rights(fd);
    if (next_base & !current_base) != 0 || (next_inh & !current_inh) != 0 {
        return -super::NOTCAPABLE;
    }
    state.dir_base.insert(fd, next_base);
    state.dir_inheriting.insert(fd, next_inh);
    0
}

fn dispatch_wrapped_fd_call(
    namespace: &Arc<Mutex<Namespace>>,
    delegate: &Delegated,
    name: &str,
    caller: &mut Caller<'_, Host>,
    args: &[Val],
) -> Result<i32> {
    let mut state = namespace.lock().unwrap();
    state.initialize(caller)?;
    let fd = args[0].unwrap_i32();
    if name == "fd_fdstat_set_rights" && caller.data().processes.owns(fd) {
        drop(state);
        return Ok(-caller.data().processes.set_rights(
            fd,
            args[1].unwrap_i64() as u64,
            args[2].unwrap_i64() as u64,
        ));
    }
    if caller.data().processes.is_file(fd) {
        drop(state);
        return promoted_file_call(caller, name, args);
    }
    let Some(&actual) = state.files.get(&fd) else {
        return Ok(-BADF);
    };
    let required = required_dir_fd_right(name);
    if required != 0 && (state.dir_base_rights(fd) & required) != required {
        return Ok(-super::NOTCAPABLE);
    }
    if name == "fd_fdstat_set_rights" {
        let next_base = args[1].unwrap_i64() as u64;
        let next_inh = args[2].unwrap_i64() as u64;
        return Ok(set_dir_rights(&mut state, fd, next_base, next_inh));
    }
    let mut delegated = args.to_vec();
    delegated[0] = Val::I32(actual);
    call_values(delegate, caller, &delegated)
}

/// Called after memory exists; imports also initialize lazily for start sections.
pub fn initialize(linker: &Linker<Host>, store: &mut Store<Host>) -> Result<()> {
    if store.data().memory.is_none() {
        return Ok(());
    }
    linker
        .get(&mut *store, "__native_process", "initialize")
        .context("missing native descriptor initialization")?
        .into_func()
        .unwrap()
        .typed::<(), ()>(&*store)?
        .call(store, ())
}

pub fn install(linker: &mut Linker<Host>, store: &mut Store<Host>) -> Result<()> {
    let close = Arc::new(original(linker, store, "fd_close")?);
    let namespace = Arc::new(Mutex::new(Namespace::new(
        store.data().processes.dirs().to_vec(),
        close.clone(),
        store.data().processes.virtual_root_fd(),
    )));
    let read = original(linker, store, "fd_read")?;
    let write = original(linker, store, "fd_write")?;
    let fdstat = original(linker, store, "fd_fdstat_get")?;
    let filestat = original(linker, store, "fd_filestat_get")?;
    // Wasmtime's own fd_filestat_get, taken before this file shadows it, over private scratch.
    let watch_stat = original(linker, store, "fd_filestat_get")?;
    let prestat = original(linker, store, "fd_prestat_get")?;
    let open = Arc::new(original(linker, store, "path_open")?);
    let open_again = Arc::new(links::rebind(&open));
    let coop_open = Arc::new(original(linker, store, "path_open")?);
    let scratch = wasmtime::Memory::new(&mut *store, wasmtime::MemoryType::new(1, None))?;
    let poll = original(linker, store, "poll_oneoff")?;
    let poll_scratch = wasmtime::Memory::new(&mut *store, wasmtime::MemoryType::new(1, None))?;
    // Separate delegate instances cache the private scratch memory rather than
    // the guest memory used by ordinary WASI calls.
    let file_read = original(linker, store, "fd_read")?;
    let file_write = original(linker, store, "fd_write")?;
    let state = namespace.clone();
    linker.func_wrap(
        "__native_process",
        "initialize",
        move |mut caller: Caller<'_, Host>| -> Result<()> {
            state.lock().unwrap().initialize(&mut caller)
        },
    )?;
    linker.allow_shadowing(true);
    let kind_stat = original(linker, store, "fd_fdstat_get")?;
    let kind_memory = wasmtime::Memory::new(&mut *store, wasmtime::MemoryType::new(1, None))?;
    let state = namespace.clone();
    linker.func_wrap(
        "runtime_proc",
        "fd_kind",
        move |mut caller: Caller<'_, Host>, fd: i32| -> Result<i32> {
            let mut state = state.lock().unwrap();
            state.initialize(&mut caller)?;
            if caller.data().processes.owns(fd) {
                return Ok(caller.data().processes.fd_kind(fd));
            }
            let Some(&actual) = state.files.get(&fd) else {
                return Ok(BADF);
            };
            let result = call_values_in(
                &kind_stat,
                &mut caller,
                &[Val::I32(actual), Val::I32(0)],
                Some(kind_memory),
            )?;
            if result != 0 {
                return Ok(-result);
            }
            Ok(match kind_memory.data(&caller)[0] {
                4 => 3,
                3 => 4,
                _ => 0,
            })
        },
    )?;
    for (name, write, delegate) in [("read", false, file_read), ("write", true, file_write)] {
        let state = namespace.clone();
        linker.func_wrap(
            "runtime_proc",
            name,
            move |mut caller: Caller<'_, Host>, fd: i32, ptr: i32, len: i32| -> Result<i32> {
                let memory = memory(&mut caller)?;
                let Some(bytes) = span(memory.len(&caller), ptr, len as u32 as usize) else {
                    return Ok(FAULT);
                };
                let mut state = state.lock().unwrap();
                state.initialize(&mut caller)?;
                if let Some(&actual) = state.files.get(&fd) {
                    caller.data().cancel.check()?;
                    return file_io(
                        &mut caller,
                        &delegate,
                        poll_scratch,
                        memory,
                        actual,
                        bytes,
                        write,
                    );
                }
                if write {
                    memory.view(&mut caller, &[bytes], |data, host| {
                        host.processes.write(fd, data[0])
                    })
                } else {
                    memory.fill(&mut caller, bytes, |data, host| {
                        host.processes.read(fd, data)
                    })
                }
                .context("validated runtime_proc buffer")
            },
        )?;
    }
    let state = namespace.clone();
    linker.func_wrap(
        "runtime_proc",
        "poll",
        move |mut caller: Caller<'_, Host>,
              input: i32,
              count: i32,
              timeout: i32,
              output: i32|
              -> Result<i32> {
            let memory = memory(&mut caller)?;
            let Some(length) = (count as u32 as usize).checked_mul(16) else {
                return Ok(FAULT);
            };
            let size = memory.len(&caller);
            let (Some(input), Some(output)) =
                (span(size, input, length), span(size, output, length))
            else {
                return Ok(FAULT);
            };
            let subscriptions = memory
                .read(&caller, input)
                .context("validated subscriptions")?;
            let mut state = state.lock().unwrap();
            state.initialize(&mut caller)?;
            match caller
                .data()
                .processes
                .poll_with_files(&subscriptions, timeout, |fd| state.files.contains_key(&fd))
            {
                Ok(events) => {
                    memory
                        .write(&mut caller, output.start, &events)
                        .context("validated events")?;
                    Ok((events.len() / 16) as i32)
                }
                Err(error) => Ok(error),
            }
        },
    )?;
    // Every remaining preview1 descriptor operation translates its file handles.
    // Streams have no corresponding private file entry, so they cannot reveal
    // an unrelated directory through path, seek, metadata, or socket operations.
    for name in [
        "fd_advise",
        "fd_allocate",
        "fd_datasync",
        "fd_fdstat_set_flags",
        "fd_fdstat_set_rights",
        "fd_filestat_set_size",
        "fd_filestat_set_times",
        "fd_pread",
        "fd_pwrite",
        "fd_readdir",
        "fd_seek",
        "fd_sync",
        "fd_tell",
        "fd_prestat_dir_name",
        "sock_accept",
        "sock_recv",
        "sock_shutdown",
    ] {
        let delegate = original(linker, store, name)?;
        let ty = delegate.original.ty(&*store);
        let state = namespace.clone();
        linker.func_new(
            "wasi_snapshot_preview1",
            name,
            ty,
            move |mut caller, args, results| {
                results[0] = Val::I32(dispatch_wrapped_fd_call(
                    &state,
                    &delegate,
                    name,
                    &mut caller,
                    args,
                )?);
                Ok(())
            },
        )?;
    }
    let state = namespace.clone();
    linker.func_wrap(
        "wasi_snapshot_preview1",
        "fd_close",
        move |mut caller: Caller<'_, Host>, fd: i32| -> Result<i32> {
            let mut state = state.lock().unwrap();
            state.initialize(&mut caller)?;
            if caller.data().processes.owns(fd) {
                return Ok(-caller.data_mut().processes.close(fd));
            }
            state.close(&mut caller, fd)
        },
    )?;
    let state = namespace.clone();
    linker.func_wrap(
        "wasi_snapshot_preview1",
        "fd_read",
        move |mut caller: Caller<'_, Host>,
              fd: i32,
              ptr: i32,
              count: i32,
              out: i32|
              -> Result<i32> {
            let mut state = state.lock().unwrap();
            state.initialize(&mut caller)?;
            if caller.data().processes.owns(fd) {
                drop(state);
                return io(&mut caller, false, fd, ptr, count, out);
            }
            let Some(&actual) = state.files.get(&fd) else {
                return Ok(-BADF);
            };
            if state.dir_base_rights(fd) & RIGHT_READ == 0 {
                return Ok(-super::NOTCAPABLE);
            }
            call(&read, &mut caller, &[actual, ptr, count, out])
        },
    )?;
    let state = namespace.clone();
    linker.func_wrap(
        "wasi_snapshot_preview1",
        "fd_write",
        move |mut caller: Caller<'_, Host>,
              fd: i32,
              ptr: i32,
              count: i32,
              out: i32|
              -> Result<i32> {
            let mut state = state.lock().unwrap();
            state.initialize(&mut caller)?;
            if caller.data().processes.owns(fd) {
                drop(state);
                return io(&mut caller, true, fd, ptr, count, out);
            }
            let Some(&actual) = state.files.get(&fd) else {
                return Ok(-BADF);
            };
            if state.dir_base_rights(fd) & RIGHT_WRITE == 0 {
                return Ok(-super::NOTCAPABLE);
            }
            call(&write, &mut caller, &[actual, ptr, count, out])
        },
    )?;
    let state = namespace.clone();
    linker.func_wrap(
        "wasi_snapshot_preview1",
        "fd_renumber",
        move |mut caller: Caller<'_, Host>, from: i32, to: i32| -> Result<i32> {
            if from < 0 || to < 0 {
                return Ok(-INVAL);
            }
            let mut state = state.lock().unwrap();
            state.initialize(&mut caller)?;
            if !caller.data().processes.owns(from) && !state.files.contains_key(&from) {
                return Ok(-BADF);
            }
            if from == to {
                return Ok(0);
            }
            if state.files.contains_key(&to) {
                let result = state.close(&mut caller, to)?;
                if result != 0 {
                    return Ok(result);
                }
            }
            if caller.data().processes.owns(from) {
                return Ok(-caller.data_mut().processes.renumber(from, to));
            }
            if caller.data().processes.owns(to) {
                caller.data_mut().processes.close(to);
            }
            let actual = state.files.remove(&from).unwrap();
            let preopen = state.preopens.remove(&from);
            if let Some(base) = state.dir_base.remove(&from) {
                state.dir_base.insert(to, base);
            }
            if let Some(inheriting) = state.dir_inheriting.remove(&from) {
                state.dir_inheriting.insert(to, inheriting);
            }
            if let Some(path) = state.paths.remove(&from) {
                state.paths.insert(to, path);
            }
            state.files.insert(to, actual);
            caller.data_mut().processes.reserve_file(to);
            if preopen {
                state.preopens.insert(to);
            }
            Ok(0)
        },
    )?;
    let state = namespace.clone();
    let path_open_delegate = Arc::clone(&open);
    let path_open_again = Arc::clone(&open_again);
    linker.func_wrap(
        "wasi_snapshot_preview1",
        "path_open",
        move |mut caller: Caller<'_, Host>,
              fd: i32,
              dirflags: i32,
              path: i32,
              length: i32,
              flags: i32,
              rights: i64,
              inheriting: i64,
              fdflags: i32,
              out: i32|
              -> Result<i32> {
            let memory = memory(&mut caller)?;
            let Some(output) = span(memory.len(&caller), out, 4) else {
                return Ok(-FAULT);
            };
            let mut state = state.lock().unwrap();
            state.initialize(&mut caller)?;
            perform_path_open(
                &mut state,
                &mut caller,
                &memory,
                &path_open_delegate,
                &path_open_again,
                scratch,
                PathOpenArgs {
                    fd,
                    dirflags,
                    path,
                    length,
                    flags,
                    rights,
                    inheriting,
                    fdflags,
                    out,
                },
                output,
            )
        },
    )?;
    let state = namespace.clone();
    linker.func_wrap(
        "wasi_snapshot_preview1",
        "fd_prestat_get",
        move |mut caller: Caller<'_, Host>, fd: i32, out: i32| -> Result<i32> {
            let mut state = state.lock().unwrap();
            state.initialize(&mut caller)?;
            // Like Waffle, every non-preopen (open or closed) returns EBADF.
            // wasi-libc terminates at EBADF and aborts on every other errno.
            if !state.preopens.contains(&fd) {
                return Ok(-BADF);
            }
            match state.files.get(&fd) {
                Some(&actual) => call(&prestat, &mut caller, &[actual, out]),
                None => Ok(-BADF),
            }
        },
    )?;
    let state = namespace.clone();
    linker.func_wrap(
        "wasi_snapshot_preview1",
        "poll_oneoff",
        move |mut caller: Caller<'_, Host>,
              input: i32,
              output: i32,
              count: i32,
              out_count: i32|
              -> Result<i32> {
            let mut state = state.lock().unwrap();
            state.initialize(&mut caller)?;
            poll_oneoff(
                &mut caller,
                &poll,
                poll_scratch,
                &state,
                input,
                output,
                count,
                out_count,
            )
        },
    )?;
    let state = namespace.clone();
    linker.func_wrap(
        "wasi_snapshot_preview1",
        "fd_fdstat_get",
        move |mut caller: Caller<'_, Host>, fd: i32, out: i32| -> Result<i32> {
            let mut state = state.lock().unwrap();
            state.initialize(&mut caller)?;
            let Some((filetype, fdflags, rights, inheriting)) = caller.data().processes.fdstat(fd)
            else {
                let Some(&actual) = state.files.get(&fd) else {
                    return Ok(-BADF);
                };
                let result = call(&fdstat, &mut caller, &[actual, out])?;
                if result == 0 {
                    patch_dir_rights(
                        &mut caller,
                        out,
                        Some(state.dir_base_rights(fd) & ALL_FILE_RIGHTS),
                        Some(state.dir_inheriting_rights(fd) & ALL_FILE_RIGHTS),
                    )?;
                }
                return Ok(result);
            };
            let memory = memory(&mut caller)?;
            let Some(at) = span(memory.len(&caller), out, 24) else {
                return Ok(-FAULT);
            };
            let mut output = [0; 24];
            output[0] = filetype;
            output[2..4].copy_from_slice(&fdflags.to_le_bytes());
            output[8..16].copy_from_slice(&rights.to_le_bytes());
            output[16..24].copy_from_slice(&inheriting.to_le_bytes());
            memory
                .write(&mut caller, at.start, &output)
                .context("validated fdstat")?;
            Ok(0)
        },
    )?;
    let state = namespace.clone();
    linker.func_wrap(
        "wasi_snapshot_preview1",
        "fd_filestat_get",
        move |mut caller: Caller<'_, Host>, fd: i32, out: i32| -> Result<i32> {
            let mut state = state.lock().unwrap();
            state.initialize(&mut caller)?;
            let Some(result) = caller.data().processes.filestat(fd) else {
                let Some(&actual) = state.files.get(&fd) else {
                    return Ok(-BADF);
                };
                if state.dir_base_rights(fd) & RIGHT_FILESTAT_GET == 0 {
                    return Ok(-super::NOTCAPABLE);
                }
                return call(&filestat, &mut caller, &[actual, out]);
            };
            let output = match result {
                Ok(output) => output,
                Err(error) => return Ok(-error),
            };
            let memory = memory(&mut caller)?;
            let Some(at) = span(memory.len(&caller), out, 64) else {
                return Ok(-FAULT);
            };
            memory
                .write(&mut caller, at.start, &output)
                .context("validated filestat")?;
            Ok(0)
        },
    )?;
    links::install(linker, store, &namespace, scratch)?;
    install_cooperative_fs(linker, &namespace, coop_open, scratch)?;
    install_watches(linker, &namespace, watch_stat, poll_scratch)?;
    linker.allow_shadowing(false);
    Ok(())
}

struct PathOpenArgs {
    fd: i32,
    dirflags: i32,
    path: i32,
    length: i32,
    flags: i32,
    rights: i64,
    inheriting: i64,
    fdflags: i32,
    out: i32,
}

#[allow(clippy::too_many_arguments)]
fn perform_path_open(
    state: &mut Namespace,
    caller: &mut Caller<'_, Host>,
    memory: &GuestMemory,
    open: &Delegated,
    open_again: &Delegated,
    scratch: wasmtime::Memory,
    req: PathOpenArgs,
    output: std::ops::Range<usize>,
) -> Result<i32> {
    let Some(&actual) = state.files.get(&req.fd) else {
        return Ok(if caller.data().processes.is_dir(req.fd) {
            -super::NOTCAPABLE
        } else {
            -BADF
        });
    };
    let dir_base = state.dir_base_rights(req.fd);
    if dir_base & RIGHT_PATH_OPEN == 0
        || (req.flags & 1 != 0 && dir_base & RIGHT_PATH_CREATE_FILE == 0)
        || (req.flags & 8 != 0 && dir_base & RIGHT_PATH_FILESTAT_SET_SIZE == 0)
    {
        return Ok(-super::NOTCAPABLE);
    }
    let parent_inheriting = state.dir_inheriting_rights(req.fd);
    let child_base = (req.rights as u64) & parent_inheriting;
    let child_inheriting = (req.inheriting as u64) & parent_inheriting;
    let Some(external) = state.available(caller.data()) else {
        return Ok(-super::AGAIN);
    };
    let mut args = [
        Val::I32(req.fd),
        Val::I32(req.dirflags),
        Val::I32(req.path),
        Val::I32(req.length),
        Val::I32(req.flags),
        Val::I64((child_base & ALL_FILE_RIGHTS) as i64),
        Val::I64((child_inheriting & ALL_FILE_RIGHTS) as i64),
        Val::I32(req.fdflags),
        Val::I32(req.out),
    ];
    links::follow_trailing_slash(caller, &links::OPEN, &mut args)?;
    args[0] = Val::I32(actual);
    let existing = if req.flags & 2 == 0 {
        file_descriptor_ptrs(caller)
    } else {
        Vec::new()
    };
    let mut result = call_values(open, caller, &args)?;
    let mut guest = None;
    if result == links::PERM || (result != 0 && state.is_virtual_root(req.fd)) {
        args[0] = Val::I32(req.fd);
        let guests;
        (result, guests) = links::retry(state, caller, open_again, scratch, &links::OPEN, &args)?;
        guest = guests.into_iter().next();
    }
    if result != 0 {
        return Ok(result);
    }
    let opened = memory
        .read(&*caller, output.clone())
        .context("validated descriptor output")?;
    let opened = i32::from_le_bytes(opened.try_into().unwrap());
    if req.flags & 2 == 0
        && let Some(endpoint) = adopt_opened_regular_file(
            caller,
            &state.closing,
            opened,
            &existing,
            child_base,
            child_inheriting,
            req.fdflags,
        )?
    {
        caller.data_mut().processes.adopt_file(external, endpoint);
        store_word(memory, caller, output.start, external as u32)?;
        return Ok(0);
    }
    // Record the directory the descriptor holds, so a link it was opened through can change
    // without moving it, as on Linux.
    let virtual_index = state.virtual_root.map(|v| (v - 3) as usize);
    let guest = match (guest, state.paths.get(&req.fd).cloned()) {
        (Some(guest), _) => Some(guest.into_bytes()),
        (None, Some(base)) => links::read_raw(caller, req.path, req.length)?
            .ok()
            .and_then(|path| {
                let follow = req.dirflags & 1 != 0;
                state
                    .roots
                    .canonical(&base.path, &path, follow, virtual_index)
                    .ok()
            }),
        (None, None) => None,
    };
    if let Some(guest) = guest {
        let held = state.roots.hold(guest, virtual_index);
        state.paths.insert(external, held);
    }
    state.dir_base.insert(external, child_base);
    state.dir_inheriting.insert(external, child_inheriting);
    state.files.insert(external, opened);
    caller.data_mut().processes.reserve_file(external);
    store_word(memory, caller, output.start, external as u32)?;
    Ok(0)
}

fn open_null_device(
    caller: &mut Caller<'_, Host>,
    external: i32,
    oflags: i32,
    rights_base: u64,
    rights_inheriting: u64,
    fdflags: i32,
) -> i32 {
    const EEXIST: i32 = 20;
    const ENOTDIR: i32 = 54;
    if oflags & 2 != 0 {
        return ENOTDIR;
    }
    if oflags & 1 != 0 && oflags & 4 != 0 {
        return EEXIST;
    }
    let endpoint = Endpoint::null(rights_base, rights_inheriting, fdflags as u16);
    caller.data_mut().processes.adopt_file(external, endpoint);
    0
}

struct CoopHost<'a> {
    open: &'a Delegated,
    scratch: wasmtime::Memory,
}

struct ScratchOpenArgs<'a> {
    actual: i32,
    path: &'a [u8],
    oflags: i32,
    rights_base: i64,
    rights_inheriting: i64,
    fdflags: i32,
}

fn call_open_in_scratch(
    caller: &mut Caller<'_, Host>,
    host: &CoopHost<'_>,
    args: ScratchOpenArgs<'_>,
) -> Result<Result<i32, i32>> {
    host.scratch.data_mut(&mut *caller)[..args.path.len()].copy_from_slice(args.path);
    let call_args = [
        Val::I32(args.actual),
        Val::I32(0),
        Val::I32(0),
        Val::I32(args.path.len() as i32),
        Val::I32(args.oflags),
        Val::I64(((args.rights_base as u64) & ALL_FILE_RIGHTS) as i64),
        Val::I64(((args.rights_inheriting as u64) & ALL_FILE_RIGHTS) as i64),
        Val::I32(args.fdflags),
        Val::I32(links::OUTPUT_OFFSET as i32),
    ];
    let result = call_values_in(host.open, caller, &call_args, Some(host.scratch))?;
    if result != 0 {
        return Ok(Err(result));
    }
    let out_at = links::OUTPUT_OFFSET;
    let opened = i32::from_le_bytes(
        host.scratch.data(&*caller)[out_at..out_at + 4]
            .try_into()
            .unwrap(),
    );
    Ok(Ok(opened))
}

struct ReopenAliasArgs {
    fd: i32,
    oflags: i32,
    fdflags: i32,
    rights_base: i64,
}

fn reopen_directory_alias(
    state: &mut Namespace,
    caller: &mut Caller<'_, Host>,
    host: &CoopHost<'_>,
    actual: i32,
    req: ReopenAliasArgs,
) -> Result<Result<i32, i32>> {
    const EACCES: i32 = 2;
    const EISDIR: i32 = 31;
    const O_DIRECTORY: i32 = 2;
    if req.oflags & 8 != 0 {
        return Ok(Err(EISDIR));
    }
    if (req.rights_base as u64) & RIGHT_WRITE != 0 {
        return Ok(Err(EACCES));
    }
    let (source_base, _) = state.effective_dir_rights(req.fd);
    let Some(external) = state.available(caller.data()) else {
        return Ok(Err(-super::AGAIN));
    };
    let opened = match call_open_in_scratch(
        caller,
        host,
        ScratchOpenArgs {
            actual,
            path: b".",
            oflags: O_DIRECTORY,
            rights_base: req.rights_base,
            rights_inheriting: 0,
            fdflags: req.fdflags,
        },
    )? {
        Ok(opened) => opened,
        Err(errno) => return Ok(Err(errno)),
    };
    if let Some(guest) = state.paths.get(&req.fd).cloned() {
        state.paths.insert(external, guest);
    }
    state
        .dir_base
        .insert(external, (req.rights_base as u64) & source_base);
    state.dir_inheriting.insert(external, 0);
    state.files.insert(external, opened);
    caller.data_mut().processes.reserve_file(external);
    Ok(Ok(external))
}

struct CoopOpenRequest {
    fd: i32,
    dirflags: i32,
    path_ptr: i32,
    path_len: i32,
    oflags: i32,
    rights_base: i64,
    rights_inheriting: i64,
    fdflags: i32,
    expected_alias: i64,
}

struct ResolvedOpen {
    root: usize,
    relative: Vec<u8>,
    guest: String,
    root_inheriting: u64,
}

fn open_resolved_in_scratch(
    state: &mut Namespace,
    caller: &mut Caller<'_, Host>,
    host: &CoopHost<'_>,
    resolved: ResolvedOpen,
    req: &CoopOpenRequest,
) -> Result<Result<i32, i32>> {
    const ENAMETOOLONG: i32 = 37;
    const EPERM: i32 = 63;

    if resolved.relative.len() > links::PATH_SLOT_BYTES {
        return Ok(Err(ENAMETOOLONG));
    }
    let Some(actual) = state.root_fd(resolved.root) else {
        return Ok(Err(EPERM));
    };
    let Some(external) = state.available(caller.data()) else {
        return Ok(Err(-super::AGAIN));
    };
    if std::str::from_utf8(&resolved.relative).is_err() {
        if state.virtual_root == Some(actual) {
            return Ok(Err(2));
        }
        let Some(root_fd) = state.roots.dir_fd(resolved.root) else {
            return Ok(Err(EPERM));
        };
        let endpoint = match Endpoint::open_resolved_raw_entry(
            root_fd,
            &resolved.relative,
            req.oflags,
            (req.rights_base as u64) & resolved.root_inheriting,
            (req.rights_inheriting as u64) & resolved.root_inheriting,
            req.fdflags as u16,
        ) {
            Ok(endpoint) => endpoint,
            Err(errno) => return Ok(Err(-errno)),
        };
        caller.data_mut().processes.adopt_file(external, endpoint);
        return Ok(Ok(external));
    }
    let existing = if req.oflags & 2 == 0 {
        file_descriptor_ptrs(caller)
    } else {
        Vec::new()
    };
    // Cooperative walk already resolved symlinks; pass dirflags=0 so unfollowed final links fail ELOOP.
    let opened = match call_open_in_scratch(
        caller,
        host,
        ScratchOpenArgs {
            actual,
            path: &resolved.relative,
            oflags: req.oflags,
            rights_base: req.rights_base,
            rights_inheriting: req.rights_inheriting,
            fdflags: req.fdflags,
        },
    )? {
        Ok(opened) => opened,
        Err(errno) => return Ok(Err(errno)),
    };
    if req.oflags & 2 == 0
        && let Some(endpoint) = adopt_opened_regular_file(
            caller,
            &state.closing,
            opened,
            &existing,
            (req.rights_base as u64) & resolved.root_inheriting,
            (req.rights_inheriting as u64) & resolved.root_inheriting,
            req.fdflags,
        )?
    {
        caller.data_mut().processes.adopt_file(external, endpoint);
        return Ok(Ok(external));
    }
    let virtual_index = state.virtual_root.map(|v| (v - 3) as usize);
    let held = state.roots.hold(resolved.guest.into_bytes(), virtual_index);
    state.paths.insert(external, held);
    state.dir_base.insert(
        external,
        (req.rights_base as u64) & resolved.root_inheriting,
    );
    state.dir_inheriting.insert(
        external,
        (req.rights_inheriting as u64) & resolved.root_inheriting,
    );
    state.files.insert(external, opened);
    caller.data_mut().processes.reserve_file(external);
    Ok(Ok(external))
}

fn check_root_open_rights(root_base: u64, root_inheriting: u64, req: &CoopOpenRequest) -> bool {
    const O_CREAT: i32 = 1;
    const O_TRUNC: i32 = 8;
    if root_base & RIGHT_PATH_OPEN == 0 {
        return false;
    }
    if ((req.rights_base as u64) & !root_inheriting) != 0
        || ((req.rights_inheriting as u64) & !root_inheriting) != 0
    {
        return false;
    }
    if req.oflags & O_CREAT != 0 && root_base & RIGHT_PATH_CREATE_FILE == 0 {
        return false;
    }
    if req.oflags & O_TRUNC != 0 && root_base & RIGHT_PATH_FILESTAT_SET_SIZE == 0 {
        return false;
    }
    true
}

fn open_cooperative_path(
    state: &mut Namespace,
    caller: &mut Caller<'_, Host>,
    memory: &GuestMemory,
    host: &CoopHost<'_>,
    req: CoopOpenRequest,
    output: std::ops::Range<usize>,
) -> Result<i32> {
    const EBADF: i32 = 8;
    const ENOTDIR: i32 = 54;
    const ENOTCAPABLE: i32 = 76;

    let path_bytes = match links::read_path_bytes(caller, req.path_ptr, req.path_len)? {
        Ok(bytes) => bytes,
        Err(errno) => return Ok(errno),
    };
    state.initialize(caller)?;
    if !state.files.contains_key(&req.fd) {
        return Ok(if caller.data().processes.owns(req.fd) {
            ENOTDIR
        } else {
            EBADF
        });
    }
    if !state.is_root_preopen(req.fd) || path_bytes.starts_with(b"/") {
        return Ok(ENOTCAPABLE);
    }
    let (root_base, root_inheriting) = state.effective_dir_rights(req.fd);
    if !check_root_open_rights(root_base, root_inheriting, &req) {
        return Ok(ENOTCAPABLE);
    }
    let exclusive = (req.oflags & 1 != 0) && (req.oflags & 4 != 0);
    let follow = !exclusive && ((req.dirflags & 1) != 0 || path_bytes.ends_with(b"/"));
    let live: Vec<bool> = (0..state.roots.len())
        .map(|index| state.root_fd(index).is_some())
        .collect();
    let virtual_index = state.virtual_root.map(|v| (v - 3) as usize);
    let resolved = match state
        .roots
        .resolve_cooperative(&live, virtual_index, &path_bytes, follow)
    {
        Ok(resolved) => resolved,
        Err(errno) => return Ok(errno),
    };
    match resolved {
        links::CooperativeResolution::Alias { logical, indirect } => {
            if req.expected_alias < 0 || indirect || i64::from(logical) != req.expected_alias {
                return Ok(ENOTCAPABLE);
            }
            store_word(memory, caller, output.start, 1)?;
            store_word(memory, caller, output.start + 4, logical)?;
            Ok(0)
        }
        links::CooperativeResolution::Null => {
            if req.expected_alias >= 0 {
                return Ok(ENOTCAPABLE);
            }
            let Some(external) = state.available(caller.data()) else {
                return Ok(-super::AGAIN);
            };
            let err = open_null_device(
                caller,
                external,
                req.oflags,
                (req.rights_base as u64) & root_inheriting,
                (req.rights_inheriting as u64) & root_inheriting,
                req.fdflags,
            );
            if err != 0 {
                return Ok(err);
            }
            store_word(memory, caller, output.start, 0)?;
            store_word(memory, caller, output.start + 4, external as u32)?;
            Ok(0)
        }
        links::CooperativeResolution::Path {
            root,
            relative,
            guest,
        } => {
            if req.expected_alias >= 0 {
                return Ok(ENOTCAPABLE);
            }
            let open_spec = ResolvedOpen {
                root,
                relative,
                guest,
                root_inheriting,
            };
            let external = match open_resolved_in_scratch(state, caller, host, open_spec, &req)? {
                Ok(external) => external,
                Err(errno) => return Ok(errno),
            };
            store_word(memory, caller, output.start, 0)?;
            store_word(memory, caller, output.start + 4, external as u32)?;
            Ok(0)
        }
    }
}

fn reopen_fd_alias(
    state: &mut Namespace,
    caller: &mut Caller<'_, Host>,
    memory: &GuestMemory,
    host: &CoopHost<'_>,
    req: ReopenAliasArgs,
    output: std::ops::Range<usize>,
) -> Result<i32> {
    const EBADF: i32 = 8;
    const ENOTCAPABLE: i32 = 76;
    const O_TRUNC: i32 = 8;

    state.initialize(caller)?;
    let Some(root_fd) = state.root_preopen_fd() else {
        return Ok(ENOTCAPABLE);
    };
    let (root_base, root_inheriting) = state.effective_dir_rights(root_fd);
    if root_base & RIGHT_PATH_OPEN == 0
        || ((req.rights_base as u64) & !root_inheriting) != 0
        || (req.oflags & O_TRUNC != 0 && root_base & RIGHT_PATH_FILESTAT_SET_SIZE == 0)
    {
        return Ok(ENOTCAPABLE);
    }
    if let Some(endpoint) = caller.data().processes.endpoint(req.fd) {
        let Some(external) = state.available(caller.data()) else {
            return Ok(-super::AGAIN);
        };
        let reopened =
            match endpoint.reopen_alias(req.oflags, req.fdflags as u16, req.rights_base as u64) {
                Ok(reopened) => reopened,
                Err(errno) => return Ok(-errno),
            };
        caller.data_mut().processes.adopt_file(external, reopened);
        store_word(memory, caller, output.start, external as u32)?;
        return Ok(0);
    }
    let Some(&actual) = state.files.get(&req.fd) else {
        return Ok(EBADF);
    };
    let external = match reopen_directory_alias(state, caller, host, actual, req)? {
        Ok(external) => external,
        Err(errno) => return Ok(errno),
    };
    store_word(memory, caller, output.start, external as u32)?;
    Ok(0)
}

/// Waffle's `runtime_fs.path_open_cooperative` and `runtime_fs.fd_reopen_alias`
/// (docs/host-abi.md, "Cooperative descriptor-alias open").
fn install_cooperative_fs(
    linker: &mut Linker<Host>,
    namespace: &Arc<Mutex<Namespace>>,
    coop_open: Arc<Delegated>,
    scratch: wasmtime::Memory,
) -> Result<()> {
    const EFAULT: i32 = 21;
    const EINVAL: i32 = 28;
    const O_CREAT: i32 = 1;
    const O_EXCL: i32 = 4;

    let state = namespace.clone();
    let open_for_coop = Arc::clone(&coop_open);
    linker.func_wrap(
        "runtime_fs",
        "path_open_cooperative",
        move |mut caller: Caller<'_, Host>,
              fd: i32,
              dirflags: i32,
              path_ptr: i32,
              path_len: i32,
              oflags: i32,
              rights_base: i64,
              rights_inheriting: i64,
              fdflags: i32,
              expected_alias: i64,
              out: i32|
              -> Result<i32> {
            if !(-1..=0xffff_ffff).contains(&expected_alias)
                || (dirflags as u32) & !1 != 0
                || (oflags as u32) & !15 != 0
            {
                return Ok(EINVAL);
            }
            if expected_alias != -1 && (oflags & (O_CREAT | O_EXCL)) != 0 {
                return Ok(EINVAL);
            }
            if (fdflags as u32) > u16::MAX as u32 {
                return Ok(EINVAL);
            }
            let flag_err = descriptor_flag_error(fdflags as u16, 0);
            if flag_err != 0 {
                return Ok(flag_err);
            }
            let memory = memory(&mut caller)?;
            let Some(output) = span(memory.len(&caller), out, 8) else {
                return Ok(EFAULT);
            };
            let host = CoopHost {
                open: &open_for_coop,
                scratch,
            };
            let mut state = state.lock().unwrap();
            open_cooperative_path(
                &mut state,
                &mut caller,
                &memory,
                &host,
                CoopOpenRequest {
                    fd,
                    dirflags,
                    path_ptr,
                    path_len,
                    oflags,
                    rights_base,
                    rights_inheriting,
                    fdflags,
                    expected_alias,
                },
                output,
            )
        },
    )?;

    let state = namespace.clone();
    linker.func_wrap(
        "runtime_fs",
        "fd_reopen_alias",
        move |mut caller: Caller<'_, Host>,
              fd: i32,
              oflags: i32,
              fdflags: i32,
              rights_base: i64,
              out: i32|
              -> Result<i32> {
            let memory = memory(&mut caller)?;
            let Some(output) = span(memory.len(&caller), out, 4) else {
                return Ok(EFAULT);
            };
            if (oflags as u32) & !15 != 0
                || (oflags & (O_CREAT | O_EXCL)) != 0
                || (fdflags as u32) > u16::MAX as u32
            {
                return Ok(EINVAL);
            }
            let flag_err = descriptor_flag_error(fdflags as u16, 0);
            if flag_err != 0 {
                return Ok(flag_err);
            }
            let host = CoopHost {
                open: &coop_open,
                scratch,
            };
            let mut state = state.lock().unwrap();
            reopen_fd_alias(
                &mut state,
                &mut caller,
                &memory,
                &host,
                ReopenAliasArgs {
                    fd,
                    oflags,
                    fdflags,
                    rights_base,
                },
                output,
            )
        },
    )?;
    Ok(())
}

/// The node a file or directory descriptor holds: its preview1 `filestat.ino` (an identity, see
/// `fs_watch::node_identity`), read through Wasmtime's own `fd_filestat_get` into private
/// scratch memory. Renaming, replacing or renumbering never changes it.
fn descriptor_node(
    stat: &Delegated,
    caller: &mut Caller<'_, Host>,
    scratch: wasmtime::Memory,
    actual: i32,
) -> Result<Result<u64, i32>> {
    let result = call_values_in(
        stat,
        caller,
        &[Val::I32(actual), Val::I32(0)],
        Some(scratch),
    )?;
    if result != 0 {
        return Ok(Err(result));
    }
    // filestat: dev u64, ino u64, filetype u8 (3 directory, 4 regular file).
    let filestat = &scratch.data(&*caller)[..24];
    if !matches!(filestat[16], 3 | 4) {
        return Ok(Err(crate::fs_watch::INVAL));
    }
    Ok(Ok(u64::from_le_bytes(filestat[8..16].try_into().unwrap())))
}

/// Waffle's `runtime_fs` guest filesystem watches (positive WASI errnos, process-local ids).
fn install_watches(
    linker: &mut Linker<Host>,
    namespace: &Arc<Mutex<Namespace>>,
    stat: Delegated,
    scratch: wasmtime::Memory,
) -> Result<()> {
    use crate::fs_watch::{AGAIN, BADF, FAULT, INVAL, NOBUFS, Read};
    let state = namespace.clone();
    linker.func_wrap(
        "runtime_fs",
        "watch_open",
        move |mut caller: Caller<'_, Host>, fd: i32, flags: i32, out: i32| -> Result<i32> {
            let memory = memory(&mut caller)?;
            let Some(output) = span(memory.len(&caller), out, 4) else {
                return Ok(FAULT);
            };
            if flags as u32 & !1 != 0 {
                return Ok(INVAL);
            }
            let mut state = state.lock().unwrap();
            state.initialize(&mut caller)?;
            let node = if let Some(inode) = caller.data().processes.file_inode(fd) {
                drop(state);
                inode
            } else {
                // Pipes and terminals are runtime_proc streams, not files or directories.
                if caller.data().processes.owns(fd) {
                    return Ok(INVAL);
                }
                let Some(&actual) = state.files.get(&fd) else {
                    return Ok(BADF);
                };
                drop(state);
                match descriptor_node(&stat, &mut caller, scratch, actual)? {
                    Ok(node) => node,
                    Err(errno) => return Ok(errno),
                }
            };
            match caller.data_mut().watches.open(node, flags & 1 != 0) {
                Ok(id) => {
                    store_word(&memory, &mut caller, output.start, id)?;
                    Ok(0)
                }
                Err(errno) => Ok(errno),
            }
        },
    )?;
    linker.func_wrap(
        "runtime_fs",
        "watch_ready",
        |caller: Caller<'_, Host>| -> i32 { i32::from(caller.data().watches.ready()) },
    )?;
    linker.func_wrap(
        "runtime_fs",
        "watch_read",
        |mut caller: Caller<'_, Host>, id: i32, buf: i32, len: i32, out: i32| -> Result<i32> {
            let memory = memory(&mut caller)?;
            let size = memory.len(&caller);
            let (Some(buffer), Some(output)) =
                (span(size, buf, len as u32 as usize), span(size, out, 4))
            else {
                return Ok(FAULT);
            };
            if overlaps(&buffer, &output) {
                return Ok(INVAL);
            }
            let (errno, written) = match caller.data_mut().watches.read(id as u32, buffer.len()) {
                Read::Records(bytes) => {
                    memory
                        .write(&mut caller, buffer.start, &bytes)
                        .context("validated watch buffer")?;
                    (0, bytes.len() as u32)
                }
                Read::Short(needed) => (NOBUFS, needed),
                Read::Errno(errno) => return Ok(errno),
            };
            store_word(&memory, &mut caller, output.start, written)?;
            Ok(errno)
        },
    )?;
    linker.func_wrap(
        "runtime_fs",
        "watch_next",
        |mut caller: Caller<'_, Host>, out_id: i32, buf: i32, len: i32, out: i32| -> Result<i32> {
            let memory = memory(&mut caller)?;
            let size = memory.len(&caller);
            let (Some(id_word), Some(buffer), Some(output)) = (
                span(size, out_id, 4),
                span(size, buf, len as u32 as usize),
                span(size, out, 4),
            ) else {
                return Ok(FAULT);
            };
            if overlaps(&id_word, &output)
                || overlaps(&buffer, &id_word)
                || overlaps(&buffer, &output)
            {
                return Ok(INVAL);
            }
            store_word(&memory, &mut caller, id_word.start, 0)?;
            let Some((id, read)) = caller.data_mut().watches.next(buffer.len()) else {
                return Ok(AGAIN);
            };
            store_word(&memory, &mut caller, id_word.start, id)?;
            let (errno, written) = match read {
                Read::Records(bytes) => {
                    memory
                        .write(&mut caller, buffer.start, &bytes)
                        .context("validated watch buffer")?;
                    (0, bytes.len() as u32)
                }
                Read::Short(needed) => (NOBUFS, needed),
                Read::Errno(errno) => (errno, 0),
            };
            store_word(&memory, &mut caller, output.start, written)?;
            Ok(errno)
        },
    )?;
    linker.func_wrap(
        "runtime_fs",
        "watch_close",
        |mut caller: Caller<'_, Host>, id: i32| -> i32 {
            caller.data_mut().watches.close(id as u32)
        },
    )?;
    Ok(())
}
