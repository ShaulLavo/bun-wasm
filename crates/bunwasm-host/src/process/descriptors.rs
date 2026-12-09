//! Process descriptors share open descriptions across dup and spawn. WASI's
//! stdio adapters hold weak references, so closing the last descriptor publishes
//! EOF immediately rather than waiting for the instance's WasiCtx to be dropped.
use std::collections::{BinaryHeap, HashMap};
use std::fs::FileTimes;
use std::io::{self, Seek, SeekFrom};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileExt, MetadataExt};
use std::pin::Pin;
use std::sync::{Arc, Mutex, Weak};
use std::task::{Context, Poll, Waker};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use wasmtime_wasi::cli::{IsTerminal, StdinStream, StdoutStream};

use super::{
    AGAIN, BADF, INVAL, IO, NOTCAPABLE, NOTDIR, NOTSUP, PIPE, pipe::Pipe, stdin::SharedInput,
};
use crate::net::Notify;

const EACCES: i32 = -2;
const ESPIPE: i32 = -70;
const ALL_FILE_RIGHTS: u64 = (1u64 << 29) - 1;
const RIGHT_DATASYNC: u64 = 1 << 0;
const RIGHT_READ: u64 = 1 << 1;
const RIGHT_SEEK: u64 = 1 << 2;
const RIGHT_SET_FLAGS: u64 = 1 << 3;
const RIGHT_SYNC: u64 = 1 << 4;
const RIGHT_TELL: u64 = 1 << 5;
const RIGHT_WRITE: u64 = 1 << 6;
const RIGHT_ADVISE: u64 = 1 << 7;
const RIGHT_ALLOCATE: u64 = 1 << 8;
const RIGHT_READDIR: u64 = 1 << 14;
const RIGHT_FILESTAT_GET: u64 = 1 << 21;
const RAW_DIR_SUPPORTED_RIGHTS: u64 = RIGHT_READDIR | RIGHT_FILESTAT_GET | RIGHT_ADVISE;
const RIGHT_SET_SIZE: u64 = 1 << 22;
const RIGHT_SET_TIMES: u64 = 1 << 23;
const RIGHT_POLL: u64 = 1 << 27;
const RIGHTS_SET_MODE: u64 = (1u64 << 32) | (1u64 << 33);
const FDFLAG_APPEND: u16 = 1 << 0;
const FDFLAG_DSYNC: u16 = 1 << 1;
const FDFLAG_NONBLOCK: u16 = 1 << 2;
const FDFLAG_RSYNC: u16 = 1 << 3;
const FDFLAG_SYNC: u16 = 1 << 4;
const MUTABLE_FDFLAGS: u16 = FDFLAG_APPEND | FDFLAG_NONBLOCK;
const SYNCHRONOUS_FDFLAGS: u16 = FDFLAG_DSYNC | FDFLAG_RSYNC | FDFLAG_SYNC;
const VALID_FDFLAGS: u16 = MUTABLE_FDFLAGS | SYNCHRONOUS_FDFLAGS;
const O_DIRECTORY: i32 = 2;
const O_TRUNC: i32 = 8;

/// Matches Waffle's `descriptorFlagError`: unknown bits are `EINVAL` (28),
/// unsupported synchronous flags (`DSYNC`, `RSYNC`, `SYNC`) are `ENOTSUP` (58).
pub(crate) fn descriptor_flag_error(flags: u16, current: u16) -> i32 {
    if flags & !VALID_FDFLAGS != 0 {
        return 28;
    }
    if (flags ^ current) & SYNCHRONOUS_FDFLAGS != 0 {
        return 58;
    }
    0
}

struct SharedFile {
    file: Mutex<std::fs::File>,
    fdflags: Mutex<u16>,
    writable: bool,
}

#[derive(Clone, Copy)]
struct FileRights {
    base: u64,
    inheriting: u64,
}

fn set_fd_status_flags(file: &std::fs::File, append: bool, nonblock: bool) -> bool {
    let raw = file.as_raw_fd();
    // SAFETY: `raw` is a live owned file descriptor held by `file`.
    let current = unsafe { libc::fcntl(raw, libc::F_GETFL) };
    if current < 0 {
        return false;
    }
    let mut next = current & !(libc::O_APPEND | libc::O_NONBLOCK);
    if append {
        next |= libc::O_APPEND;
    }
    if nonblock {
        next |= libc::O_NONBLOCK;
    }
    // SAFETY: `raw` is a live owned file descriptor held by `file`.
    unsafe { libc::fcntl(raw, libc::F_SETFL, next) >= 0 }
}

fn map_reopen_error(error: &io::Error) -> i32 {
    match error.raw_os_error() {
        Some(libc::EACCES | libc::EPERM | libc::EROFS) => EACCES,
        Some(libc::ENOTDIR) => NOTDIR,
        Some(libc::EINVAL) => INVAL,
        _ => IO,
    }
}

fn map_open_errno(raw: i32) -> i32 {
    match raw {
        libc::EACCES | libc::EPERM | libc::EROFS => EACCES,
        libc::EEXIST => -20,
        libc::ENOENT => -44,
        libc::ENOTDIR => NOTDIR,
        libc::EISDIR => -31,
        libc::ELOOP => -32,
        libc::ENAMETOOLONG => -37,
        libc::EINVAL => INVAL,
        _ => IO,
    }
}

#[cfg(target_os = "linux")]
const DIR_TRAVERSE_FLAGS: libc::c_int =
    libc::O_PATH | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
#[cfg(target_os = "macos")]
const DIR_TRAVERSE_FLAGS: libc::c_int =
    libc::O_SEARCH | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
const DIR_TRAVERSE_FLAGS: libc::c_int =
    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;

fn step_open_dir(
    dir: std::os::fd::BorrowedFd<'_>,
    name: &[u8],
) -> Result<std::os::fd::OwnedFd, i32> {
    use std::os::fd::{AsRawFd, FromRawFd};
    let cname = std::ffi::CString::new(name).map_err(|_| INVAL)?;
    // SAFETY: `dir` is a live borrowed descriptor and `cname` is NUL-terminated.
    let raw = unsafe { libc::openat(dir.as_raw_fd(), cname.as_ptr(), DIR_TRAVERSE_FLAGS) };
    if raw < 0 {
        let err = io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::EIO);
        return Err(map_open_errno(err));
    }
    // SAFETY: `raw` is a newly opened owned descriptor.
    Ok(unsafe { std::os::fd::OwnedFd::from_raw_fd(raw) })
}

fn open_dir_leaf(
    parent: std::os::fd::BorrowedFd<'_>,
    cname: &std::ffi::CStr,
    want_readdir: bool,
) -> Result<std::fs::File, i32> {
    use std::os::fd::{AsRawFd, FromRawFd};
    let rdonly = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    // SAFETY: `parent` is live and `cname` is NUL-terminated.
    let raw = unsafe { libc::openat(parent.as_raw_fd(), cname.as_ptr(), rdonly) };
    if raw >= 0 {
        // SAFETY: `raw` is a newly opened owned descriptor.
        return Ok(unsafe { std::fs::File::from_raw_fd(raw) });
    }
    let err = io::Error::last_os_error()
        .raw_os_error()
        .unwrap_or(libc::EIO);
    if err == libc::EACCES && !want_readdir {
        // SAFETY: `parent` is live and `cname` is NUL-terminated.
        let search_raw =
            unsafe { libc::openat(parent.as_raw_fd(), cname.as_ptr(), DIR_TRAVERSE_FLAGS) };
        if search_raw >= 0 {
            // SAFETY: `search_raw` is a newly opened owned descriptor.
            return Ok(unsafe { std::fs::File::from_raw_fd(search_raw) });
        }
    }
    Err(map_open_errno(err))
}

fn wasi_dirent_type(d_type: u8) -> u8 {
    match d_type {
        libc::DT_BLK => 1,
        libc::DT_CHR => 2,
        libc::DT_DIR => 3,
        libc::DT_REG => 4,
        libc::DT_SOCK => 6,
        libc::DT_LNK => 7,
        _ => 0,
    }
}

