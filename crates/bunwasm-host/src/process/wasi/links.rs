//! Symbolic links in the guest's namespace.
//!
//! Wasmtime's preview1 filesystem (cap-std) answers EPERM when a symlink's target is
//! absolute (creating, reading or following it) and when a path climbs above the descriptor
//! it starts from. Linux allows all of these, and inside the guest an absolute target names a
//! guest path. Every path call still goes to Wasmtime first; only its EPERM is retried here.
//! The path is walked component by component in the guest namespace: an absolute target
//! restarts at guest `/`, and `..` stops there. The call is then repeated from the deepest
//! preopen that holds the result, on a relative path with no symlink left to follow. Every
//! lookup goes through cap-std directories opened on the preopens, so a link never reaches a
//! host path outside them. Links are stored on the host as the guest wrote them.
use std::collections::VecDeque;
use std::ffi::{CString, OsStr};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};

use anyhow::Result;
use cap_std::fs::{Dir, MetadataExt};
use wasmtime::{Caller, Linker, Memory, Store, Val};

use super::{Delegated, Namespace, call_values, call_values_in, memory, original, span};
use crate::Host;

/// Positive WASI errnos, the preview1 return convention.
pub(super) const PERM: i32 = 63;
const ACCES: i32 = 2;
const BADF: i32 = 8;
const FAULT: i32 = 21;
const INVAL: i32 = 28;
pub(super) const ILSEQ: i32 = 25;
const LOOP: i32 = 32;
const NAMETOOLONG: i32 = 37;
const NOENT: i32 = 44;
const NOTDIR: i32 = 54;
const NOTCAPABLE: i32 = 76;
const RIGHT_PATH_CREATE_DIRECTORY: u64 = 1 << 9;
const RIGHT_PATH_LINK_SOURCE: u64 = 1 << 11;
const RIGHT_PATH_LINK_TARGET: u64 = 1 << 12;
const RIGHT_PATH_OPEN: u64 = 1 << 13;
const RIGHT_PATH_READLINK: u64 = 1 << 15;
const RIGHT_PATH_RENAME_SOURCE: u64 = 1 << 16;
const RIGHT_PATH_RENAME_TARGET: u64 = 1 << 17;
const RIGHT_PATH_FILESTAT_GET: u64 = 1 << 18;
const RIGHT_PATH_FILESTAT_SET_TIMES: u64 = 1 << 20;
const RIGHT_PATH_SYMLINK: u64 = 1 << 24;
const RIGHT_PATH_REMOVE_DIRECTORY: u64 = 1 << 25;
const RIGHT_PATH_UNLINK_FILE: u64 = 1 << 26;

/// Linux's limit on symlinks followed in one lookup (MAXSYMLINKS).
const MAX_LINKS: usize = 40;

/// Scratch layout for a retried call: two path slots, then the call's output.
const SLOT: usize = 28 << 10;
const OUTPUT: usize = 2 * SLOT;

/// A path argument of a preview1 call: positions of its descriptor, pointer and length, of
/// the lookup flags whose bit 0 follows a final symlink, and the required directory right.
struct PathArg {
    fd: usize,
    ptr: usize,
    len: usize,
    flags: Option<usize>,
    right: u64,
}

/// A preview1 path call: its path arguments and its output (position and size), if any.
pub(super) struct Op {
    name: &'static str,
    paths: &'static [PathArg],
    output: Option<(usize, usize)>,
}

const fn path(fd: usize, ptr: usize, len: usize, flags: Option<usize>, right: u64) -> PathArg {
    PathArg {
        fd,
        ptr,
        len,
        flags,
        right,
    }
}

const RENAME: &str = "path_rename";
const RENAME_PATHS: &[PathArg] = &[
    path(0, 1, 2, None, RIGHT_PATH_RENAME_SOURCE),
    path(3, 4, 5, None, RIGHT_PATH_RENAME_TARGET),
];

pub(super) static OPEN: Op = Op {
    name: "path_open",
    paths: &[path(0, 2, 3, Some(1), RIGHT_PATH_OPEN)],
    output: Some((8, 4)),
};

static OPS: [Op; 7] = [
    Op {
        name: "path_create_directory",
        paths: &[path(0, 1, 2, None, RIGHT_PATH_CREATE_DIRECTORY)],
        output: None,
    },
    Op {
        name: "path_filestat_get",
        paths: &[path(0, 2, 3, Some(1), RIGHT_PATH_FILESTAT_GET)],
        output: Some((4, 64)),
    },
    Op {
        name: "path_filestat_set_times",
        paths: &[path(0, 2, 3, Some(1), RIGHT_PATH_FILESTAT_SET_TIMES)],
        output: None,
    },
    Op {
        name: "path_link",
        paths: &[
            path(0, 2, 3, Some(1), RIGHT_PATH_LINK_SOURCE),
            path(4, 5, 6, None, RIGHT_PATH_LINK_TARGET),
        ],
        output: None,
    },
    Op {
        name: "path_remove_directory",
        paths: &[path(0, 1, 2, None, RIGHT_PATH_REMOVE_DIRECTORY)],
        output: None,
    },
    Op {
        name: RENAME,
        paths: RENAME_PATHS,
        output: None,
    },
    Op {
        name: "path_unlink_file",
        paths: &[path(0, 1, 2, None, RIGHT_PATH_UNLINK_FILE)],
        output: None,
    },
];

/// The guest's preopens, as cap-std directories opened on first use.
pub(super) struct Roots {
    mounts: Vec<(PathBuf, String)>,
    dirs: Option<Vec<Option<Dir>>>,
}

/// A path resolved in the guest namespace: the preopen holding it, the path inside that
/// preopen, and the absolute guest path.
pub(super) struct Resolved {
    pub root: usize,
    pub relative: String,
    pub guest: String,
    opaque_link: bool,
}

pub(super) enum Kind {
    Missing,
    Directory,
    Other,
    Link(String),
    /// A symlink whose host target is not valid UTF-8.
    OpaqueLink,
    /// A lookup failure other than a missing entry (EACCES and the like), as a WASI errno.
    Failed(i32),
}

struct ProbeScope<'a> {
    live: &'a [bool],
    /// Normalized guest path of the live starting descriptor `fd` and the mount holding it.
    /// Paths staying under `start` remain accessible via `fd` even if its preopen was closed.
    start: String,
    start_mount: Option<usize>,
}

impl<'a> ProbeScope<'a> {
    /// A scope for a start that is not UTF-8 grants only the live preopens: no string path can
    /// lie beneath it.
    fn from_bytes(roots: &Roots, start: &[u8], live: &'a [bool]) -> Self {
        match std::str::from_utf8(start) {
            Ok(start) => Self::new(roots, start, live),
            Err(_) => Self {
                live,
                start: String::new(),
                start_mount: None,
            },
        }
    }

    fn new(roots: &Roots, start: &str, live: &'a [bool]) -> Self {
        let start = normalize(start);
        let start_mount = roots.mount(&start).map(|(index, _)| index);
        Self {
            live,
            start,
            start_mount,
        }
    }

    fn allows(&self, index: usize, guest: &str) -> bool {
        self.live.get(index).copied().unwrap_or(false)
            || (self.start_mount == Some(index) && within(guest, &self.start))
    }

    fn allows_ancestor(&self, index: usize, mount_guest: &str) -> bool {
        self.live.get(index).copied().unwrap_or(false)
            || (self.start_mount == Some(index) && within(mount_guest, &self.start))
    }
}

/// Whether `path` equals `base` or lies strictly inside `base` (both normalized guest paths).
fn within(path: &str, base: &str) -> bool {
    path == base
        || (base == "/" && path.starts_with('/'))
        || path
            .strip_prefix(base)
            .is_some_and(|rest| rest.starts_with('/'))
}

impl Roots {
    pub fn new(mounts: Vec<(PathBuf, String)>) -> Self {
        let dirs = mounts
            .iter()
            .map(|(host, _)| Dir::open_ambient_dir(host, cap_std::ambient_authority()).ok())
            .collect();
        Self {
            mounts,
            dirs: Some(dirs),
        }
    }

    pub fn len(&self) -> usize {
        self.mounts.len()
    }