/// Reads the directory once for one page: `.` and `..`, and the `reach` entries after `after` in
/// name order. Names are compared where `readdir` returned them and copied only when they enter
/// the page, so a read never copies a name the page cannot reach.
fn read_dir_page<'a>(
    file: &std::fs::File,
    after: Option<&'a [u8]>,
    reach: usize,
) -> Result<DirPage<'a>, i32> {
    // SAFETY: `file` holds a live directory descriptor; `F_DUPFD_CLOEXEC` creates an owned dup.
    let dup = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 0) };
    if dup < 0 {
        return Err(IO);
    }
    // SAFETY: `dup` is a freshly duplicated owned descriptor transferred to `fdopendir`.
    let dirp = unsafe { libc::fdopendir(dup) };
    if dirp.is_null() {
        let err = io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::EIO);
        // SAFETY: `fdopendir` failed so `dup` is still owned by us.
        unsafe { libc::close(dup) };
        return Err(map_open_errno(err));
    }
    // SAFETY: `dirp` is a valid open `DIR*`.
    unsafe { libc::rewinddir(dirp) };
    let mut page = DirPage::new(after, reach);
    loop {
        // SAFETY: `dirp` is exclusively owned by this call.
        let ent = unsafe { libc::readdir(dirp) };
        if ent.is_null() {
            break;
        }
        // SAFETY: `ent` is non-null and `d_name` is a NUL-terminated C string that stays valid
        // until the next `readdir` on `dirp`; `offer` copies what it keeps.
        let name = unsafe { std::ffi::CStr::from_ptr((*ent).d_name.as_ptr()) }.to_bytes();
        // SAFETY: `ent` is non-null.
        let (ino, d_type) = unsafe { ((*ent).d_ino, wasi_dirent_type((*ent).d_type)) };
        page.offer(name, ino, d_type);
    }
    // SAFETY: `dirp` is valid and closed once here.
    unsafe { libc::closedir(dirp) };
    Ok(page)
}

#[cfg(target_os = "linux")]
fn reopen_inode_file(
    file: &std::fs::File,
    want_read: bool,
    want_write: bool,
    truncate: bool,
) -> Result<std::fs::File, i32> {
    let path = format!("/proc/self/fd/{}", file.as_raw_fd());
    std::fs::OpenOptions::new()
        .read(want_read || (!want_write && !truncate))
        .write(want_write || truncate)
        .truncate(truncate)
        .open(&path)
        .map_err(|error| map_reopen_error(&error))
}

#[cfg(target_os = "macos")]
fn reopen_inode_file(
    file: &std::fs::File,
    want_read: bool,
    want_write: bool,
    truncate: bool,
) -> Result<std::fs::File, i32> {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::OpenOptionsExt;

    let original = file.metadata().map_err(|error| map_reopen_error(&error))?;
    let mut buf = [0u8; libc::PATH_MAX as usize];
    // SAFETY: `file` holds a live fd and `buf` has length `PATH_MAX` as required by `F_GETPATH`.
    if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETPATH, buf.as_mut_ptr()) } < 0 {
        return Err(IO);
    }
    let len = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    let path = std::ffi::OsStr::from_bytes(&buf[..len]);
    // Open without truncation and with O_NONBLOCK first so a renamed path cannot truncate or block on a swapped node.
    let reopened = std::fs::OpenOptions::new()
        .read(want_read || (!want_write && !truncate))
        .write(want_write || truncate)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|error| map_reopen_error(&error))?;
    let opened_meta = reopened
        .metadata()
        .map_err(|error| map_reopen_error(&error))?;
    if !opened_meta.is_file()
        || opened_meta.dev() != original.dev()
        || opened_meta.ino() != original.ino()
    {
        return Err(IO);
    }
    if !set_fd_status_flags(&reopened, false, false) {
        return Err(IO);
    }
    if truncate {
        reopened
            .set_len(0)
            .map_err(|error| map_reopen_error(&error))?;
    }
    Ok(reopened)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn reopen_inode_file(
    _file: &std::fs::File,
    _want_read: bool,
    _want_write: bool,
    _truncate: bool,
) -> Result<std::fs::File, i32> {
    Err(NOTSUP)
}

fn file_at_eof(file: &mut std::fs::File) -> Result<bool, i32> {
    let size = file.metadata().map_err(|_| IO)?.len();
    let pos = file.stream_position().map_err(|_| IO)?;
    Ok(size.saturating_sub(pos) == 0)
}

fn unix_ns(secs: i64, nsecs: i64) -> u64 {
    if secs < 0 {
        return 0;
    }
    (secs as u64)
        .saturating_mul(1_000_000_000)
        .saturating_add(nsecs.max(0) as u64)
}

pub type Descriptors = HashMap<i32, Arc<Endpoint>>;
struct Writer {
    stream: Pin<Box<dyn AsyncWrite + Send + Sync>>,
    flushing: bool,
    error: Option<io::Error>,
}
impl Writer {
    fn flush(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if let Some(error) = self.error.take() {
            return Poll::Ready(Err(error));
        }
        let result = std::task::ready!(self.stream.as_mut().poll_flush(cx));
        self.flushing = false;
        Poll::Ready(result)
    }
    fn write(&mut self, cx: &mut Context<'_>, bytes: &[u8]) -> Poll<io::Result<usize>> {
        if self.flushing || self.error.is_some() {
            std::task::ready!(self.flush(cx))?;
        }
        let count = std::task::ready!(self.stream.as_mut().poll_write(cx, bytes))?;
        self.flushing = true;
        // Preserve the accepted byte count even if a later flush fails. That
        // error is returned on the next operation, never by replaying bytes.
        if let Poll::Ready(Err(error)) = self.flush(cx) {
            self.error = Some(error);
        }
        Poll::Ready(Ok(count))
    }
}

struct PipeHandle {
    pipe: Pipe,
    writer: bool,
}
impl Drop for PipeHandle {
    fn drop(&mut self) {
        if self.writer {
            self.pipe.close_writer();
        } else {
            self.pipe.close_reader();
        }
    }
}

struct SharedOutput {
    writer: Mutex<Writer>,
    terminal: bool,
}

struct SharedNull {
    fdflags: Mutex<u16>,
}

struct SharedDir {
    file: Mutex<std::fs::File>,
    /// Readdir cookies, shared by every descriptor on this open directory description.
    cursor: Mutex<DirCursor>,
}

/// The readdir cookies of one open directory, issued as Waffle's browser `fd_readdir` issues
/// them. Past `.` (1) and `..` (2), a cookie names the entry it follows, and a read continues
/// after that name in name order, so unlinking or adding any entry between reads, the cookie's
/// own included, neither skips nor repeats an entry that stays in the directory. Cookies stay
/// valid while the description is open.
#[derive(Default)]
struct DirCursor {
    /// The name each issued cookie continues after, at `cookie - FIRST`.
    names: Vec<Arc<[u8]>>,
    /// The cookie issued for each name. Keys share their allocation with `names`.
    cookies: HashMap<Arc<[u8]>, u64>,
}

impl DirCursor {
    /// The cookie that continues after `.`.
    const DOT: u64 = 1;
    /// The cookie that continues after `..`.
    const DOTDOT: u64 = 2;
    /// The first cookie past `.` and `..`.
    const FIRST: u64 = 3;

    /// The name a read at `cookie` continues after: `None` at or before `..`, and EINVAL for a
    /// cookie this description never issued.
    fn resume_after(&self, cookie: u64) -> Result<Option<Arc<[u8]>>, i32> {
        if cookie < Self::FIRST {
            return Ok(None);
        }
        let index = usize::try_from(cookie - Self::FIRST).map_err(|_| INVAL)?;
        self.names.get(index).cloned().map(Some).ok_or(INVAL)
    }

    fn cookie_for(&mut self, name: &[u8]) -> u64 {
        if let Some(cookie) = self.cookies.get(name) {
            return *cookie;
        }
        let cookie = Self::FIRST + self.names.len() as u64;
        let name: Arc<[u8]> = Arc::from(name);
        self.names.push(Arc::clone(&name));
        self.cookies.insert(name, cookie);
        cookie
    }
}

/// A listed entry: name, inode and WASI d_type. Names are unique, so entries order by name.
type DirEntry = (Vec<u8>, u64, u8);

/// A dirent header: d_next (u64), d_ino (u64), d_namlen (u32), d_type (u8) and padding.
const DIRENT_HEADER: usize = 24;
/// The smallest whole dirent: a header and a one-byte name.
const SMALLEST_DIRENT: usize = DIRENT_HEADER + 1;

/// The entries a page can reach. Every entry takes at least `SMALLEST_DIRENT` bytes, so a page of
/// `len` bytes writes at most `len / SMALLEST_DIRENT + 1` of them, the last perhaps cut short.
fn page_reach(len: usize) -> usize {
    len / SMALLEST_DIRENT + 1
}

/// One page of a directory, gathered while it is read.
struct DirPage<'a> {
    after: Option<&'a [u8]>,
    reach: usize,
    /// The inode and type of `.` and `..`, when the directory listed them.
    dots: [Option<(u64, u8)>; 2],
    /// The `reach` smallest names after `after` seen so far, largest on top.
    entries: BinaryHeap<DirEntry>,
}

impl<'a> DirPage<'a> {
    fn new(after: Option<&'a [u8]>, reach: usize) -> Self {
        Self {
            after,
            reach,
            dots: [None; 2],
            // `reach` follows the guest's buffer length, not the directory, so the heap grows only
            // with the entries the directory really has.
            entries: BinaryHeap::new(),
        }
    }

    fn offer(&mut self, name: &[u8], ino: u64, d_type: u8) {
        if let Some(dot) = [&b"."[..], b".."].iter().position(|dot| *dot == name) {
            self.dots[dot] = Some((ino, d_type));
            return;
        }
        if self.after.is_some_and(|after| name <= after) {
            return;
        }
        if self.entries.len() >= self.reach {
            if self
                .entries
                .peek()
                .is_some_and(|top| name >= top.0.as_slice())
            {
                return;
            }
            self.entries.pop();
        }
        self.entries.push((name.to_vec(), ino, d_type));
    }
}

/// The `.` and `..` of one page, and its entries in name order, each name once.
type UniquePage = ([Option<(u64, u8)>; 2], Vec<DirEntry>);

/// Reads one page of `wanted` entries with `read`, each name once. A directory changing during
/// the scan can make `readdir` return a name twice. Both copies then take a place in the page's
/// reach, and dropping one leaves the page short, which the guest reads as the end of the
/// listing. So a full page that lost entries to duplicates is read again with room for them.
/// That rare case pays for the extra read; a page without duplicates is read once.
fn unique_page<'a>(
    wanted: usize,
    mut read: impl FnMut(usize) -> Result<DirPage<'a>, i32>,
) -> Result<UniquePage, i32> {
    let mut reach = wanted;
    loop {
        let page = read(reach)?;
        let filled = page.entries.len() == reach;
        let mut entries = page.entries.into_sorted_vec();
        entries.dedup_by(|a, b| a.0 == b.0);
        if !filled || entries.len() >= wanted {
            return Ok((page.dots, entries));
        }
        reach += wanted - entries.len();
    }
}

/// The part of a readdir buffer still to fill. An entry that does not fit is cut short, and
/// the guest asks for it again with the cookie of the last whole entry.
struct DirentWriter<'a> {
    buf: &'a mut [u8],
    offset: usize,
}

impl DirentWriter<'_> {
    /// `false` once the buffer is full.
    fn write(&mut self, d_next: u64, ino: u64, d_type: u8, name: &[u8]) -> bool {
        let mut header = [0u8; DIRENT_HEADER];
        header[0..8].copy_from_slice(&d_next.to_le_bytes());
        header[8..16].copy_from_slice(&ino.to_le_bytes());
        header[16..20].copy_from_slice(&(name.len() as u32).to_le_bytes());
        header[20] = d_type;
        for bytes in [&header[..], name] {
            let len = bytes.len().min(self.buf.len() - self.offset);
            self.buf[self.offset..self.offset + len].copy_from_slice(&bytes[..len]);
            self.offset += len;
        }
        self.offset < self.buf.len()
    }
}

enum Stream {
    Input(SharedInput),
    Output(Arc<SharedOutput>),
    Null(Arc<SharedNull>),
    Dir(Arc<SharedDir>),
    File(Arc<SharedFile>),
}

impl Stream {
    fn clone_description(&self) -> Self {
        match self {
            Self::Input(input) => Self::Input(input.clone()),
            Self::Output(output) => Self::Output(Arc::clone(output)),
            Self::Null(null) => Self::Null(Arc::clone(null)),
            Self::Dir(dir) => Self::Dir(Arc::clone(dir)),
            Self::File(file) => Self::File(Arc::clone(file)),
        }
    }
}

pub struct Endpoint {
    stream: Stream,
    pipe: Option<Arc<PipeHandle>>,
    rights: Mutex<FileRights>,
}

impl Endpoint {
    pub fn input(input: SharedInput, pipe: Option<Pipe>) -> Arc<Self> {
        Arc::new(Self {
            stream: Stream::Input(input),
            pipe: pipe.map(|pipe| {
                Arc::new(PipeHandle {
                    pipe,
                    writer: false,
                })
            }),
            rights: Mutex::new(FileRights {
                base: RIGHT_READ | RIGHT_POLL,
                inheriting: 0,
            }),
        })
    }

    pub fn output(output: Arc<dyn StdoutStream + Sync>, pipe: Option<Pipe>) -> Arc<Self> {
        Arc::new(Self {
            stream: Stream::Output(Arc::new(SharedOutput {
                writer: Mutex::new(Writer {
                    stream: Box::into_pin(output.async_stream()),
                    flushing: false,
                    error: None,
                }),
                terminal: output.is_terminal(),
            })),
            pipe: pipe.map(|pipe| Arc::new(PipeHandle { pipe, writer: true })),
            rights: Mutex::new(FileRights {
                base: RIGHT_WRITE | RIGHT_POLL,
                inheriting: 0,
            }),
        })
    }

    pub fn null(rights_base: u64, rights_inheriting: u64, fdflags: u16) -> Arc<Self> {
        Arc::new(Self {
            stream: Stream::Null(Arc::new(SharedNull {
                fdflags: Mutex::new(fdflags & MUTABLE_FDFLAGS),
            })),
            pipe: None,
            rights: Mutex::new(FileRights {
                base: rights_base & ALL_FILE_RIGHTS,
                inheriting: rights_inheriting & ALL_FILE_RIGHTS,
            }),
        })
    }

    pub fn file(
        file: std::fs::File,
        rights_base: u64,
        rights_inheriting: u64,
        fdflags: u16,
        writable: bool,
    ) -> Arc<Self> {
        let append = (fdflags & FDFLAG_APPEND) != 0 && writable;
        let nonblock = (fdflags & FDFLAG_NONBLOCK) != 0;
        if append || nonblock {
            let _ = set_fd_status_flags(&file, append, nonblock);
        }
        Arc::new(Self {
            stream: Stream::File(Arc::new(SharedFile {
                file: Mutex::new(file),
                fdflags: Mutex::new(fdflags & MUTABLE_FDFLAGS),
                writable,
            })),
            pipe: None,
            rights: Mutex::new(FileRights {
                base: rights_base,
                inheriting: rights_inheriting,
            }),
        })
    }

    /// Duplicates a descriptor entry, sharing the open description while giving
    /// the duplicate independent descriptor rights.
    pub fn duplicate(self: &Arc<Self>) -> Arc<Self> {
        let copied = *self.rights.lock().unwrap();
        Arc::new(Self {
            stream: self.stream.clone_description(),
            pipe: self.pipe.as_ref().map(Arc::clone),
            rights: Mutex::new(copied),
        })
    }

    pub fn dir(file: std::fs::File, rights_base: u64, _rights_inheriting: u64) -> Arc<Self> {
        Arc::new(Self {
            stream: Stream::Dir(Arc::new(SharedDir {
                file: Mutex::new(file),
                cursor: Mutex::default(),
            })),
            pipe: None,
            rights: Mutex::new(FileRights {
                base: rights_base & RAW_DIR_SUPPORTED_RIGHTS,
                inheriting: 0,
            }),
        })
    }

    fn check_raw_dir_create(
        parent_fd: std::os::fd::BorrowedFd<'_>,
        cname: &std::ffi::CStr,
        oflags: i32,
        trailing_dir: bool,
    ) -> Result<(), i32> {
        use std::os::fd::AsRawFd;
        if oflags & 1 == 0 {
            return Ok(());
        }
        let mut st = std::mem::MaybeUninit::<libc::stat>::uninit();
        // SAFETY: `parent_fd` is live, `cname` is NUL-terminated, and `st` is valid storage.
        let exists = unsafe {
            libc::fstatat(
                parent_fd.as_raw_fd(),
                cname.as_ptr(),
                st.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            ) == 0
        };
        if exists && oflags & 4 != 0 {
            return Err(-20);
        }
        if !exists && trailing_dir {
            return Err(-44);
        }
        if !exists {
            return Err(INVAL);
        }
        Ok(())
    }