    /// Borrow the live OS directory descriptor for preopen `index` without reopening by pathname.
    pub fn dir_fd(&mut self, index: usize) -> Option<std::os::fd::BorrowedFd<'_>> {
        use std::os::fd::AsFd;
        self.dir(index).map(|dir| dir.as_fd())
    }

    fn dir(&mut self, index: usize) -> Option<&Dir> {
        let mounts = &self.mounts;
        let dirs = self.dirs.get_or_insert_with(|| {
            mounts
                .iter()
                .map(|(host, _)| Dir::open_ambient_dir(host, cap_std::ambient_authority()).ok())
                .collect()
        });
        dirs.get(index)?.as_ref()
    }

    /// The deepest preopen holding an absolute, normalized guest path, and the rest of it.
    fn mount<'a>(&self, path: &'a str) -> Option<(usize, &'a str)> {
        self.mounts
            .iter()
            .enumerate()
            .filter(|(_, (_, guest))| guest.starts_with('/'))
            .filter_map(|(index, (_, guest))| {
                let guest = guest.trim_end_matches('/');
                let rest = path.strip_prefix(guest)?;
                let rest = if rest.is_empty() {
                    rest
                } else {
                    rest.strip_prefix('/')?
                };
                Some((guest.len(), index, rest))
            })
            .max_by_key(|(length, ..)| *length)
            .map(|(_, index, rest)| (index, rest))
    }

    fn kind_in(&mut self, path: &str, scope: Option<&ProbeScope<'_>>) -> Kind {
        // A nested preopen makes its ancestors directories in the guest namespace.
        let ancestor = self.mounts.iter().enumerate().any(|(index, (_, guest))| {
            scope.is_none_or(|scope| scope.allows_ancestor(index, guest))
                && guest.len() > path.len()
                && guest.starts_with(path)
                && guest.as_bytes()[path.len()] == b'/'
        });
        if ancestor {
            return Kind::Directory;
        }
        let Some((index, rest)) = self.mount(path) else {
            return Kind::Missing;
        };
        if scope.is_some_and(|scope| !scope.allows(index, path)) {
            return Kind::Missing;
        }
        if rest.is_empty() {
            return Kind::Directory;
        }
        let rest = rest.to_owned();
        let Some(dir) = self.dir(index) else {
            return Kind::Missing;
        };
        let metadata = match dir.symlink_metadata(&rest) {
            Ok(metadata) => metadata,
            Err(error) if matches!(wasi_errno(&error), NOENT | NOTDIR) => return Kind::Missing,
            Err(error) => return Kind::Failed(wasi_errno(&error)),
        };
        if metadata.is_dir() {
            return Kind::Directory;
        }
        if !metadata.is_symlink() {
            return Kind::Other;
        }
        match dir.read_link_contents(&rest).map(PathBuf::into_os_string) {
            Ok(target) => target.into_string().map_or(Kind::OpaqueLink, Kind::Link),
            Err(_) => Kind::Missing,
        }
    }

    /// Resolve `path` from the directory at guest path `start` as Linux would inside the guest
    /// namespace. Every component but the last must be a directory after following links; the
    /// last is followed when `follow` is set or the path ends in `/`.
    pub fn resolve(&mut self, start: &str, path: &str, follow: bool) -> Result<Resolved, i32> {
        self.walk_in(start, path, follow, false, None, false)
    }

    fn check_scope(&self, current: &str, scope: Option<&ProbeScope<'_>>) -> Result<(), i32> {
        let Some(scope) = scope else {
            return Ok(());
        };
        let guest = if current.is_empty() { "/" } else { current };
        let (root, _) = self.mount(guest).ok_or(NOENT)?;
        if !scope.allows(root, guest) {
            return Err(PERM);
        }
        Ok(())
    }

    /// [`Self::resolve`] within `scope`; with `directories`, a path or link target ending in `/`
    /// or `/.` (or being `.`) makes the component before it a directory, as realpath(3)
    /// requires: a file there is ENOTDIR. A [`DIRECTORY`] mark stands for that requirement while
    /// walking.
    fn walk_in(
        &mut self,
        start: &str,
        path: &str,
        follow: bool,
        directories: bool,
        scope: Option<&ProbeScope<'_>>,
        allow_opaque_link: bool,
    ) -> Result<Resolved, i32> {
        let follow = follow || path.ends_with('/');
        let mut pending: VecDeque<String> = VecDeque::new();
        if !path.starts_with('/') {
            pending.extend(parts(start));
        }
        let mut start_remaining = pending.len();
        pending.extend(parts(path));
        if directories && names_directory(path) {
            pending.push_back(DIRECTORY.to_owned());
        }
        // The resolved path so far, as `/a/b`; empty is the guest root.
        let mut current = String::new();
        let mut links = 0;
        while let Some(part) = pending.pop_front() {
            let from_start = start_remaining > 0;
            if from_start {
                start_remaining -= 1;
            }
            let step_scope = if from_start { None } else { scope };
            // The component before a mark is no longer last, so it must be a directory.
            if part == DIRECTORY {
                continue;
            }
            if part == ".." {
                current.truncate(current.rfind('/').unwrap_or(0));
                self.check_scope(&current, step_scope)?;
                continue;
            }
            let parent = current.len();
            current.push('/');
            current.push_str(&part);
            let last = pending.is_empty();
            if last && !follow {
                break;
            }
            match self.kind_in(&current, step_scope) {
                Kind::Link(target) => {
                    links += 1;
                    if links > MAX_LINKS {
                        return Err(LOOP);
                    }
                    current.truncate(if target.starts_with('/') { 0 } else { parent });
                    if directories && names_directory(&target) {
                        pending.push_front(DIRECTORY.to_owned());
                        if from_start {
                            start_remaining += 1;
                        }
                    }
                    for part in parts(&target).rev() {
                        pending.push_front(part);
                        if from_start {
                            start_remaining += 1;
                        }
                    }
                }
                Kind::OpaqueLink if allow_opaque_link => {
                    let (root, rest) = self.mount(&current).ok_or(NOENT)?;
                    if step_scope.is_some_and(|scope| !scope.allows(root, &current)) {
                        return Err(PERM);
                    }
                    let mut relative = if rest.is_empty() {
                        ".".to_owned()
                    } else {
                        rest.to_owned()
                    };
                    for tail in pending {
                        relative.push('/');
                        relative.push_str(&tail);
                    }
                    return Ok(Resolved {
                        root,
                        relative,
                        guest: current,
                        opaque_link: true,
                    });
                }
                Kind::Missing if !last => return Err(NOENT),
                Kind::Other | Kind::OpaqueLink if !last => return Err(NOTDIR),
                Kind::Failed(errno) if !last => return Err(errno),
                _ => {}
            }
        }
        let guest = if current.is_empty() {
            "/".to_owned()
        } else {
            current
        };
        let (root, rest) = self.mount(&guest).ok_or(NOENT)?;
        if scope.is_some_and(|scope| !scope.allows(root, &guest)) {
            return Err(PERM);
        }
        let mut relative = if rest.is_empty() {
            ".".to_owned()
        } else {
            rest.to_owned()
        };
        if path.ends_with('/') && relative != "." {
            relative.push('/');
        }
        Ok(Resolved {
            root,
            relative,
            guest,
            opaque_link: false,
        })
    }
}

impl Roots {
    /// Whether `path` from the directory at guest path `start`, every link followed, names a
    /// directory (`directory`) or a regular file, as a stat with the follow flag would answer
    /// (`runtime_fs.path_probe`). A path that does not resolve names neither.
    #[cfg(test)]
    pub fn names(&mut self, start: &str, path: &str, directory: bool) -> bool {
        let live = vec![true; self.mounts.len()];
        self.names_in(start, path, directory, &live)
    }

    /// [`Self::names`], restricting lookups to live preopens or paths staying beneath the
    /// still-open starting directory `start`.
    pub fn names_in(&mut self, start: &str, path: &str, directory: bool, live: &[bool]) -> bool {
        if path.is_empty() || path.starts_with('/') {
            return false;
        }
        let scope = ProbeScope::new(self, start, live);
        let Ok(resolved) = self.walk_in(start, path, true, true, Some(&scope), true) else {
            return false;
        };
        if !scope.allows(resolved.root, &resolved.guest) {
            return false;
        }
        if directory && !resolved.opaque_link {
            return matches!(self.kind_in(&resolved.guest, Some(&scope)), Kind::Directory);
        }
        let start_rest =
            if resolved.opaque_link && !live.get(resolved.root).copied().unwrap_or(false) {
                self.mount(&scope.start).map(|(_, rest)| rest.to_owned())
            } else {
                None
            };
        let Some(dir) = self.dir(resolved.root) else {
            return false;
        };
        let metadata = if let Some(prefix) = start_rest.filter(|prefix| !prefix.is_empty()) {
            let Some(sub_rel) = resolved
                .relative
                .strip_prefix(&prefix)
                .and_then(|rest| rest.strip_prefix('/'))
            else {
                return false;
            };
            dir.open_dir(&prefix).and_then(|sub| sub.metadata(sub_rel))
        } else {
            dir.metadata(&resolved.relative)
        };
        metadata.is_ok_and(|metadata| {
            if directory {
                metadata.is_dir()
            } else {
                metadata.is_file()
            }
        })
    }

    /// `realpath(3)` of `path` from the directory descriptor `held`: the absolute guest path
    /// with every link followed, which must exist (`runtime_fs.path_realpath`). Pathnames, link
    /// targets and the result are exact bytes, which need not be UTF-8.
    pub(super) fn realpath(
        &mut self,
        held: &super::Held,
        path: &[u8],
        virtual_root: Option<usize>,
    ) -> Result<Vec<u8>, i32> {
        if path.starts_with(b"/") {
            return Err(PERM);
        }
        // The walk starts at the canonical path the descriptor recorded when it was opened, so a
        // link it was opened through no longer matters. That path must still name the directory
        // the descriptor holds: a removed or replaced one has no path, as on Linux.
        if held.id.is_some() && self.identity(&held.path, virtual_root) != held.id {
            return Err(NOENT);
        }
        let live = vec![true; self.mounts.len()];
        let walk = ByteWalk {
            follow: true,
            directories: true,
        };
        Ok(self
            .resolve_bytes_in(&held.path, path, walk, &live, virtual_root)?
            .guest)
    }

    /// A descriptor opened at the canonical guest path `path`, with the `(dev, ino)` it names now.
    pub(super) fn hold(&mut self, path: Vec<u8>, virtual_root: Option<usize>) -> super::Held {
        let id = self.identity(&path, virtual_root);
        super::Held { path, id }
    }

    /// The `(dev, ino)` of the entry at the canonical guest path `path`, without following it.
    fn identity(&mut self, path: &[u8], virtual_root: Option<usize>) -> Option<(u64, u64)> {
        let live = vec![true; self.mounts.len()];
        let walk = ByteWalk {
            follow: false,
            directories: false,
        };
        let resolved = self
            .resolve_bytes_in(b"/", path, walk, &live, virtual_root)
            .ok()?;
        let dir = self.dir(resolved.root)?;
        let metadata = if resolved.relative == b"." {
            dir.dir_metadata()
        } else {
            dir.symlink_metadata(Path::new(OsStr::from_bytes(&resolved.relative)))
        };
        metadata.ok().map(|meta| (meta.dev(), meta.ino()))
    }

    /// The canonical guest path of `path` walked from the canonical directory `start`, following
    /// a final link when `follow` is set: what a descriptor opened by that path holds.
    pub fn canonical(
        &mut self,
        start: &[u8],
        path: &[u8],
        follow: bool,
        virtual_root: Option<usize>,
    ) -> Result<Vec<u8>, i32> {
        let live = vec![true; self.mounts.len()];
        let walk = ByteWalk {
            follow,
            directories: false,
        };
        Ok(self
            .resolve_bytes_in(start, path, walk, &live, virtual_root)?
            .guest)
    }

    /// The canonical guest path of the entry `path` names from `start`: its parent resolved, then
    /// its last component as written, so the entry itself need not exist (a renamed source).
    pub fn entry(
        &mut self,
        start: &[u8],
        path: &[u8],
        virtual_root: Option<usize>,
    ) -> Option<Vec<u8>> {
        let trimmed = &path[..path.len() - path.iter().rev().take_while(|&&b| b == b'/').count()];
        let (parent, name) = match trimmed.iter().rposition(|&b| b == b'/') {
            Some(0) => (&b"/"[..], &trimmed[1..]),
            Some(at) => (&trimmed[..at], &trimmed[at + 1..]),
            None => (&b"."[..], trimmed),
        };
        if name.is_empty() || name == b"." || name == b".." {
            return None;
        }
        let parent = [parent, b"/."].concat();
        let mut entry = self.canonical(start, &parent, true, virtual_root).ok()?;
        if entry != b"/" {
            entry.push(b'/');
        }
        entry.extend_from_slice(name);
        Some(entry)
    }
}