    fn open_raw_directory(
        parent_fd: std::os::fd::BorrowedFd<'_>,
        cname: &std::ffi::CStr,
        oflags: i32,
        trailing_dir: bool,
        rights_base: u64,
        rights_inheriting: u64,
    ) -> Result<Arc<Self>, i32> {
        Self::check_raw_dir_create(parent_fd, cname, oflags, trailing_dir)?;
        if oflags & O_TRUNC != 0 {
            return Err(-31);
        }
        if (rights_base & RIGHT_WRITE) != 0 {
            return Err(EACCES);
        }
        let file = open_dir_leaf(parent_fd, cname, (rights_base & RIGHT_READDIR) != 0)?;
        Ok(Self::dir(file, rights_base, rights_inheriting))
    }

    /// Open a pre-resolved, symlink-free relative path anchored at the live preopen `root_fd`,
    /// preserving raw POSIX pathname bytes (including non-UTF-8 files and directories).
    pub fn open_resolved_raw_entry(
        root_fd: std::os::fd::BorrowedFd<'_>,
        relative: &[u8],
        oflags: i32,
        rights_base: u64,
        rights_inheriting: u64,
        fdflags: u16,
    ) -> Result<Arc<Self>, i32> {
        use std::os::fd::{AsFd, AsRawFd, FromRawFd};
        let trailing_dir = relative.ends_with(b"/");
        let parts: Vec<&[u8]> = relative
            .split(|&b| b == b'/')
            .filter(|part| !part.is_empty() && *part != b".")
            .collect();
        let Some((leaf, parents)) = parts.split_last() else {
            return Err(-31);
        };
        let mut owned_dir: Option<std::os::fd::OwnedFd> = None;
        for parent in parents {
            let base = owned_dir.as_ref().map_or(root_fd, |fd| fd.as_fd());
            owned_dir = Some(step_open_dir(base, parent)?);
        }
        let parent_fd = owned_dir.as_ref().map_or(root_fd, |fd| fd.as_fd());
        let cname = std::ffi::CString::new(*leaf).map_err(|_| INVAL)?;
        if oflags & O_DIRECTORY != 0 || trailing_dir {
            return Self::open_raw_directory(
                parent_fd,
                &cname,
                oflags,
                trailing_dir,
                rights_base,
                rights_inheriting,
            );
        }
        let want_read = (rights_base & RIGHT_READ) != 0;
        let want_write = (rights_base & RIGHT_WRITE) != 0;
        let mut flags = match (want_read, want_write) {
            (true, true) => libc::O_RDWR,
            (false, true) => libc::O_WRONLY,
            _ => libc::O_RDONLY,
        };
        flags |= libc::O_NOFOLLOW | libc::O_CLOEXEC;
        if oflags & 1 != 0 {
            flags |= libc::O_CREAT;
        }
        if oflags & 4 != 0 {
            flags |= libc::O_EXCL;
        }
        if oflags & O_TRUNC != 0 {
            flags |= libc::O_TRUNC;
        }
        if fdflags & FDFLAG_APPEND != 0 {
            flags |= libc::O_APPEND;
        }
        if fdflags & FDFLAG_NONBLOCK != 0 {
            flags |= libc::O_NONBLOCK;
        }
        // SAFETY: `parent_fd` is live and `cname` is NUL-terminated.
        let raw = unsafe { libc::openat(parent_fd.as_raw_fd(), cname.as_ptr(), flags, 0o666) };
        if raw < 0 {
            let err = io::Error::last_os_error()
                .raw_os_error()
                .unwrap_or(libc::EIO);
            return Err(map_open_errno(err));
        }
        // SAFETY: `raw` is a newly opened owned descriptor.
        let file = unsafe { std::fs::File::from_raw_fd(raw) };
        let meta = file.metadata().map_err(|error| map_reopen_error(&error))?;
        if meta.is_dir() {
            if want_write || oflags & O_TRUNC != 0 {
                return Err(-31);
            }
            return Ok(Self::dir(file, rights_base, rights_inheriting));
        }
        let mut effective = rights_base & (ALL_FILE_RIGHTS | RIGHTS_SET_MODE);
        if !want_read {
            effective &= !RIGHT_READ;
        }
        if !want_write {
            effective &= !(RIGHT_WRITE | RIGHT_SET_SIZE | RIGHT_SET_TIMES | RIGHT_ALLOCATE);
        }
        Ok(Self::file(
            file,
            effective,
            rights_inheriting & (ALL_FILE_RIGHTS | RIGHTS_SET_MODE),
            fdflags & MUTABLE_FDFLAGS,
            want_write,
        ))
    }

    /// Reopens a retained descriptor for Waffle's `runtime_fs.fd_reopen_alias`:
    /// streams, directories, and `/dev/null` share their open description with intersected rights,
    /// while regular files open an independent description of the same inode at offset 0.
    pub fn reopen_alias(
        self: &Arc<Self>,
        oflags: i32,
        fdflags: u16,
        rights_base: u64,
    ) -> Result<Arc<Self>, i32> {
        let is_dir = matches!(self.stream, Stream::Dir(_));
        if oflags & O_DIRECTORY != 0 && !is_dir {
            return Err(NOTDIR);
        }
        if oflags & O_TRUNC != 0 && is_dir {
            return Err(-31);
        }
        let flag_err = descriptor_flag_error(fdflags, 0);
        if flag_err != 0 {
            return Err(-flag_err);
        }
        let source_base = self.rights.lock().unwrap().base;
        let Stream::File(open) = &self.stream else {
            let access = if is_dir {
                RIGHT_WRITE
            } else {
                RIGHT_READ | RIGHT_WRITE
            };
            if (rights_base & access & !source_base) != 0
                || (is_dir && rights_base & RIGHT_WRITE != 0)
            {
                return Err(EACCES);
            }
            return Ok(Arc::new(Self {
                stream: self.stream.clone_description(),
                pipe: self.pipe.as_ref().map(Arc::clone),
                rights: Mutex::new(FileRights {
                    base: rights_base & source_base,
                    inheriting: 0,
                }),
            }));
        };
        let want_read = (rights_base & RIGHT_READ) != 0;
        let want_write = (rights_base & RIGHT_WRITE) != 0;
        let truncate = (oflags & O_TRUNC) != 0;
        let reopened =
            reopen_inode_file(&open.file.lock().unwrap(), want_read, want_write, truncate)?;
        let unavailable_mode = rights_base & RIGHTS_SET_MODE & !source_base;
        let mut effective = (rights_base & (ALL_FILE_RIGHTS | RIGHTS_SET_MODE)) & !unavailable_mode;
        if !want_read {
            effective &= !RIGHT_READ;
        }
        if !want_write {
            effective &= !(RIGHT_WRITE | RIGHT_SET_SIZE | RIGHT_SET_TIMES | RIGHT_ALLOCATE);
        }
        Ok(Self::file(
            reopened,
            effective,
            0,
            fdflags & MUTABLE_FDFLAGS,
            want_write,
        ))
    }

    pub fn pair(notify: Arc<Notify>) -> [Arc<Self>; 2] {
        let pipe = Pipe::new(notify);
        [
            Self::input(SharedInput::new(Arc::new(pipe.clone())), Some(pipe.clone())),
            Self::output(Arc::new(pipe.clone()), Some(pipe)),
        ]
    }

    pub fn observe(&self, notify: &Arc<Notify>) {
        if let Some(handle) = &self.pipe {
            handle.pipe.observe(notify);
        }
    }

    pub fn read(&self, buf: &mut [u8], notify: &Arc<Notify>) -> i32 {
        if self.rights.lock().unwrap().base & RIGHT_READ == 0 {
            return NOTCAPABLE;
        }
        match &self.stream {
            Stream::Input(input) => {
                if buf.is_empty() {
                    return 0;
                }
                let waker = Waker::from(notify.clone());
                let mut input = input.clone();
                let mut buffer = ReadBuf::new(buf);
                match Pin::new(&mut input).poll_read(&mut Context::from_waker(&waker), &mut buffer)
                {
                    Poll::Pending => AGAIN,
                    Poll::Ready(Ok(())) => buffer.filled().len() as i32,
                    Poll::Ready(Err(_)) => IO,
                }
            }
            Stream::Null(_) => 0,
            Stream::File(open) => {
                if buf.is_empty() {
                    return 0;
                }
                match io::Read::read(&mut *open.file.lock().unwrap(), buf) {
                    Ok(count) => count as i32,
                    Err(_) => IO,
                }
            }
            Stream::Output(_) | Stream::Dir(_) => NOTCAPABLE,
        }
    }

    pub fn write(&self, bytes: &[u8], notify: &Arc<Notify>) -> i32 {
        if self.rights.lock().unwrap().base & RIGHT_WRITE == 0 {
            return NOTCAPABLE;
        }
        match &self.stream {
            Stream::Output(output) => {
                if bytes.is_empty() {
                    return 0;
                }
                let waker = Waker::from(notify.clone());
                match output
                    .writer
                    .lock()
                    .unwrap()
                    .write(&mut Context::from_waker(&waker), bytes)
                {
                    Poll::Pending => AGAIN,
                    Poll::Ready(Ok(count)) => count as i32,
                    Poll::Ready(Err(error)) if error.kind() == io::ErrorKind::BrokenPipe => PIPE,
                    Poll::Ready(Err(_)) => IO,
                }
            }
            Stream::Null(_) => bytes.len() as i32,
            Stream::File(open) => {
                if bytes.is_empty() {
                    return 0;
                }
                match io::Write::write(&mut *open.file.lock().unwrap(), bytes) {
                    Ok(count) => count as i32,
                    Err(_) => IO,
                }
            }
            Stream::Input(_) | Stream::Dir(_) => NOTCAPABLE,
        }
    }

    pub fn readiness(&self, write: bool, notify: &Arc<Notify>) -> (bool, bool) {
        let base = self.rights.lock().unwrap().base;
        let required = if write { RIGHT_WRITE } else { RIGHT_READ };
        if base & required == 0 {
            return (false, false);
        }
        match (&self.stream, write) {
            (Stream::Input(input), false) => {
                let waker = Waker::from(notify.clone());
                (
                    input
                        .poll_ready(&mut Context::from_waker(&waker))
                        .is_ready(),
                    input.closed(),
                )
            }
            (Stream::Output(_), true) => self
                .pipe
                .as_ref()
                .map_or((true, false), |handle| handle.pipe.write_readiness()),
            (Stream::Null(_), false) => (true, true),
            (Stream::Null(_), true) => (true, false),
            (Stream::File(open), false) => {
                let mut file = open.file.lock().unwrap();
                (true, file_at_eof(&mut file).unwrap_or(false))
            }
            (Stream::File(_), true) => (true, false),
            _ => (false, false),
        }
    }

    pub fn poll_readiness(
        &self,
        write: bool,
        notify: &Arc<Notify>,
    ) -> Result<(bool, bool, u64), i32> {
        let base = self.rights.lock().unwrap().base;
        let required = if write { RIGHT_WRITE } else { RIGHT_READ };
        if base & required == 0 {
            return Err(NOTCAPABLE);
        }
        match (&self.stream, write) {
            (Stream::File(open), false) => {
                let mut file = open.file.lock().unwrap();
                Ok((true, file_at_eof(&mut file)?, 1))
            }
            (Stream::File(_), true) | (Stream::Null(_), true) => Ok((true, false, 1)),
            (Stream::Null(_), false) => Ok((true, true, 0)),
            _ => {
                let (ready, hungup) = self.readiness(write, notify);
                Ok((ready, hungup, u64::from(ready)))
            }
        }
    }

    pub fn fdstat(&self) -> (u8, u16, u64, u64) {
        let rights = *self.rights.lock().unwrap();
        let fdflags = match &self.stream {
            Stream::File(open) => *open.fdflags.lock().unwrap(),
            Stream::Null(open) => *open.fdflags.lock().unwrap(),
            Stream::Input(_) | Stream::Output(_) | Stream::Dir(_) => 0,
        };
        (self.filetype(), fdflags, rights.base, rights.inheriting)
    }

    pub fn is_file(&self) -> bool {
        matches!(self.stream, Stream::File(_))
    }

    pub fn is_null(&self) -> bool {
        matches!(self.stream, Stream::Null(_))
    }

    pub fn is_dir(&self) -> bool {
        matches!(self.stream, Stream::Dir(_))
    }

    pub fn readdir(&self, buf: &mut [u8], cookie: u64) -> Result<usize, i32> {
        let Stream::Dir(open) = &self.stream else {
            return Err(NOTDIR);
        };
        if self.rights.lock().unwrap().base & RIGHT_READDIR == 0 {
            return Err(NOTCAPABLE);
        }
        // The cookie is checked before the directory is read, and the directory is read before
        // anything is written, so every buffer size gets the same error. A call that can write
        // nothing returns before issuing a cookie.
        let mut cursor = open.cursor.lock().unwrap();
        let after = cursor.resume_after(cookie)?;
        let file = open.file.lock().unwrap();
        let (dots, entries) = unique_page(page_reach(buf.len()), |reach| {
            read_dir_page(&file, after.as_deref(), reach)
        })?;
        drop(file);
        if buf.is_empty() {
            return Ok(0);
        }
        let mut writer = DirentWriter { buf, offset: 0 };
        for (d_next, dot, found) in [
            (DirCursor::DOT, &b"."[..], dots[0]),
            (DirCursor::DOTDOT, b"..", dots[1]),
        ] {
            let Some((ino, d_type)) = found else {
                continue;
            };
            if cookie < d_next && !writer.write(d_next, ino, d_type, dot) {
                return Ok(writer.offset);
            }
        }
        for (name, ino, d_type) in &entries {
            if !writer.write(cursor.cookie_for(name), *ino, *d_type, name) {
                break;
            }
        }
        Ok(writer.offset)
    }

    pub fn file_inode(&self) -> Option<u64> {
        let Stream::File(open) = &self.stream else {
            return None;
        };
        open.file
            .lock()
            .unwrap()
            .metadata()
            .ok()
            .map(|meta| crate::fs_watch::node_identity(&meta))
    }

    pub fn seek(&self, offset: i64, whence: i32) -> Result<u64, i32> {
        let Stream::File(open) = &self.stream else {
            return Err(ESPIPE);
        };
        if self.rights.lock().unwrap().base & RIGHT_SEEK == 0 {
            return Err(NOTCAPABLE);
        }
        let target = match whence {
            0 => SeekFrom::Start(u64::try_from(offset).map_err(|_| INVAL)?),
            1 => SeekFrom::Current(offset),
            2 => SeekFrom::End(offset),
            _ => return Err(INVAL),
        };
        open.file.lock().unwrap().seek(target).map_err(|error| {
            if error.kind() == io::ErrorKind::InvalidInput {
                INVAL
            } else {
                IO
            }
        })
    }

    pub fn tell(&self) -> Result<u64, i32> {
        let Stream::File(open) = &self.stream else {
            return Err(ESPIPE);
        };
        if self.rights.lock().unwrap().base & RIGHT_TELL == 0 {
            return Err(NOTCAPABLE);
        }
        open.file.lock().unwrap().stream_position().map_err(|_| IO)
    }

    fn file_with_rights(&self, required: u64) -> Result<&SharedFile, i32> {
        let Stream::File(open) = &self.stream else {
            return Err(NOTCAPABLE);
        };
        if self.rights.lock().unwrap().base & required != required {
            return Err(NOTCAPABLE);
        }
        Ok(open)
    }

    pub fn pread(&self, buf: &mut [u8], offset: u64) -> i32 {
        let open = match self.file_with_rights(RIGHT_READ | RIGHT_SEEK) {
            Ok(open) => open,
            Err(err) => return err,
        };
        if buf.is_empty() {
            return 0;
        }
        open.file
            .lock()
            .unwrap()
            .read_at(buf, offset)
            .map_or(IO, |count| count as i32)
    }

    pub fn pwrite(&self, bytes: &[u8], offset: u64) -> i32 {
        let open = match self.file_with_rights(RIGHT_WRITE | RIGHT_SEEK) {
            Ok(open) => open,
            Err(err) => return err,
        };
        if bytes.is_empty() {
            return 0;
        }
        open.file
            .lock()
            .unwrap()
            .write_at(bytes, offset)
            .map_or(IO, |count| count as i32)
    }

    pub fn advise(&self) -> i32 {
        if self.rights.lock().unwrap().base & RIGHT_ADVISE == 0 {
            return NOTCAPABLE;
        }
        0
    }

    pub fn sync(&self, data_only: bool) -> i32 {
        let required = if data_only {
            RIGHT_DATASYNC
        } else {
            RIGHT_SYNC
        };
        if self.rights.lock().unwrap().base & required == 0 {
            return NOTCAPABLE;
        }
        match &self.stream {
            Stream::Null(_) => 0,
            Stream::File(open) => {
                let guard = open.file.lock().unwrap();
                let result = if data_only {
                    guard.sync_data()
                } else {
                    guard.sync_all()
                };
                if result.is_ok() { 0 } else { IO }
            }
            _ => NOTCAPABLE,
        }
    }