/// A walk mark: never a component, since [`parts`] and [`push_byte_parts`] drop every `.`.
const DIRECTORY: &str = ".";

/// Whether `path` must name a directory: it ends in `/` or `/.`, or is `.`.
fn names_directory(path: &str) -> bool {
    path.ends_with('/') || path == "." || path.ends_with("/.")
}
/// The non-empty components of a path other than `.`.
fn parts(path: &str) -> impl DoubleEndedIterator<Item = String> + '_ {
    path.split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .map(str::to_owned)
}

/// A native filesystem failure in WASI's positive errno domain.
pub(crate) fn wasi_errno(error: &io::Error) -> i32 {
    let Some(code) = error.raw_os_error() else {
        // cap-std reports a sandbox escape as PermissionDenied without an OS error.
        return if error.kind() == io::ErrorKind::PermissionDenied {
            PERM
        } else {
            29
        };
    };
    match code {
        libc::EACCES => 2,
        libc::EBADF => BADF,
        libc::EBUSY => 10,
        libc::EDQUOT => 19,
        libc::EEXIST => 20,
        libc::EFBIG => 22,
        libc::EILSEQ => ILSEQ,
        libc::EINTR => 27,
        libc::EINVAL => 28,
        libc::EISDIR => 31,
        libc::ELOOP => LOOP,
        libc::EMFILE => 33,
        libc::EMLINK => 34,
        libc::ENAMETOOLONG => NAMETOOLONG,
        libc::ENFILE => 41,
        libc::ENOENT => NOENT,
        libc::ENOMEM => 48,
        libc::ENOSPC => 51,
        libc::ENOTDIR => NOTDIR,
        libc::ENOTEMPTY => 55,
        libc::ENOTSUP => 58,
        libc::EOVERFLOW => 61,
        libc::EPERM => PERM,
        libc::EROFS => 69,
        libc::ETXTBSY => 74,
        libc::EXDEV => 75,
        _ => 29,
    }
}

/// A guest string argument, or the errno for a bad span or bytes that are not UTF-8.
pub(super) fn read_path(
    caller: &mut Caller<'_, Host>,
    ptr: i32,
    len: i32,
) -> Result<Result<String, i32>> {
    Ok(read_raw(caller, ptr, len)?.and_then(|bytes| String::from_utf8(bytes).map_err(|_| ILSEQ)))
}

/// The guest bytes at `ptr`/`len`, which need not be UTF-8, as a link target's need not be.
pub(super) fn read_raw(
    caller: &mut Caller<'_, Host>,
    ptr: i32,
    len: i32,
) -> Result<Result<Vec<u8>, i32>> {
    let memory = memory(caller)?;
    let Some(range) = span(memory.len(&*caller), ptr, len as u32 as usize) else {
        return Ok(Err(FAULT));
    };
    Ok(Ok(memory.read(&*caller, range).unwrap_or_default()))
}

/// Resolve the path argument at `ptr`/`len`, read from the guest, starting at descriptor `fd`.
fn resolve_arg(
    namespace: &mut Namespace,
    caller: &mut Caller<'_, Host>,
    fd: i32,
    (ptr, len): (i32, i32),
    follow: bool,
) -> Result<Result<Resolved, i32>> {
    let Some(held) = namespace.paths.get(&fd).cloned() else {
        return Ok(Err(PERM));
    };
    // Wasmtime takes string paths, so a retry cannot start from a directory whose name is not.
    let Ok(start) = String::from_utf8(held.path) else {
        return Ok(Err(ILSEQ));
    };
    let path = match read_path(caller, ptr, len)? {
        Ok(path) => path,
        Err(errno) => return Ok(Err(errno)),
    };
    Ok(namespace.roots.resolve(&start, &path, follow))
}

/// Repeat a call Wasmtime refused with EPERM, its paths resolved in the guest namespace and
/// written to private scratch memory. Returns the errno and, on success, the guest form of
/// each path argument.
pub(super) fn retry(
    namespace: &mut Namespace,
    caller: &mut Caller<'_, Host>,
    delegate: &Delegated,
    scratch: Memory,
    op: &Op,
    args: &[Val],
) -> Result<(i32, Vec<String>)> {
    let mut call = args.to_vec();
    let mut guests = Vec::new();
    for (slot, arg) in op.paths.iter().enumerate() {
        let follow = arg.flags.is_some_and(|at| args[at].unwrap_i32() & 1 != 0);
        let location = (args[arg.ptr].unwrap_i32(), args[arg.len].unwrap_i32());
        let fd = args[arg.fd].unwrap_i32();
        let resolved = match resolve_arg(namespace, caller, fd, location, follow)? {
            Ok(resolved) => resolved,
            Err(errno) => return Ok((errno, Vec::new())),
        };
        let Some(actual) = namespace.root_fd(resolved.root) else {
            return Ok((PERM, Vec::new()));
        };
        if resolved.relative.len() > SLOT {
            return Ok((NAMETOOLONG, Vec::new()));
        }
        scratch.write(&mut *caller, slot * SLOT, resolved.relative.as_bytes())?;
        call[arg.fd] = Val::I32(actual);
        call[arg.ptr] = Val::I32((slot * SLOT) as i32);
        call[arg.len] = Val::I32(resolved.relative.len() as i32);
        guests.push(resolved.guest);
    }
    let memory = memory(caller)?;
    let output = match op.output {
        Some((at, size)) => {
            let Some(range) = span(memory.len(&*caller), args[at].unwrap_i32(), size) else {
                return Ok((FAULT, Vec::new()));
            };
            call[at] = Val::I32(OUTPUT as i32);
            Some(range)
        }
        None => None,
    };
    let result = call_values_in(delegate, caller, &call, Some(scratch))?;
    if result != 0 {
        return Ok((result, Vec::new()));
    }
    if let Some(range) = output {
        let bytes = scratch.data(&*caller)[OUTPUT..OUTPUT + range.len()].to_vec();
        memory
            .write(&mut *caller, range.start, &bytes)
            .ok_or_else(|| anyhow::anyhow!("validated call output"))?;
    }
    Ok((0, guests))
}

/// A path with `.` and `..` folded lexically, for comparing recorded descriptor paths.
fn normalize(path: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => drop(parts.pop()),
            part => parts.push(part),
        }
    }
    format!("/{}", parts.join("/"))
}

/// After a successful rename, descriptors open on or under the old guest path record the new
/// one, as Linux keeps them on the moved directory.
fn record_rename(
    namespace: &mut Namespace,
    caller: &mut Caller<'_, Host>,
    args: &[Val],
    guests: Vec<String>,
) -> Result<()> {
    // Recorded paths are canonical, so the renamed entries are too: a retry's resolved paths, or
    // each entry's parent resolved from its descriptor.
    let mut entries: Vec<Vec<u8>> = guests.into_iter().map(String::into_bytes).collect();
    if entries.len() != 2 {
        entries.clear();
        let virtual_index = namespace.virtual_root.map(|v| (v - 3) as usize);
        for arg in RENAME_PATHS {
            let Some(base) = namespace.paths.get(&args[arg.fd].unwrap_i32()).cloned() else {
                return Ok(());
            };
            let base = base.path;
            let Ok(path) = read_raw(
                caller,
                args[arg.ptr].unwrap_i32(),
                args[arg.len].unwrap_i32(),
            )?
            else {
                return Ok(());
            };
            let Some(entry) = namespace.roots.entry(&base, &path, virtual_index) else {
                return Ok(());
            };
            entries.push(entry);
        }
    }
    let (from, to) = (&entries[0], &entries[1]);
    for held in namespace.paths.values_mut() {
        let Some(rest) = held.path.strip_prefix(from.as_slice()) else {
            continue;
        };
        if rest.is_empty() || rest.starts_with(b"/") {
            held.path = [to.as_slice(), rest].concat();
        }
    }
    Ok(())
}

fn check_one_path_right(
    namespace: &Namespace,
    caller: &Caller<'_, Host>,
    fd: i32,
    right: u64,
) -> Result<(), i32> {
    if !namespace.files.contains_key(&fd) && caller.data().processes.is_dir(fd) {
        return Err(NOTCAPABLE);
    }
    if !namespace.files.contains_key(&fd) {
        return Err(BADF);
    }
    if namespace.dir_base_rights(fd) & right == 0 {
        return Err(NOTCAPABLE);
    }
    Ok(())
}

fn check_path_rights(
    namespace: &Namespace,
    caller: &Caller<'_, Host>,
    op: &Op,
    args: &[Val],
) -> Result<(), i32> {
    for arg in op.paths {
        check_one_path_right(namespace, caller, args[arg.fd].unwrap_i32(), arg.right)?;
    }
    Ok(())
}

/// One wrapped path call: Wasmtime first, then a guest-namespace retry of its EPERM.
#[allow(clippy::too_many_arguments)]
fn path_call(
    namespace: &mut Namespace,
    caller: &mut Caller<'_, Host>,
    delegate: &Delegated,
    again: &Delegated,
    scratch: Memory,
    op: &Op,
    positions: &[usize],
    args: &[Val],
) -> Result<i32> {
    let mut args = args.to_vec();
    follow_trailing_slash(caller, op, &mut args)?;
    if let Err(errno) = check_path_rights(namespace, caller, op, &args) {
        return Ok(errno);
    }
    let call = match translate(namespace, &args, positions) {
        Ok(call) => call,
        Err(errno) => return Ok(errno),
    };
    let mut result = call_values(delegate, caller, &call)?;
    let mut guests = Vec::new();
    let touches_virtual_root = op
        .paths
        .iter()
        .any(|arg| namespace.is_virtual_root(args[arg.fd].unwrap_i32()));
    if result == PERM || (result != 0 && touches_virtual_root) {
        (result, guests) = retry(namespace, caller, again, scratch, op, &args)?;
    }
    if result == 0 && op.name == RENAME {
        record_rename(namespace, caller, &args, guests)?;
    }
    Ok(result)
}