    pub fn set_size(&self, size: u64) -> i32 {
        let Stream::File(open) = &self.stream else {
            return NOTCAPABLE;
        };
        if !open.writable || self.rights.lock().unwrap().base & RIGHT_SET_SIZE == 0 {
            return NOTCAPABLE;
        }
        if open.file.lock().unwrap().set_len(size).is_ok() {
            0
        } else {
            IO
        }
    }

    pub fn allocate(&self, offset: u64, len: u64) -> i32 {
        let Stream::File(open) = &self.stream else {
            return NOTCAPABLE;
        };
        if !open.writable || self.rights.lock().unwrap().base & RIGHT_ALLOCATE == 0 {
            return NOTCAPABLE;
        }
        if offset.checked_add(len).is_none() {
            return INVAL;
        }
        // Match Wasmtime's preview1 `fd_allocate` rather than extending sparsely with `set_len`.
        NOTSUP
    }

    pub fn set_flags(&self, flags: u16) -> i32 {
        if self.rights.lock().unwrap().base & RIGHT_SET_FLAGS == 0 {
            return NOTCAPABLE;
        }
        if flags & !MUTABLE_FDFLAGS != 0 {
            return INVAL;
        }
        match &self.stream {
            Stream::Null(open) => {
                *open.fdflags.lock().unwrap() = flags & MUTABLE_FDFLAGS;
                0
            }
            Stream::File(open) => {
                let mut fdflags = open.fdflags.lock().unwrap();
                let append = (flags & FDFLAG_APPEND) != 0;
                let nonblock = (flags & FDFLAG_NONBLOCK) != 0;
                if !set_fd_status_flags(&open.file.lock().unwrap(), append, nonblock) {
                    return IO;
                }
                *fdflags = flags & MUTABLE_FDFLAGS;
                0
            }
            _ => NOTCAPABLE,
        }
    }

    pub fn set_rights(&self, base: u64, inheriting: u64) -> i32 {
        let mut rights = self.rights.lock().unwrap();
        if (base & !rights.base) != 0 || (inheriting & !rights.inheriting) != 0 {
            return NOTCAPABLE;
        }
        rights.base = base;
        rights.inheriting = inheriting;
        0
    }

    pub fn set_times(&self, atim: u64, mtim: u64, fst_flags: u32) -> i32 {
        let Stream::File(open) = &self.stream else {
            return NOTCAPABLE;
        };
        if self.rights.lock().unwrap().base & RIGHT_SET_TIMES == 0 {
            return NOTCAPABLE;
        }
        if fst_flags & !0b1111 != 0
            || (fst_flags & 0b0011) == 0b0011
            || (fst_flags & 0b1100) == 0b1100
        {
            return INVAL;
        }
        let mut times = FileTimes::new();
        if fst_flags & 1 != 0 {
            times = times.set_accessed(UNIX_EPOCH + Duration::from_nanos(atim));
        } else if fst_flags & 2 != 0 {
            times = times.set_accessed(SystemTime::now());
        }
        if fst_flags & 4 != 0 {
            times = times.set_modified(UNIX_EPOCH + Duration::from_nanos(mtim));
        } else if fst_flags & 8 != 0 {
            times = times.set_modified(SystemTime::now());
        }
        if open.file.lock().unwrap().set_times(times).is_ok() {
            0
        } else {
            IO
        }
    }

    pub fn filestat(&self) -> Result<[u8; 64], i32> {
        let mut output = [0; 64];
        match &self.stream {
            Stream::Null(_) => {
                if self.rights.lock().unwrap().base & RIGHT_FILESTAT_GET == 0 {
                    return Err(NOTCAPABLE);
                }
                output[16] = 2;
                output[24..32].copy_from_slice(&1u64.to_le_bytes());
                Ok(output)
            }
            Stream::Input(_) | Stream::Output(_) => {
                output[16] = self.filetype();
                output[24..32].copy_from_slice(&1u64.to_le_bytes());
                Ok(output)
            }
            Stream::File(open) => self.metadata_filestat(4, &open.file.lock().unwrap()),
            Stream::Dir(open) => self.metadata_filestat(3, &open.file.lock().unwrap()),
        }
    }

    fn metadata_filestat(&self, filetype: u8, file: &std::fs::File) -> Result<[u8; 64], i32> {
        if self.rights.lock().unwrap().base & RIGHT_FILESTAT_GET == 0 {
            return Err(NOTCAPABLE);
        }
        let mut output = [0; 64];
        output[16] = filetype;
        output[24..32].copy_from_slice(&1u64.to_le_bytes());
        let Ok(meta) = file.metadata() else {
            return Ok(output);
        };
        // Match wasmtime-wasi's preview1 `path_filestat_get`/`fd_filestat_get`: dev is always 1
        // and `ino` hashes `(st_dev, st_ino)` via `node_identity`.
        output[0..8].copy_from_slice(&1u64.to_le_bytes());
        output[8..16].copy_from_slice(&crate::fs_watch::node_identity(&meta).to_le_bytes());
        output[24..32].copy_from_slice(&meta.nlink().to_le_bytes());
        output[32..40].copy_from_slice(&meta.len().to_le_bytes());
        output[40..48].copy_from_slice(&unix_ns(meta.atime(), meta.atime_nsec()).to_le_bytes());
        output[48..56].copy_from_slice(&unix_ns(meta.mtime(), meta.mtime_nsec()).to_le_bytes());
        output[56..64].copy_from_slice(&unix_ns(meta.ctime(), meta.ctime_nsec()).to_le_bytes());
        Ok(output)
    }

    pub fn kind(&self) -> i32 {
        if self.pipe.is_some() {
            return 1;
        }
        if matches!(self.stream, Stream::File(_)) {
            return 3;
        }
        if self.terminal() { 2 } else { 0 }
    }

    fn filetype(&self) -> u8 {
        match &self.stream {
            Stream::File(_) => 4,
            Stream::Dir(_) => 3,
            Stream::Null(_) => 2,
            _ if self.terminal() => 2,
            _ => 0,
        }
    }

    fn terminal(&self) -> bool {
        match &self.stream {
            Stream::Input(input) => input.terminal,
            Stream::Output(output) => output.terminal,
            Stream::Null(_) | Stream::Dir(_) | Stream::File(_) => false,
        }
    }
}

#[derive(Clone)]
pub struct StdioEndpoint(pub Weak<Endpoint>);

impl StdioEndpoint {
    pub fn for_fd(fds: &Descriptors, fd: i32) -> Self {
        Self(fds.get(&fd).map(Arc::downgrade).unwrap_or_default())
    }
    pub fn poll_ready(&self, cx: &mut Context<'_>) -> Poll<()> {
        let Some(endpoint) = self.0.upgrade() else {
            return Poll::Ready(());
        };
        match &endpoint.stream {
            Stream::Input(input) => input.poll_ready(cx),
            _ => Poll::Ready(()),
        }
    }
    pub fn read(&self, size: usize) -> wasmtime_wasi::p2::StreamResult<bytes::Bytes> {
        let endpoint = self
            .0
            .upgrade()
            .ok_or(wasmtime_wasi::p2::StreamError::Closed)?;
        if endpoint.rights.lock().unwrap().base & RIGHT_READ == 0 {
            return Err(wasmtime_wasi::p2::StreamError::Closed);
        }
        match &endpoint.stream {
            Stream::Input(input) => input.read(size),
            Stream::File(open) => {
                let mut buf = vec![0; size];
                let count =
                    io::Read::read(&mut *open.file.lock().unwrap(), &mut buf).map_err(|error| {
                        wasmtime_wasi::p2::StreamError::LastOperationFailed(error.into())
                    })?;
                if count == 0 {
                    return Err(wasmtime_wasi::p2::StreamError::Closed);
                }
                buf.truncate(count);
                Ok(bytes::Bytes::from(buf))
            }
            _ => Err(wasmtime_wasi::p2::StreamError::Closed),
        }
    }
}

impl IsTerminal for StdioEndpoint {
    fn is_terminal(&self) -> bool {
        self.0.upgrade().is_some_and(|endpoint| endpoint.terminal())
    }
}

impl StdinStream for StdioEndpoint {
    fn async_stream(&self) -> Box<dyn AsyncRead + Send + Sync> {
        Box::new(self.clone())
    }
}
impl StdoutStream for StdioEndpoint {
    fn async_stream(&self) -> Box<dyn AsyncWrite + Send + Sync> {
        Box::new(self.clone())
    }
}

impl AsyncRead for StdioEndpoint {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let Some(endpoint) = self.0.upgrade() else {
            return Poll::Ready(Err(io::Error::from_raw_os_error(libc::EBADF)));
        };
        if endpoint.rights.lock().unwrap().base & RIGHT_READ == 0 {
            return Poll::Ready(Err(io::Error::from_raw_os_error(libc::EBADF)));
        }
        match &endpoint.stream {
            Stream::Input(input) => Pin::new(&mut input.clone()).poll_read(cx, buf),
            Stream::Null(_) => Poll::Ready(Ok(())),
            Stream::File(open) => {
                let count =
                    io::Read::read(&mut *open.file.lock().unwrap(), buf.initialize_unfilled())?;
                buf.advance(count);
                Poll::Ready(Ok(()))
            }
            Stream::Output(_) | Stream::Dir(_) => {
                Poll::Ready(Err(io::Error::from_raw_os_error(libc::EBADF)))
            }
        }
    }
}
impl AsyncWrite for StdioEndpoint {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<io::Result<usize>> {
        let Some(endpoint) = self.0.upgrade() else {
            return Poll::Ready(Err(io::Error::from_raw_os_error(libc::EBADF)));
        };
        if endpoint.rights.lock().unwrap().base & RIGHT_WRITE == 0 {
            return Poll::Ready(Err(io::Error::from_raw_os_error(libc::EBADF)));
        }
        match &endpoint.stream {
            Stream::Output(output) => output.writer.lock().unwrap().write(cx, bytes),
            Stream::Null(_) => Poll::Ready(Ok(bytes.len())),
            Stream::File(open) => {
                Poll::Ready(io::Write::write(&mut *open.file.lock().unwrap(), bytes))
            }
            Stream::Input(_) | Stream::Dir(_) => {
                Poll::Ready(Err(io::Error::from_raw_os_error(libc::EBADF)))
            }
        }
    }
    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let Some(endpoint) = self.0.upgrade() else {
            return Poll::Ready(Ok(()));
        };
        if endpoint.rights.lock().unwrap().base & RIGHT_WRITE == 0 {
            return Poll::Ready(Ok(()));
        }
        match &endpoint.stream {
            Stream::Output(output) => output.writer.lock().unwrap().flush(cx),
            Stream::File(open) => Poll::Ready(io::Write::flush(&mut *open.file.lock().unwrap())),
            Stream::Null(_) | Stream::Input(_) | Stream::Dir(_) => Poll::Ready(Ok(())),
        }
    }
    fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
        // WASI dropping one stream does not close other descriptor references.
        Poll::Ready(Ok(()))
    }
}