/// A trailing `/` names a directory, so Linux follows a final link there even for `lstat` and
/// `O_NOFOLLOW`; cap-std reports the link itself. Set the follow flag for such paths.
pub(super) fn follow_trailing_slash(
    caller: &mut Caller<'_, Host>,
    op: &Op,
    args: &mut [Val],
) -> Result<()> {
    let memory = memory(caller)?;
    for arg in op.paths {
        let Some(flags) = arg.flags else {
            continue;
        };
        let (ptr, len) = (args[arg.ptr].unwrap_i32(), args[arg.len].unwrap_i32());
        let size = memory.len(&*caller);
        let Some(last) = (len > 0)
            .then(|| span(size, ptr.wrapping_add(len - 1), 1))
            .flatten()
        else {
            continue;
        };
        if memory.read(&*caller, last).as_deref() == Some(b"/") {
            args[flags] = Val::I32(args[flags].unwrap_i32() | 1);
        }
    }
    Ok(())
}

/// A delegate over the same preview1 function, bound to private scratch memory on first use.
pub(super) fn rebind(delegate: &Delegated) -> Delegated {
    Delegated {
        original: delegate.original,
        module: delegate.module.clone(),
        shared: delegate.shared.clone(),
        cached: std::sync::Mutex::new(None),
    }
}

/// Translate descriptor positions to Wasmtime's, or return EBADF.
fn translate(namespace: &Namespace, args: &[Val], positions: &[usize]) -> Result<Vec<Val>, i32> {
    let mut call = args.to_vec();
    for &at in positions {
        let &actual = namespace.files.get(&args[at].unwrap_i32()).ok_or(BADF)?;
        call[at] = Val::I32(actual);
    }
    Ok(call)
}

/// The path calls: Wasmtime first, then a guest-namespace retry of its EPERM.
pub(super) fn install(
    linker: &mut Linker<Host>,
    store: &mut Store<Host>,
    namespace: &std::sync::Arc<std::sync::Mutex<Namespace>>,
    scratch: Memory,
) -> Result<()> {
    for op in OPS.iter() {
        let delegate = original(linker, store, op.name)?;
        let again = rebind(&delegate);
        let ty = delegate.original.ty(&*store);
        let state = namespace.clone();
        let positions: Vec<usize> = op.paths.iter().map(|arg| arg.fd).collect();
        linker.func_new(
            "wasi_snapshot_preview1",
            op.name,
            ty,
            move |mut caller, args, results| {
                let mut state = state.lock().unwrap();
                state.initialize(&mut caller)?;
                let result = path_call(
                    &mut state,
                    &mut caller,
                    &delegate,
                    &again,
                    scratch,
                    op,
                    &positions,
                    args,
                )?;
                results[0] = Val::I32(result);
                Ok(())
            },
        )?;
    }
    install_readlink(linker, store, namespace)?;
    install_probe(linker, namespace)?;
    install_realpath(linker, namespace)?;
    install_permissions(linker, namespace)?;
    install_symlink(linker, store, namespace)
}

/// Most pathnames one `runtime_fs.path_probe` call takes, as in Waffle.
const PROBE_LIMIT: usize = 64;

/// Streaming parser for a `path_probe` list: one to [`PROBE_LIMIT`] UTF-8 pathnames, each ended
/// by a NUL. Stops at the 65th entry or first invalid UTF-8 pathname without allocating further.
struct ProbeParser {
    names: Vec<String>,
    current: Vec<u8>,
    valid: bool,
}

impl ProbeParser {
    fn new() -> Self {
        Self {
            names: Vec::new(),
            current: Vec::new(),
            valid: true,
        }
    }

    fn push(&mut self, byte: u8) -> bool {
        if self.names.len() >= PROBE_LIMIT {
            self.valid = false;
            return false;
        }
        if byte != 0 {
            self.current.push(byte);
            return true;
        }
        match String::from_utf8(std::mem::take(&mut self.current)) {
            Ok(name) => {
                self.names.push(name);
                true
            }
            Err(_) => {
                self.valid = false;
                false
            }
        }
    }

    fn finish(self) -> Option<Vec<String>> {
        (self.valid && self.current.is_empty() && !self.names.is_empty()).then_some(self.names)
    }
}

#[cfg(test)]
fn probe_names(bytes: &[u8]) -> Option<Vec<String>> {
    if bytes.last().copied() != Some(0) {
        return None;
    }
    let mut parser = ProbeParser::new();
    for &byte in bytes {
        if !parser.push(byte) {
            break;
        }
    }
    parser.finish()
}

/// Stream a `path_probe` list directly from private or shared guest memory, stopping at the
/// 65th entry or first invalid UTF-8 pathname without copying an oversized shared input up front.
fn read_probe_names(
    memory: &crate::guest::GuestMemory,
    caller: &Caller<'_, Host>,
    list: std::ops::Range<usize>,
) -> Option<Vec<String>> {
    if list.is_empty() {
        return None;
    }
    let mut last = 1u8;
    memory.scan(caller, (list.end - 1)..list.end, |byte| {
        last = byte;
        false
    })?;
    if last != 0 {
        return None;
    }
    let mut parser = ProbeParser::new();
    memory.scan(caller, list, |byte| parser.push(byte))?;
    parser.finish()
}

/// Waffle's `runtime_fs.path_probe`: the index of the first pathname that names a regular file
/// (`kind` 1) or a directory (`kind` 2), or `0xffffffff`, at `found` (Waffle docs/host-abi.md).
fn install_probe(
    linker: &mut Linker<Host>,
    namespace: &std::sync::Arc<std::sync::Mutex<Namespace>>,
) -> Result<()> {
    const INVAL: i32 = 28;
    let state = namespace.clone();
    linker.func_wrap(
        "runtime_fs",
        "path_probe",
        move |mut caller: Caller<'_, Host>,
              fd: i32,
              paths: i32,
              length: i32,
              kind: i32,
              found: i32|
              -> Result<i32> {
            let memory = memory(&mut caller)?;
            let size = memory.len(&caller);
            let (Some(list), Some(output)) = (
                span(size, paths, length as u32 as usize),
                span(size, found, 4),
            ) else {
                return Ok(FAULT);
            };
            let Some(names) = read_probe_names(&memory, &caller, list) else {
                return Ok(INVAL);
            };
            let directory = match kind {
                1 => false,
                2 => true,
                _ => return Ok(INVAL),
            };
            let mut state = state.lock().unwrap();
            state.initialize(&mut caller)?;
            let start = state.paths.get(&fd).cloned();
            let Some(start) = start.filter(|_| state.files.contains_key(&fd)) else {
                return Ok(BADF);
            };
            let Ok(start) = String::from_utf8(start.path) else {
                return Ok(ILSEQ);
            };
            let live: Vec<bool> = (0..state.roots.len())
                .map(|index| state.root_fd(index).is_some())
                .collect();
            let scope = ProbeScope::new(&state.roots, &start, &live);
            if !matches!(
                state.roots.kind_in(&scope.start, Some(&scope)),
                Kind::Directory
            ) {
                return Ok(NOTDIR);
            }
            let index = names
                .iter()
                .position(|name| state.roots.names_in(&start, name, directory, &live));
            drop(state);
            let word = index.map_or(u32::MAX, |index| index as u32);
            super::store_word(&memory, &mut caller, output.start, word)?;
            Ok(0)
        },
    )?;
    Ok(())
}

/// Waffle's `runtime_fs.path_realpath`: the canonical guest path in one call, with the
/// result's length at `used` and ENOBUFS when it does not fit (Waffle docs/host-abi.md).
fn install_realpath(
    linker: &mut Linker<Host>,
    namespace: &std::sync::Arc<std::sync::Mutex<Namespace>>,
) -> Result<()> {
    const INVAL: i32 = 28;
    const NOBUFS: i32 = 42;
    let state = namespace.clone();
    linker.func_wrap(
        "runtime_fs",
        "path_realpath",
        move |mut caller: Caller<'_, Host>,
              fd: i32,
              path: i32,
              length: i32,
              buf: i32,
              capacity: i32,
              used: i32|
              -> Result<i32> {
            let memory = memory(&mut caller)?;
            let size = memory.len(&caller);
            let (Some(buffer), Some(output)) = (
                span(size, buf, capacity as u32 as usize),
                span(size, used, 4),
            ) else {
                return Ok(FAULT);
            };
            // Either result would clobber the other.
            if !buffer.is_empty() && buffer.start < output.end && output.start < buffer.end {
                return Ok(INVAL);
            }
            let mut state = state.lock().unwrap();
            state.initialize(&mut caller)?;
            // The pathname is its exact bytes, which need not be UTF-8: a NUL is EINVAL, as in Waffle.
            let path = match read_raw(&mut caller, path, length)? {
                Ok(path) if !path.contains(&0) => path,
                Ok(_) => return Ok(INVAL),
                Err(errno) => return Ok(errno),
            };
            let held = state.paths.get(&fd).cloned();
            let Some(held) = held.filter(|_| state.files.contains_key(&fd)) else {
                return Ok(BADF);
            };
            let virtual_index = state.virtual_root.map(|v| (v - 3) as usize);
            let real = match state.roots.realpath(&held, &path, virtual_index) {
                Ok(real) => real,
                Err(errno) => return Ok(errno),
            };
            drop(state);
            super::store_word(&memory, &mut caller, output.start, real.len() as u32)?;
            if real.len() > buffer.len() {
                return Ok(NOBUFS);
            }
            memory
                .write(&mut caller, buffer.start, &real)
                .ok_or_else(|| anyhow::anyhow!("validated realpath buffer"))?;
            Ok(0)
        },
    )?;
    Ok(())
}

pub(super) const OUTPUT_OFFSET: usize = OUTPUT;
pub(super) const PATH_SLOT_BYTES: usize = SLOT;