pub fn get(fds: &Descriptors, fd: i32) -> Result<&Arc<Endpoint>, i32> {
    fds.get(&fd).ok_or(BADF)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct Promoted(Arc<Endpoint>);

    impl crate::readdir_conformance::ReaddirSubject for Promoted {
        fn readdir(&mut self, cookie: u64, len: usize) -> Result<Vec<u8>, i32> {
            let mut buf = vec![0u8; len];
            // Descriptors report errors as negative errnos; the cases expect WASI's positive ones.
            let used = self.0.readdir(&mut buf, cookie).map_err(|errno| -errno)?;
            buf.truncate(used);
            Ok(buf)
        }
    }

    #[test]
    fn readdir_conformance() {
        crate::readdir_conformance::run("promoted", |root| {
            Promoted(Endpoint::dir(
                std::fs::File::open(root).unwrap(),
                RIGHT_READDIR,
                0,
            ))
        });
    }

    /// A page's reach comes from the guest's buffer length. A 4 GiB buffer on an empty directory
    /// reserved room for 171 million entries before the heap grew on demand.
    #[test]
    fn a_large_readdir_buffer_reserves_nothing_up_front() {
        let page = DirPage::new(None, page_reach(u32::MAX as usize));
        assert_eq!(page.entries.capacity(), 0);
    }

    /// A name read twice while the directory changes is listed once, and the entries it pushed out
    /// of a full page are read again, so the page does not end short, which the guest would read
    /// as the end of the listing.
    #[test]
    fn a_repeated_name_does_not_end_a_page_short() {
        let mut reaches = Vec::new();
        let (_, entries) = unique_page(2, |reach| {
            reaches.push(reach);
            let mut page = DirPage::new(None, reach);
            for name in [&b"a"[..], b"a", b"c", b"b"] {
                page.offer(name, 1, 4);
            }
            Ok(page)
        })
        .unwrap();
        let names: Vec<_> = entries.into_iter().map(|(name, _, _)| name).collect();
        assert_eq!(names, [b"a".to_vec(), b"b".to_vec()]);
        assert_eq!(reaches, [2, 3]);
    }

    /// A long-lived description keeps every name it issued a cookie for, so each is held once,
    /// shared by the cookie index and the name lookup.
    #[test]
    fn readdir_cookies_hold_one_copy_of_each_name() {
        let mut cursor = DirCursor::default();
        let cookie = cursor.cookie_for(b"inbox-0001");
        assert_eq!(cursor.cookie_for(b"inbox-0001"), cookie);
        let name = cursor.resume_after(cookie).unwrap().unwrap();
        let (key, _) = cursor.cookies.get_key_value(&b"inbox-0001"[..]).unwrap();
        assert!(Arc::ptr_eq(&name, key));
        assert_eq!(
            Arc::strong_count(&name),
            3,
            "the index, the lookup and this test"
        );
        assert_eq!(cursor.resume_after(cookie + 1), Err(INVAL));
    }

    /// Reads `dir` to its end in 4 KiB pages and counts the whole entries.
    fn traverse(dir: &Endpoint) -> usize {
        let (mut cookie, mut entries, mut buf) = (0u64, 0usize, vec![0u8; 4096]);
        loop {
            let used = dir.readdir(&mut buf, cookie).unwrap();
            entries += count_whole_entries(&buf[..used], &mut cookie);
            if used < buf.len() {
                return entries;
            }
        }
    }

    /// The whole entries in one page; `cookie` becomes the last one's d_next.
    fn count_whole_entries(page: &[u8], cookie: &mut u64) -> usize {
        let (mut entries, mut at) = (0, 0);
        while at + DIRENT_HEADER <= page.len() {
            let namlen = u32::from_le_bytes(page[at + 16..at + 20].try_into().unwrap()) as usize;
            let end = at + DIRENT_HEADER + namlen;
            if end > page.len() {
                break;
            }
            *cookie = u64::from_le_bytes(page[at..at + 8].try_into().unwrap());
            (entries, at) = (entries + 1, end);
        }
        entries
    }

    /// One whole traversal of 12,000 entries in 4 KiB pages, per round: thread CPU and wall time.
    /// `cargo test -p bunwasm-host --release readdir_page_cost -- --ignored --nocapture`.
    #[test]
    #[ignore = "benchmark"]
    fn readdir_page_cost() {
        let root =
            std::env::temp_dir().join(format!("bun-wasm-readdir-bench-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        for index in 0..12_000 {
            std::fs::write(
                root.join(format!("file-{:05}", index * 7_919 % 12_000)),
                b"",
            )
            .unwrap();
        }
        let thread_cpu = || {
            let mut now = libc::timespec {
                tv_sec: 0,
                tv_nsec: 0,
            };
            // SAFETY: `now` is a valid timespec for the duration of the call.
            unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut now) };
            now.tv_sec as f64 * 1e3 + now.tv_nsec as f64 / 1e6
        };
        let rounds: usize = std::env::var("BENCH_ROUNDS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(5);
        for _ in 0..rounds {
            let dir = Endpoint::dir(std::fs::File::open(&root).unwrap(), RIGHT_READDIR, 0);
            let (wall, cpu) = (std::time::Instant::now(), thread_cpu());
            let entries = traverse(&dir);
            let (cpu, wall) = (thread_cpu() - cpu, wall.elapsed().as_secs_f64() * 1e3);
            assert_eq!(entries, 12_002);
            println!("readdir_page_cost cpu_ms={cpu:.2} wall_ms={wall:.2}");
        }
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn concurrent_shared_readers_never_report_eof_while_writer_is_open() {
        let notify = crate::net::Net::new().notify();
        let [reader, writer] = Endpoint::pair(notify.clone());
        const COUNT: usize = 50_000;
        assert_eq!(writer.write(&vec![b'x'; COUNT], &notify), COUNT as i32);
        let consumed = AtomicUsize::new(0);
        let start = std::sync::Barrier::new(4);
        std::thread::scope(|scope| {
            for _ in 0..4 {
                let reader = &reader;
                let notify = &notify;
                let consumed = &consumed;
                let start = &start;
                scope.spawn(move || {
                    start.wait();
                    for _ in 0..COUNT * 4 {
                        if consumed.load(Ordering::Acquire) == COUNT {
                            return;
                        }
                        let result = reader.read(&mut [0], notify);
                        assert!(
                            result == 1 || result == AGAIN,
                            "false EOF/error with live writer: {result}"
                        );
                        if result == 1 {
                            consumed.fetch_add(1, Ordering::AcqRel);
                        } else {
                            std::thread::yield_now();
                        }
                    }
                    assert_eq!(consumed.load(Ordering::Acquire), COUNT);
                });
            }
        });
        assert_eq!(consumed.load(Ordering::Acquire), COUNT);
        assert_eq!(reader.read(&mut [0], &notify), AGAIN);
        drop(writer);
        assert_eq!(reader.read(&mut [0], &notify), 0);
    }

    struct Buffered {
        pending: Vec<u8>,
        visible: Arc<Mutex<Vec<u8>>>,
        delay: bool,
    }
    impl AsyncWrite for Buffered {
        fn poll_write(
            mut self: Pin<&mut Self>,
            _: &mut Context<'_>,
            bytes: &[u8],
        ) -> Poll<io::Result<usize>> {
            self.pending.extend_from_slice(bytes);
            Poll::Ready(Ok(bytes.len()))
        }
        fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
            if self.delay {
                self.delay = false;
                cx.waker().wake_by_ref();
                return Poll::Pending;
            }
            let bytes = std::mem::take(&mut self.pending);
            self.visible.lock().unwrap().extend(bytes);
            Poll::Ready(Ok(()))
        }
        fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
            self.poll_flush(cx)
        }
    }
    #[test]
    fn output_flushes_non_newline_prompts_and_never_replays_accepted_bytes() {
        for delay in [false, true] {
            let visible = Arc::new(Mutex::new(Vec::new()));
            let mut writer = Writer {
                stream: Box::pin(Buffered {
                    pending: Vec::new(),
                    visible: visible.clone(),
                    delay,
                }),
                flushing: false,
                error: None,
            };
            let mut cx = Context::from_waker(Waker::noop());
            assert!(matches!(
                writer.write(&mut cx, b"prompt>"),
                Poll::Ready(Ok(7))
            ));
            if !delay {
                assert_eq!(*visible.lock().unwrap(), b"prompt>");
            }
            assert!(matches!(
                writer.write(&mut cx, b"reply"),
                Poll::Ready(Ok(5))
            ));
            assert_eq!(*visible.lock().unwrap(), b"prompt>reply");
            assert!(matches!(writer.flush(&mut cx), Poll::Ready(Ok(()))));
            assert_eq!(*visible.lock().unwrap(), b"prompt>reply");
        }
    }

    #[test]
    fn duplicate_file_shares_offset_and_flags_but_isolates_rights() {
        let path = std::env::temp_dir().join(format!(
            "bunwasm-host-dup-rights-{}.txt",
            std::process::id()
        ));
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .read(true)
            .write(true)
            .open(&path)
            .unwrap();
        let all = RIGHT_READ | RIGHT_WRITE | RIGHT_SEEK | RIGHT_TELL | RIGHT_SET_FLAGS;
        let orig = Endpoint::file(file, all, 0, 0, true);
        let dup = orig.duplicate();
        let notify = crate::net::Net::new().notify();

        // Removing FD_WRITE from dup must not strip FD_WRITE from orig.
        assert_eq!(dup.set_rights(all & !RIGHT_WRITE, 0), 0);
        assert_eq!(dup.fdstat().2 & RIGHT_WRITE, 0);
        assert_ne!(orig.fdstat().2 & RIGHT_WRITE, 0);
        assert_eq!(dup.write(b"x", &notify), NOTCAPABLE);
        assert_eq!(dup.pwrite(b"x", 0), NOTCAPABLE);
        assert_eq!(orig.write(b"ab", &notify), 2);
        // Offset and status flags stay shared across the open file description.
        assert_eq!(dup.tell(), Ok(2));
        // Unsupported flags (such as SYNC = 0x10) must fail with EINVAL without changing fdflags;
        // NONBLOCK (0x04) and APPEND (0x01) are supported and shared across duplicates.
        assert_eq!(dup.set_flags(0x10), INVAL);
        assert_eq!(orig.fdstat().1, 0);
        assert_eq!(dup.set_flags(FDFLAG_NONBLOCK), 0);
        assert_eq!(orig.fdstat().1, FDFLAG_NONBLOCK);
        assert_eq!(dup.set_flags(FDFLAG_APPEND | FDFLAG_NONBLOCK), 0);
        assert_eq!(orig.fdstat().1, FDFLAG_APPEND | FDFLAG_NONBLOCK);
        assert_eq!(dup.set_flags(FDFLAG_APPEND), 0);
        assert_eq!(orig.fdstat().1, FDFLAG_APPEND);
        assert_eq!(orig.write(b"cd", &notify), 2);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "abcd");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn reduced_file_rights_are_enforced_across_sync_filestat_advise_and_pio() {
        let path = std::env::temp_dir().join(format!(
            "bunwasm-host-reduced-rights-{}.txt",
            std::process::id()
        ));
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .read(true)
            .write(true)
            .open(&path)
            .unwrap();
        let all = RIGHT_DATASYNC
            | RIGHT_READ
            | RIGHT_SEEK
            | RIGHT_SYNC
            | RIGHT_WRITE
            | RIGHT_ADVISE
            | RIGHT_FILESTAT_GET;
        let orig = Endpoint::file(file, all, 0, 0, true);
        let dup = orig.duplicate();

        assert_eq!(orig.sync(false), 0);
        assert_eq!(orig.sync(true), 0);
        assert_eq!(orig.advise(), 0);
        assert!(orig.filestat().is_ok());

        // Drop SYNC, DATASYNC, FILESTAT_GET, ADVISE, and SEEK on dup only.
        assert_eq!(dup.set_rights(RIGHT_READ | RIGHT_WRITE, 0), 0);
        assert_eq!(dup.sync(false), NOTCAPABLE);
        assert_eq!(dup.sync(true), NOTCAPABLE);
        assert_eq!(dup.advise(), NOTCAPABLE);
        assert_eq!(dup.filestat(), Err(NOTCAPABLE));
        let mut buf = [0u8; 4];
        assert_eq!(dup.pread(&mut buf, 0), NOTCAPABLE);
        assert_eq!(dup.pwrite(b"hi", 0), NOTCAPABLE);

        // Original descriptor still retains every right.
        assert_eq!(orig.sync(false), 0);
        assert_eq!(orig.sync(true), 0);
        assert_eq!(orig.advise(), 0);
        assert!(orig.filestat().is_ok());
        assert_eq!(orig.pwrite(b"hi", 0), 2);
        assert_eq!(orig.pread(&mut buf[..2], 0), 2);
        assert_eq!(&buf[..2], b"hi");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn set_size_honors_retained_set_size_right_and_allocate_returns_notsup() {
        let path = std::env::temp_dir().join(format!(
            "bunwasm-host-set-size-allocate-{}.txt",
            std::process::id()
        ));
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .read(true)
            .write(true)
            .open(&path)
            .unwrap();
        let rw = Endpoint::file(
            file,
            RIGHT_WRITE | RIGHT_SET_SIZE | RIGHT_ALLOCATE,
            0,
            0,
            true,
        );
        // fd_allocate returns ENOTSUP without sparsely extending the file.
        assert_eq!(rw.allocate(0, 64 * 1024 * 1024), NOTSUP);
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 0);

        // Dropping FD_WRITE while keeping FD_FILESTAT_SET_SIZE still permits truncation on a writable open.
        assert_eq!(rw.set_rights(RIGHT_SET_SIZE, 0), 0);
        assert_eq!(rw.set_size(16), 0);
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 16);

        // A read-only open still cannot truncate even if RIGHT_SET_SIZE is present in the mask.
        let ro_file = std::fs::File::open(&path).unwrap();
        let ro = Endpoint::file(ro_file, RIGHT_READ | RIGHT_SET_SIZE, 0, 0, false);
        assert_eq!(ro.set_size(4), NOTCAPABLE);
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 16);
        let _ = std::fs::remove_file(&path);
    }
}