/// Raw-byte pathname read preserving non-UTF-8 POSIX bytes while rejecting empty or NUL names.
pub(super) fn read_path_bytes(
    caller: &mut Caller<'_, Host>,
    ptr: i32,
    length: i32,
) -> Result<Result<Vec<u8>, i32>> {
    let memory = memory(caller)?;
    let Some(range) = span(memory.len(&*caller), ptr, length as u32 as usize) else {
        return Ok(Err(FAULT));
    };
    let bytes = memory
        .read(&*caller, range)
        .ok_or_else(|| anyhow::anyhow!("validated path span"))?;
    if bytes.is_empty() || bytes.contains(&0) {
        return Ok(Err(INVAL));
    }
    Ok(Ok(bytes))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum CooperativeEndpoint {
    Alias(Option<u32>),
    Null,
}

pub(super) enum CooperativeResolution {
    Alias {
        logical: u32,
        indirect: bool,
    },
    Null,
    Path {
        root: usize,
        relative: Vec<u8>,
        guest: String,
    },
}

#[derive(Default, Clone, Copy, PartialEq, Eq)]
struct ReservedParents {
    dev: Option<(u64, u64)>,
    dev_fd: Option<(u64, u64)>,
    proc_fd: Option<(u64, u64)>,
}

enum EntryInfo {
    Dir {
        id: Option<(u64, u64)>,
        searchable: bool,
    },
    Link(Vec<u8>),
    Other,
    Missing,
    Failed(i32),
}

fn dir_searchable(dir: &Dir, relative: &[u8]) -> bool {
    let Ok(c_rel) = CString::new(relative) else {
        return false;
    };
    // SAFETY: `dir.as_raw_fd()` is live and `c_rel` is NUL-terminated.
    unsafe { libc::faccessat(dir.as_raw_fd(), c_rel.as_ptr(), libc::X_OK, 0) == 0 }
}

fn join_guest_bytes(prefix: &[Vec<u8>], tail: Option<&[u8]>) -> Vec<u8> {
    let mut out = Vec::new();
    for segment in prefix {
        out.push(b'/');
        out.extend_from_slice(segment);
    }
    if let Some(tail) = tail {
        out.push(b'/');
        out.extend_from_slice(tail);
    }
    if out.is_empty() {
        out.push(b'/');
    }
    out
}

fn is_virtual_dir_bytes(prefix: &[Vec<u8>], name: &[u8]) -> bool {
    match prefix.len() {
        0 => name == b"dev" || name == b"proc",
        1 => (prefix[0] == b"dev" && name == b"fd") || (prefix[0] == b"proc" && name == b"self"),
        2 => prefix[0] == b"proc" && prefix[1] == b"self" && name == b"fd",
        _ => false,
    }
}

fn match_cooperative_endpoint_bytes(
    prefix: &[Vec<u8>],
    parent_id: Option<(u64, u64)>,
    reserved: &ReservedParents,
    name: &[u8],
) -> Option<CooperativeEndpoint> {
    let in_dev = (prefix.len() == 1 && prefix[0] == b"dev")
        || (parent_id.is_some() && parent_id == reserved.dev);
    if in_dev {
        let matched = match name {
            b"null" => Some(CooperativeEndpoint::Null),
            b"stdin" => Some(CooperativeEndpoint::Alias(Some(0))),
            b"stdout" => Some(CooperativeEndpoint::Alias(Some(1))),
            b"stderr" => Some(CooperativeEndpoint::Alias(Some(2))),
            _ => None,
        };
        if matched.is_some() {
            return matched;
        }
    }
    let in_fd = (prefix.len() == 2 && prefix[0] == b"dev" && prefix[1] == b"fd")
        || (prefix.len() == 3
            && prefix[0] == b"proc"
            && prefix[1] == b"self"
            && prefix[2] == b"fd")
        || (parent_id.is_some() && (parent_id == reserved.dev_fd || parent_id == reserved.proc_fd));
    if !in_fd || name.is_empty() || !name.iter().all(u8::is_ascii_digit) {
        return None;
    }
    let logical = std::str::from_utf8(name)
        .ok()
        .and_then(|text| text.parse::<u32>().ok());
    Some(CooperativeEndpoint::Alias(logical))
}

fn push_byte_parts(pending: &mut VecDeque<Vec<u8>>, bytes: &[u8]) {
    for part in bytes
        .split(|&byte| byte == b'/')
        .rev()
        .filter(|part| !part.is_empty() && *part != b".")
    {
        pending.push_front(part.to_vec());
    }
}

fn path_ends_with_dir(bytes: &[u8]) -> bool {
    bytes.ends_with(b"/") || bytes.ends_with(b"/.") || bytes == b"."
}

struct CoopState {
    prefix: Vec<Vec<u8>>,
    parent_id: Option<(u64, u64)>,
    parent_synthetic: bool,
    parent_searchable: bool,
    links_followed: usize,
    indirect: bool,
    trailing_dir: bool,
}

impl Roots {
    fn mount_bytes<'a>(&self, path: &'a [u8]) -> Option<(usize, &'a [u8])> {
        self.mounts
            .iter()
            .enumerate()
            .filter(|(_, (_, guest))| guest.starts_with('/'))
            .filter_map(|(index, (_, guest))| {
                let guest = guest.trim_end_matches('/').as_bytes();
                let rest = path.strip_prefix(guest)?;
                let rest = if rest.is_empty() {
                    rest
                } else {
                    rest.strip_prefix(b"/")?
                };
                Some((guest.len(), index, rest))
            })
            .max_by_key(|(length, ..)| *length)
            .map(|(_, index, rest)| (index, rest))
    }

    fn scope_allows_bytes(&self, scope: &ProbeScope<'_>, index: usize, guest: &[u8]) -> bool {
        if scope.live.get(index).copied().unwrap_or(false) {
            return true;
        }
        let Some(start_mount) = scope.start_mount else {
            return false;
        };
        if start_mount != index {
            return false;
        }
        let base = scope.start.as_bytes();
        guest == base
            || (base == b"/" && guest.starts_with(b"/"))
            || guest
                .strip_prefix(base)
                .is_some_and(|rest| rest.starts_with(b"/"))
    }

    fn has_ancestor_mount(&self, path: &[u8], scope: &ProbeScope<'_>) -> bool {
        self.mounts.iter().enumerate().any(|(index, (_, guest))| {
            let bytes = guest.as_bytes();
            scope.allows_ancestor(index, guest)
                && bytes.len() > path.len()
                && bytes.starts_with(path)
                && bytes[path.len()] == b'/'
        })
    }

    fn entry_info(
        &mut self,
        path: &[u8],
        scope: &ProbeScope<'_>,
        virtual_root: Option<usize>,
    ) -> EntryInfo {
        if self.has_ancestor_mount(path, scope) {
            return EntryInfo::Dir {
                id: None,
                searchable: true,
            };
        }
        let Some((index, rest)) = self.mount_bytes(path) else {
            return EntryInfo::Missing;
        };
        if !self.scope_allows_bytes(scope, index, path) {
            return EntryInfo::Missing;
        }
        let rest = rest.to_vec();
        let Some(dir) = self.dir(index) else {
            return EntryInfo::Missing;
        };
        if rest.is_empty() {
            let id = dir.dir_metadata().ok().map(|meta| (meta.dev(), meta.ino()));
            let searchable = virtual_root == Some(index) || dir_searchable(dir, b".");
            return EntryInfo::Dir { id, searchable };
        }
        let metadata = match dir.symlink_metadata(Path::new(OsStr::from_bytes(&rest))) {
            Ok(metadata) => metadata,
            Err(error) => {
                let errno = wasi_errno(&error);
                return if errno == NOENT {
                    EntryInfo::Missing
                } else {
                    EntryInfo::Failed(errno)
                };
            }
        };
        if metadata.is_dir() {
            let searchable = virtual_root == Some(index) || dir_searchable(dir, &rest);
            return EntryInfo::Dir {
                id: Some((metadata.dev(), metadata.ino())),
                searchable,
            };
        }
        if !metadata.is_symlink() {
            return EntryInfo::Other;
        }
        match dir.read_link_contents(Path::new(OsStr::from_bytes(&rest))) {
            Ok(target) => EntryInfo::Link(target.into_os_string().into_vec()),
            Err(error) => EntryInfo::Failed(wasi_errno(&error)),
        }
    }

    fn follow_reserved_link(
        &mut self,
        state: &mut CoopState,
        pending: &mut VecDeque<Vec<u8>>,
        target: &[u8],
        scope: &ProbeScope<'_>,
        virtual_root: Option<usize>,
    ) -> bool {
        state.links_followed += 1;
        if state.links_followed > MAX_LINKS {
            return false;
        }
        if target.starts_with(b"/") {
            state.prefix.clear();
        }
        push_byte_parts(pending, target);
        self.refresh_parent(state, scope, virtual_root);
        true
    }

    fn step_reserved_entry(
        &mut self,
        state: &mut CoopState,
        pending: &mut VecDeque<Vec<u8>>,
        part: Vec<u8>,
        candidates: &ReservedParents,
        scope: &ProbeScope<'_>,
        virtual_root: Option<usize>,
    ) -> bool {
        if part == b".." {
            state.prefix.pop();
            self.refresh_parent(state, scope, virtual_root);
            return true;
        }
        if match_cooperative_endpoint_bytes(&state.prefix, state.parent_id, candidates, &part)
            .is_some()
        {
            return false;
        }
        let entry = if state.parent_synthetic {
            EntryInfo::Missing
        } else {
            let guest = join_guest_bytes(&state.prefix, Some(&part));
            self.entry_info(&guest, scope, virtual_root)
        };
        match entry {
            EntryInfo::Dir { id, .. } => {
                state.prefix.push(part);
                state.parent_id = id;
                state.parent_synthetic = false;
                true
            }
            EntryInfo::Link(target) => {
                self.follow_reserved_link(state, pending, &target, scope, virtual_root)
            }
            EntryInfo::Missing
                if !pending.is_empty() && is_virtual_dir_bytes(&state.prefix, &part) =>
            {
                state.prefix.push(part);
                state.parent_id = None;
                state.parent_synthetic = true;
                true
            }
            _ => false,
        }
    }

    fn reserved_parent_id(
        &mut self,
        scope: &ProbeScope<'_>,
        virtual_root: Option<usize>,
        candidates: &ReservedParents,
        path: &[u8],
    ) -> Option<(u64, u64)> {
        let mut pending = VecDeque::new();
        push_byte_parts(&mut pending, path);
        let mut state = CoopState {
            prefix: Vec::new(),
            parent_id: None,
            parent_synthetic: false,
            parent_searchable: true,
            links_followed: 0,
            indirect: false,
            trailing_dir: false,
        };
        self.refresh_parent(&mut state, scope, virtual_root);
        while let Some(part) = pending.pop_front() {
            if !self.step_reserved_entry(
                &mut state,
                &mut pending,
                part,
                candidates,
                scope,
                virtual_root,
            ) {
                return None;
            }
        }
        if state.parent_synthetic {
            return None;
        }
        state.parent_id
    }

    fn discover_reserved_parents(
        &mut self,
        scope: &ProbeScope<'_>,
        virtual_root: Option<usize>,
        candidates: &ReservedParents,
    ) -> ReservedParents {
        ReservedParents {
            dev: self.reserved_parent_id(scope, virtual_root, candidates, b"dev"),
            dev_fd: self.reserved_parent_id(scope, virtual_root, candidates, b"dev/fd"),
            proc_fd: self.reserved_parent_id(scope, virtual_root, candidates, b"proc/self/fd"),
        }
    }

    /// Match Waffle's `CooperativeWalk.classifyParents` fixpoint so shadowed physical entries
    /// are excluded and synthetic virtual ancestors participate in reserved-parent discovery.
    fn classify_reserved_parents(
        &mut self,
        scope: &ProbeScope<'_>,
        virtual_root: Option<usize>,
    ) -> (ReservedParents, Option<ReservedParents>) {
        let mut possible =
            self.discover_reserved_parents(scope, virtual_root, &ReservedParents::default());
        loop {
            let confirmed = self.discover_reserved_parents(scope, virtual_root, &possible);
            if confirmed == possible {
                return (confirmed, None);
            }
            let remaining = self.discover_reserved_parents(scope, virtual_root, &confirmed);
            if remaining == possible {
                return (confirmed, Some(possible));
            }
            possible = remaining;
        }
    }

    fn refresh_parent(
        &mut self,
        state: &mut CoopState,
        scope: &ProbeScope<'_>,
        virtual_root: Option<usize>,
    ) {
        let guest = join_guest_bytes(&state.prefix, None);
        match self.entry_info(&guest, scope, virtual_root) {
            EntryInfo::Dir { id, searchable } => {
                state.parent_id = id;
                state.parent_synthetic = false;
                state.parent_searchable = searchable;
            }
            _ => {
                state.parent_id = None;
                state.parent_synthetic = true;
                state.parent_searchable = true;
            }
        }
    }

    fn step_cooperative_entry(
        &mut self,
        state: &mut CoopState,
        pending: &mut VecDeque<Vec<u8>>,
        part: Vec<u8>,
        follow: bool,
        scope: &ProbeScope<'_>,
        virtual_root: Option<usize>,
    ) -> Result<(), i32> {
        let is_last = pending.is_empty();
        let entry = if state.parent_synthetic {
            EntryInfo::Missing
        } else {
            let guest = join_guest_bytes(&state.prefix, Some(&part));
            self.entry_info(&guest, scope, virtual_root)
        };
        match entry {
            EntryInfo::Failed(errno) => Err(errno),
            EntryInfo::Dir { id, searchable } => {
                state.prefix.push(part);
                state.parent_id = id;
                state.parent_synthetic = false;
                state.parent_searchable = searchable;
                Ok(())
            }
            EntryInfo::Link(target) if !is_last || follow || state.trailing_dir => {
                state.links_followed += 1;
                if state.links_followed > MAX_LINKS {
                    return Err(LOOP);
                }
                state.indirect = true;
                if is_last && path_ends_with_dir(&target) {
                    state.trailing_dir = true;
                }
                if target.starts_with(b"/") {
                    state.prefix.clear();
                }
                push_byte_parts(pending, &target);
                self.refresh_parent(state, scope, virtual_root);
                Ok(())
            }
            EntryInfo::Other | EntryInfo::Link(_) => {
                if !is_last || state.trailing_dir {
                    return Err(NOTDIR);
                }
                state.prefix.push(part);
                state.parent_synthetic = false;
                Ok(())
            }
            EntryInfo::Missing => {
                if !is_last && is_virtual_dir_bytes(&state.prefix, &part) {
                    state.prefix.push(part);
                    state.parent_id = None;
                    state.parent_synthetic = true;
                    state.parent_searchable = true;
                    return Ok(());
                }
                if !is_last || state.parent_synthetic {
                    return Err(NOENT);
                }
                state.prefix.push(part);
                Ok(())
            }
        }
    }

    fn finish_cooperative_endpoint(
        endpoint: CooperativeEndpoint,
        trailing_dir: bool,
        has_more: bool,
        indirect: bool,
    ) -> Result<CooperativeResolution, i32> {
        if trailing_dir || has_more {
            return Err(NOTDIR);
        }
        match endpoint {
            CooperativeEndpoint::Alias(Some(logical)) => {
                Ok(CooperativeResolution::Alias { logical, indirect })
            }
            CooperativeEndpoint::Alias(None) => Err(NOENT),
            CooperativeEndpoint::Null => Ok(CooperativeResolution::Null),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn step_cooperative_part(
        &mut self,
        state: &mut CoopState,
        pending: &mut VecDeque<Vec<u8>>,
        part: Vec<u8>,
        follow: bool,
        reserved: &ReservedParents,
        ambiguous: Option<&ReservedParents>,
        scope: &ProbeScope<'_>,
        virtual_root: Option<usize>,
    ) -> Result<Option<CooperativeResolution>, i32> {
        const ENOTCAPABLE: i32 = 76;
        if !state.parent_searchable {
            return Err(ACCES);
        }
        if part == b".." {
            state.indirect = true;
            state.prefix.pop();
            self.refresh_parent(state, scope, virtual_root);
            return Ok(None);
        }
        if let Some(endpoint) =
            match_cooperative_endpoint_bytes(&state.prefix, state.parent_id, reserved, &part)
        {
            return Self::finish_cooperative_endpoint(
                endpoint,
                state.trailing_dir,
                !pending.is_empty(),
                state.indirect,
            )
            .map(Some);
        }
        if let Some(amb) = ambiguous
            && match_cooperative_endpoint_bytes(&state.prefix, state.parent_id, amb, &part)
                .is_some()
        {
            return Err(ENOTCAPABLE);
        }
        self.step_cooperative_entry(state, pending, part, follow, scope, virtual_root)?;
        Ok(None)
    }

    /// Scoped component walk for Waffle's `runtime_fs.path_open_cooperative`.
    pub(super) fn resolve_cooperative(
        &mut self,
        live_roots: &[bool],
        virtual_root: Option<usize>,
        path: &[u8],
        follow: bool,
    ) -> Result<CooperativeResolution, i32> {
        let scope = ProbeScope::new(self, "/", live_roots);
        let (reserved, ambiguous) = self.classify_reserved_parents(&scope, virtual_root);
        let mut pending = VecDeque::new();
        push_byte_parts(&mut pending, path);
        let mut state = CoopState {
            prefix: Vec::new(),
            parent_id: None,
            parent_synthetic: false,
            parent_searchable: true,
            links_followed: 0,
            indirect: false,
            trailing_dir: path_ends_with_dir(path),
        };
        self.refresh_parent(&mut state, &scope, virtual_root);

        while let Some(part) = pending.pop_front() {
            if let Some(done) = self.step_cooperative_part(
                &mut state,
                &mut pending,
                part,
                follow,
                &reserved,
                ambiguous.as_ref(),
                &scope,
                virtual_root,
            )? {
                return Ok(done);
            }
        }

        if state.parent_synthetic {
            return Err(NOENT);
        }
        let guest_bytes = join_guest_bytes(&state.prefix, None);
        let Some((root, rest)) = self.mount_bytes(&guest_bytes) else {
            return Err(NOENT);
        };
        if !self.scope_allows_bytes(&scope, root, &guest_bytes) {
            return Err(PERM);
        }
        let mut relative = if rest.is_empty() {
            b".".to_vec()
        } else {
            rest.to_vec()
        };
        if state.trailing_dir && relative != b"." {
            relative.push(b'/');
        }
        Ok(CooperativeResolution::Path {
            root,
            relative,
            guest: String::from_utf8_lossy(&guest_bytes).into_owned(),
        })
    }

    /// Raw-byte scoped path resolution for `runtime_fs.path_permissions_get` and
    /// `runtime_fs.path_realpath`.
    fn resolve_bytes_in(
        &mut self,
        start: &[u8],
        path: &[u8],
        walk: ByteWalk,
        live_roots: &[bool],
        virtual_root: Option<usize>,
    ) -> Result<ResolvedBytes, i32> {
        let scope = ProbeScope::from_bytes(self, start, live_roots);
        let mut pending = VecDeque::new();
        let start_bytes = start;
        let start_segments: Vec<Vec<u8>> = if path.starts_with(b"/") {
            Vec::new()
        } else {
            start_bytes
                .split(|&b| b == b'/')
                .filter(|p| !p.is_empty() && *p != b".")
                .map(|p| p.to_vec())
                .collect()
        };
        let mut prefix = start_segments;
        push_byte_parts(&mut pending, path);
        let trailing_dir = path_ends_with_dir(path);
        if walk.directories && trailing_dir {
            pending.push_back(DIRECTORY.as_bytes().to_vec());
        }
        let follow_last = walk.follow || trailing_dir;
        let mut links_followed = 0usize;

        while let Some(part) = pending.pop_front() {
            // The component before a mark is no longer last, so it must be a directory.
            if part == DIRECTORY.as_bytes() {
                continue;
            }
            if part == b".." {
                prefix.pop();
                let current = join_guest_bytes(&prefix, None);
                let Some((idx, _)) = self.mount_bytes(&current) else {
                    return Err(NOENT);
                };
                if !self.scope_allows_bytes(&scope, idx, &current) {
                    return Err(PERM);
                }
                continue;
            }
            let is_last = pending.is_empty();
            let guest = join_guest_bytes(&prefix, Some(&part));
            if is_last && !follow_last {
                prefix.push(part);
                break;
            }
            match self.entry_info(&guest, &scope, virtual_root) {
                EntryInfo::Link(target) => {
                    links_followed += 1;
                    if links_followed > MAX_LINKS {
                        return Err(LOOP);
                    }
                    if target.starts_with(b"/") {
                        prefix.clear();
                    }
                    if walk.directories && path_ends_with_dir(&target) {
                        pending.push_front(DIRECTORY.as_bytes().to_vec());
                    }
                    push_byte_parts(&mut pending, &target);
                }
                EntryInfo::Dir {
                    searchable: false, ..
                } if !is_last => return Err(ACCES),
                EntryInfo::Dir { .. } => prefix.push(part),
                EntryInfo::Other if !is_last || trailing_dir => return Err(NOTDIR),
                EntryInfo::Other => prefix.push(part),
                EntryInfo::Missing => return Err(NOENT),
                EntryInfo::Failed(errno) => return Err(errno),
            }
        }
        let guest_bytes = join_guest_bytes(&prefix, None);
        let Some((root, rest)) = self.mount_bytes(&guest_bytes) else {
            return Err(NOENT);
        };
        if !self.scope_allows_bytes(&scope, root, &guest_bytes) {
            return Err(PERM);
        }
        let is_dir = matches!(
            self.entry_info(&guest_bytes, &scope, virtual_root),
            EntryInfo::Dir { .. }
        );
        let relative = if rest.is_empty() {
            b".".to_vec()
        } else {
            rest.to_vec()
        };
        Ok(ResolvedBytes {
            root,
            relative,
            guest: guest_bytes,
            is_dir,
        })
    }
}

/// How [`Roots::resolve_bytes_in`] treats the last component and trailing slashes.
#[derive(Clone, Copy)]
struct ByteWalk {
    /// Follow a link in the last component, as a trailing `/` also does.
    follow: bool,
    /// A path or link target ending in `/` or `/.` (or being `.`) makes the component before it
    /// a directory, as realpath(3) requires; a [`DIRECTORY`] mark stands for it while walking.
    directories: bool,
}

/// A path [`Roots::resolve_bytes_in`] resolved.
struct ResolvedBytes {
    root: usize,
    /// The path beneath mount `root`, `.` for the mount itself.
    relative: Vec<u8>,
    /// The absolute guest path.
    guest: Vec<u8>,
    is_dir: bool,
}

/// Query Unix mode and effective caller access bits within a preopen directory.
fn query_dir_permissions(dir: &Dir, relative: &[u8]) -> Result<[u32; 4], i32> {
    let metadata = dir
        .symlink_metadata(Path::new(OsStr::from_bytes(relative)))
        .map_err(|error| wasi_errno(&error))?;
    let mode = metadata.mode() & 0o7777;
    if metadata.file_type().is_symlink() {
        let access = (mode >> 6) & 6;
        return Ok([mode, 0o7777, access, 6]);
    }
    let is_dir = metadata.is_dir();
    let c_rel = CString::new(relative).map_err(|_| INVAL)?;
    let raw_fd = dir.as_raw_fd();
    let can = |flag: libc::c_int| -> bool {
        // SAFETY: `raw_fd` is a live directory descriptor and `c_rel` is NUL-terminated.
        unsafe { libc::faccessat(raw_fd, c_rel.as_ptr(), flag, 0) == 0 }
    };
    let mut access = 0u32;
    if can(libc::R_OK) {
        access |= 4;
    }
    if can(libc::W_OK) {
        access |= 2;
    }
    if is_dir && can(libc::X_OK) {
        access |= 1;
    }
    let access_supported = if is_dir { 7 } else { 6 };
    Ok([mode, 0o7777, access, access_supported])
}

/// Waffle's `runtime_fs.path_permissions_get` (docs/host-abi.md, "Inode permission query").
fn install_permissions(
    linker: &mut Linker<Host>,
    namespace: &std::sync::Arc<std::sync::Mutex<Namespace>>,
) -> Result<()> {
    const NOTSUP: i32 = 58;
    let state = namespace.clone();
    linker.func_wrap(
        "runtime_fs",
        "path_permissions_get",
        move |mut caller: Caller<'_, Host>,
              fd: i32,
              path: i32,
              length: i32,
              flags: i32,
              out: i32|
              -> Result<i32> {
            if (flags as u32) & !1 != 0 {
                return Ok(NOTSUP);
            }
            let memory = memory(&mut caller)?;
            let size = memory.len(&caller);
            let Some(output) = span(size, out, 16) else {
                return Ok(FAULT);
            };
            let path_bytes = match read_path_bytes(&mut caller, path, length)? {
                Ok(bytes) => bytes,
                Err(errno) => return Ok(errno),
            };
            let follow = (flags & 1) != 0 || path_bytes.ends_with(b"/");
            let mut state = state.lock().unwrap();
            state.initialize(&mut caller)?;
            if !state.files.contains_key(&fd) {
                if caller.data().processes.is_dir(fd) {
                    return Ok(NOTCAPABLE);
                }
                return Ok(if caller.data().processes.owns(fd) {
                    NOTDIR
                } else {
                    BADF
                });
            }
            if state.dir_base_rights(fd) & RIGHT_PATH_FILESTAT_GET == 0 {
                return Ok(NOTCAPABLE);
            }
            let Some(start) = state.paths.get(&fd).map(|held| held.path.clone()) else {
                return Ok(BADF);
            };
            let live: Vec<bool> = (0..state.roots.len())
                .map(|index| state.root_fd(index).is_some())
                .collect();
            let virtual_index = state.virtual_root.map(|v| (v - 3) as usize);
            let walk = ByteWalk {
                follow,
                directories: false,
            };
            let ResolvedBytes {
                root,
                relative,
                is_dir,
                ..
            } = match state
                .roots
                .resolve_bytes_in(&start, &path_bytes, walk, &live, virtual_index)
            {
                Ok(resolved) => resolved,
                Err(errno) => return Ok(errno),
            };
            let words = if state.virtual_root == Some(3 + root as i32) {
                if relative == b"." || is_dir {
                    [0o555, 0o7777, 5, 7]
                } else {
                    return Ok(NOENT);
                }
            } else {
                let Some(dir) = state.roots.dir(root) else {
                    return Ok(PERM);
                };
                match query_dir_permissions(dir, &relative) {
                    Ok(words) => words,
                    Err(errno) => return Ok(errno),
                }
            };
            drop(state);
            let mut bytes = [0u8; 16];
            for (index, word) in words.into_iter().enumerate() {
                bytes[index * 4..index * 4 + 4].copy_from_slice(&word.to_le_bytes());
            }
            memory
                .write(&mut caller, output.start, &bytes)
                .ok_or_else(|| anyhow::anyhow!("validated permissions buffer"))?;
            Ok(0)
        },
    )?;
    Ok(())
}

fn install_readlink(
    linker: &mut Linker<Host>,
    store: &mut Store<Host>,
    namespace: &std::sync::Arc<std::sync::Mutex<Namespace>>,
) -> Result<()> {
    let delegate = original(linker, store, "path_readlink")?;
    let state = namespace.clone();
    linker.func_wrap(
        "wasi_snapshot_preview1",
        "path_readlink",
        move |mut caller: Caller<'_, Host>,
              fd: i32,
              path: i32,
              length: i32,
              buf: i32,
              capacity: i32,
              out: i32|
              -> Result<i32> {
            let mut state = state.lock().unwrap();
            state.initialize(&mut caller)?;
            let Some(&actual) = state.files.get(&fd) else {
                return Ok(if caller.data().processes.is_dir(fd) {
                    NOTCAPABLE
                } else {
                    BADF
                });
            };
            if state.dir_base_rights(fd) & RIGHT_PATH_READLINK == 0 {
                return Ok(NOTCAPABLE);
            }
            let args = [actual, path, length, buf, capacity, out].map(Val::I32);
            let result = call_values(&delegate, &mut caller, &args)?;
            if result != PERM && result != ILSEQ && !(result != 0 && state.is_virtual_root(fd)) {
                return Ok(result);
            }
            // cap-std reads no absolute target, and wasmtime returns ILSEQ for a target that is
            // not UTF-8: read it here, as the bytes written.
            let memory = memory(&mut caller)?;
            let size = memory.len(&caller);
            let (Some(buffer), Some(output)) = (
                span(size, buf, capacity as u32 as usize),
                span(size, out, 4),
            ) else {
                return Ok(FAULT);
            };
            let resolved = match resolve_arg(&mut state, &mut caller, fd, (path, length), false)? {
                Ok(resolved) => resolved,
                Err(errno) => return Ok(errno),
            };
            let Some(dir) = state.roots.dir(resolved.root) else {
                return Ok(PERM);
            };
            let mut target = match dir.read_link_contents(&resolved.relative) {
                Ok(target) => target.into_os_string().into_vec(),
                Err(error) => return Ok(wasi_errno(&error)),
            };
            target.truncate(buffer.len());
            drop(state);
            memory
                .write(&mut caller, buffer.start, &target)
                .ok_or_else(|| anyhow::anyhow!("validated readlink buffer"))?;
            super::store_word(&memory, &mut caller, output.start, target.len() as u32)?;
            Ok(0)
        },
    )?;
    Ok(())
}

fn install_symlink(
    linker: &mut Linker<Host>,
    store: &mut Store<Host>,
    namespace: &std::sync::Arc<std::sync::Mutex<Namespace>>,
) -> Result<()> {
    let delegate = original(linker, store, "path_symlink")?;
    let state = namespace.clone();
    linker.func_wrap(
        "wasi_snapshot_preview1",
        "path_symlink",
        move |mut caller: Caller<'_, Host>,
              target: i32,
              target_length: i32,
              fd: i32,
              path: i32,
              length: i32|
              -> Result<i32> {
            let mut state = state.lock().unwrap();
            state.initialize(&mut caller)?;
            let Some(&actual) = state.files.get(&fd) else {
                return Ok(if caller.data().processes.is_dir(fd) {
                    NOTCAPABLE
                } else {
                    BADF
                });
            };
            if state.dir_base_rights(fd) & RIGHT_PATH_SYMLINK == 0 {
                return Ok(NOTCAPABLE);
            }
            let args = [target, target_length, actual, path, length].map(Val::I32);
            let result = call_values(&delegate, &mut caller, &args)?;
            if result != PERM && result != ILSEQ && !(result != 0 && state.is_virtual_root(fd)) {
                return Ok(result);
            }
            // cap-std creates no absolute target, and wasmtime refuses a target that is not
            // UTF-8 with ILSEQ: store its bytes as written, under the link's parent resolved in
            // the guest namespace.
            let target = match read_raw(&mut caller, target, target_length)? {
                Ok(target) => target,
                Err(errno) => return Ok(errno),
            };
            let target = OsStr::from_bytes(&target);
            let resolved = match resolve_arg(&mut state, &mut caller, fd, (path, length), false)? {
                Ok(resolved) => resolved,
                Err(errno) => return Ok(errno),
            };
            if state.virtual_root == Some(3 + resolved.root as i32) {
                return Ok(PERM);
            }
            let Some(dir) = state.roots.dir(resolved.root) else {
                return Ok(PERM);
            };
            Ok(match dir.symlink_contents(target, &resolved.relative) {
                Ok(()) => 0,
                Err(error) => wasi_errno(&error),
            })
        },
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A host directory mounted at guest `/` and one mounted at `/mnt`, removed on drop.
    struct Mounts(PathBuf);

    impl Mounts {
        fn new() -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let root = std::env::temp_dir().join(format!("bunwasm-links-{nanos}"));
            for dir in [
                "root/real/dir",
                "root/real/pkg",
                "root/home/user/node_modules",
                "root/app/node_modules/vue",
                "mnt/data",
            ] {
                std::fs::create_dir_all(root.join(dir)).unwrap();
            }
            std::fs::write(root.join("root/real/dir/file.txt"), "x").unwrap();
            std::fs::write(root.join("root/real/pkg/index.js"), "x").unwrap();
            let link = |target: &str, at: &str| {
                std::os::unix::fs::symlink(target, root.join(at)).unwrap();
            };
            link("../../../real/dir", "root/home/user/node_modules/pkg");
            link("/real/dir", "root/home/user/abs");
            link("/mnt/data", "root/home/user/mounted");
            link("self", "root/home/user/self");
            link("missing", "root/home/user/dangling");
            link("/real/dir/file.txt/", "root/home/user/slashed");
            link("/real/pkg", "root/app/node_modules/abs");
            link("../../real/pkg", "root/app/node_modules/rel");
            link("missing", "root/app/node_modules/dangling");
            link("loop", "root/app/loop");
            Self(root)
        }

        fn roots(&self) -> Roots {
            Roots::new(vec![
                (self.0.join("root"), "/".to_owned()),
                (self.0.join("mnt"), "/mnt".to_owned()),
            ])
        }
    }

    impl Drop for Mounts {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn names_answers_as_a_following_stat() {
        let mounts = Mounts::new();
        let mut roots = mounts.roots();
        let cases = [
            ("/", "app/node_modules/vue", true, true),
            ("/", "app/node_modules/vue", false, false),
            ("/", "real/pkg/index.js", false, true),
            ("/", "real/pkg/index.js", true, false),
            ("/", "app/node_modules/abs/index.js", false, true),
            ("/", "app/node_modules/rel", true, true),
            ("/app", "../real/pkg/index.js", false, true),
            ("/", "app/node_modules/dangling", true, false),
            ("/", "app/loop", false, false),
            ("/", "real/pkg/index.js/", false, false),
            ("/", "real/pkg/index.js/.", false, false),
            ("/", "real/pkg/index.js/x", false, false),
            ("/home/user", "slashed", false, false),
            ("/", "app/missing/x", true, false),
            ("/", "/real/pkg", true, false),
            ("/", "", true, false),
            ("/", ".", true, true),
        ];
        for (start, path, directory, expected) in cases {
            assert_eq!(
                roots.names(start, path, directory),
                expected,
                "{start} {path} {directory}"
            );
        }
    }

    #[test]
    fn probe_lists_end_in_a_nul_and_hold_at_most_the_limit() {
        assert_eq!(
            probe_names(b"a\0b/c\0"),
            Some(vec!["a".into(), "b/c".into()])
        );
        assert_eq!(probe_names(b"\0"), Some(vec![String::new()]));
        assert_eq!(probe_names(b""), None);
        assert_eq!(probe_names(b"a"), None);
        assert_eq!(probe_names(b"\xff\0"), None);
        assert!(probe_names(&b"a\0".repeat(PROBE_LIMIT)).is_some());
        assert_eq!(probe_names(&b"a\0".repeat(PROBE_LIMIT + 1)), None);
        assert_eq!(probe_names(&b"a\0".repeat(100_000)), None);
        // Reject the very first byte after the 64th NUL without buffering a 65th pathname.
        let mut parser = ProbeParser::new();
        for &byte in &b"a\0".repeat(PROBE_LIMIT) {
            assert!(parser.push(byte));
        }
        assert!(!parser.push(b'x'));
        assert!(parser.current.is_empty());
        assert_eq!(parser.finish(), None);
    }

    #[test]
    fn names_in_ignores_closed_preopens() {
        let mounts = Mounts::new();
        let mut roots = mounts.roots();
        assert!(roots.names_in("/", "mnt/data", true, &[true, true]));
        assert!(roots.names_in("/home/user", "mounted", true, &[true, true]));
        // Closing `/mnt` prevents probes from consulting that mount directly or via symlink.
        assert!(!roots.names_in("/", "mnt/data", true, &[true, false]));
        assert!(!roots.names_in("/", "mnt", true, &[true, false]));
        assert!(!roots.names_in("/home/user", "mounted", true, &[true, false]));
        // The still-open `/` preopen continues to resolve normally.
        assert!(roots.names_in("/", "real/pkg/index.js", false, &[true, false]));
        // Closing `/` still allows probes from an independently opened child directory beneath it,
        // while rejecting paths that climb out of that child directory into the closed preopen.
        let child_scope = ProbeScope::new(&roots, "/app", &[false, true]);
        assert!(matches!(
            roots.kind_in(&child_scope.start, Some(&child_scope)),
            Kind::Directory
        ));
        assert!(roots.names_in("/app", "node_modules/vue", true, &[false, true]));
        assert!(roots.names_in(
            "/app",
            "node_modules/../node_modules/vue",
            true,
            &[false, true]
        ));
        assert!(!roots.names_in("/app", "../app/node_modules/vue", true, &[false, true]));
        assert!(!roots.names_in("/app", "../real/pkg/index.js", false, &[false, true]));
        assert!(!roots.names_in("/app", "node_modules/rel", true, &[false, true]));
        assert!(roots.names_in("/home/user", "node_modules", true, &[false, true]));
        assert!(!roots.names_in("/home/user", "..", true, &[false, true]));
        assert!(roots.names_in("/home/user", "mounted", true, &[false, true]));
    }

    #[test]
    fn names_follows_relative_symlink_to_non_utf8_directory() {
        let mounts = Mounts::new();
        let raw_dir = std::ffi::OsString::from_vec(b"nonutf8-\xff".to_vec());
        let target_dir = mounts.0.join("root/real").join(&raw_dir);
        std::fs::create_dir_all(&target_dir).unwrap();
        std::fs::write(target_dir.join("index.js"), "x").unwrap();
        let mut rel_target = std::ffi::OsString::from("../../real/");
        rel_target.push(&raw_dir);
        std::os::unix::fs::symlink(&rel_target, mounts.0.join("root/app/node_modules/nonutf8"))
            .unwrap();
        let mut roots = mounts.roots();
        assert!(roots.names("/", "app/node_modules/nonutf8", true));
        assert!(!roots.names("/", "app/node_modules/nonutf8", false));
        assert!(roots.names("/", "app/node_modules/nonutf8/index.js", false));
        assert!(!roots.names("/", "app/node_modules/nonutf8/index.js/", false));
    }

    #[test]
    fn realpath_follows_every_link_in_the_guest_namespace() {
        let mounts = Mounts::new();
        let mut roots = mounts.roots();
        // A descriptor opened by `start` records the directory it holds, then answers from there.
        let real = |roots: &mut Roots, start: &str, path: &str| {
            let start = roots.canonical(b"/", start.as_bytes(), true, None)?;
            let held = roots.hold(start, None);
            roots
                .realpath(&held, path.as_bytes(), None)
                .map(|real| String::from_utf8(real).unwrap())
        };
        let cases = [
            (
                "/",
                "home/user/node_modules/pkg/file.txt",
                Ok("/real/dir/file.txt"),
            ),
            ("/", "home/user/abs/", Ok("/real/dir")),
            (
                "/home/user",
                "abs/../dir/file.txt",
                Ok("/real/dir/file.txt"),
            ),
            ("/home/user", "mounted", Ok("/mnt/data")),
            ("/home/user", "../..", Ok("/")),
            ("/", ".", Ok("/")),
            ("/", "home/user/missing", Err(NOENT)),
            ("/", "home/user/dangling", Err(NOENT)),
            ("/", "real/dir/file.txt/", Err(NOTDIR)),
            ("/", "real/dir/file.txt/x", Err(NOTDIR)),
            ("/", "real/dir/file.txt/.", Err(NOTDIR)),
            ("/home/user", "slashed", Err(NOTDIR)),
            ("/", "real/dir/.", Ok("/real/dir")),
            ("/home/user", "abs/.", Ok("/real/dir")),
            ("/", "home/user/self", Err(LOOP)),
            ("/", "/real", Err(PERM)),
            ("/real/dir/file.txt", "x", Err(NOTDIR)),
            // A descriptor opened through a link holds the directory the link names.
            ("/home/user/abs", ".", Ok("/real/dir")),
            ("/home/user/abs", "file.txt", Ok("/real/dir/file.txt")),
            ("/home/user/node_modules/pkg", "..", Ok("/real")),
            ("/home/user/dangling", ".", Err(NOENT)),
        ];
        for (start, path, expected) in cases {
            let expected = expected.map(str::to_owned);
            assert_eq!(real(&mut roots, start, path), expected, "{start} {path}");
        }
    }

    #[test]
    fn realpath_keeps_link_targets_and_names_as_bytes() {
        let mounts = Mounts::new();
        let raw = |bytes: &[u8]| std::ffi::OsString::from_vec(bytes.to_vec());
        let user = mounts.0.join("root/home/user");
        std::fs::write(user.join(raw(b"raw\xff.cjs")), "raw").unwrap();
        std::fs::write(user.join("raw\u{FFFD}.cjs"), "replacement").unwrap();
        std::fs::create_dir(user.join(raw(b"dir\x80"))).unwrap();
        std::os::unix::fs::symlink(raw(b"raw\xff.cjs"), user.join("live")).unwrap();
        std::os::unix::fs::symlink(raw(b"\xff"), user.join("gone")).unwrap();
        std::os::unix::fs::symlink(raw(b"dir\x80/"), user.join("into")).unwrap();
        std::os::unix::fs::symlink(raw(b"raw\xff.cjs/"), user.join("file-slash")).unwrap();
        let mut roots = mounts.roots();
        type Case<'a> = (&'a [u8], Result<&'a [u8], i32>);
        let cases: [Case<'_>; 7] = [
            (b"live", Ok(b"/home/user/raw\xff.cjs")),
            (b"raw\xff.cjs", Ok(b"/home/user/raw\xff.cjs")),
            (
                "raw\u{FFFD}.cjs".as_bytes(),
                Ok("/home/user/raw\u{FFFD}.cjs".as_bytes()),
            ),
            (b"gone", Err(NOENT)),
            (b"into/../into", Ok(b"/home/user/dir\x80")),
            (b"dir\x80/..", Ok(b"/home/user")),
            (b"file-slash", Err(NOTDIR)),
        ];
        let user = roots.hold(b"/home/user".to_vec(), None);
        for (path, expected) in cases {
            assert_eq!(
                roots.realpath(&user, path, None),
                expected.map(<[u8]>::to_vec),
                "{}",
                path.escape_ascii()
            );
        }
    }
}
