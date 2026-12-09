## Wasmtime WASI readdir of a changing directory

Class **Upstream bug**. `third_party/wasmtime-wasi/` copies the published
`wasmtime-wasi` 39.0.2 package, upstream `bytecodealliance/wasmtime` revision
`f66a5b61465c937aba66d73cd5d82f763cc3074f` (`crates/wasi`). Its Apache license is
retained. Registry cache marker files and the published `Cargo.lock` are omitted.

Only `src/p1.rs` changes. Upstream Preview 1 `fd_readdir` reads the whole
directory through the Preview 2 stream and then stats each entry for its inode,
failing the whole call with `ENOENT` when an entry was unlinked in between. POSIX
`readdir` may or may not return such an entry, but never fails over it. Upstream
also lists the directory again on every call and skips `cookie` entries of that
new listing, so an entry created or removed between pages shifts the rest: one
that was never removed is skipped or returned twice. `bun install` lists the
project directory while lockfile temp files are created and renamed there, and
reported a bare `error: ENOENT`.

Cookies now work the way Waffle's browser `fd_readdir` issues them. Past `.` (1)
and `..` (2), each directory descriptor issues one cookie per entry name, on that
entry's first return, and a cookie names the entry it follows. A call reads the
listing sorted by name and continues after the cookie's name, which still works
when that entry, or any earlier one, was unlinked, so a traversal never loses or
repeats an entry that stays in the directory. A cookie the descriptor never
issued is refused with `EINVAL`, and it is checked before the directory is read.
A call with an empty buffer returns before issuing any cookie, so a cookie that
was never returned to the guest never becomes valid. Cookies stay valid while
the descriptor is open.

A call reads the directory before it writes anything, `.` and `..` included, so
a directory that cannot be read fails with the same error at every buffer size,
an empty one and one that only `.` and `..` fill too. A call that continues a
cached listing still opens the directory for reading first, without reading it,
so a traversal whose directory became unreadable fails at every buffer size, as
upstream's fresh read does, and keeps its cache for a later call.

Entries are statted only as they are written into the guest's buffer, without
following symlinks, and their type and inode both come from that one stat, so an
entry replaced by one of another type is described as it is now. One whose stat
reports not found is left out. Other errors still fail the call. The descriptor
caches the sorted names between calls of one traversal, never types or stats. Any
call at cookie 0 drops the cache, even one whose page holds only `.` and `..`; a
call reads the names again when it has no cache, and drops the cache once it
reaches the end. Entries created after the listing was read can be missing from
that traversal, which POSIX allows. A name the host returns twice while the
directory changes is listed once.

A descriptor keeps the name of every entry it issued a cookie for until it is
closed, so a long-lived handle on a directory whose entries keep changing holds
every name it has returned. That is accepted for now.

Upstream's `p1_fd_readdir` test program (`test_fd_readdir_past_end`) reads at the
last entry's `d_next` plus one and expects an empty result. That cookie was never
issued, so the patch refuses it with `EINVAL`, as Waffle's browser `fd_readdir`
does. wasi-libc's `readdir` resumes only with a `d_next` it was given
(`libc-bottom-half/cloudlibc/src/libc/dirent/readdir.c`), and `telldir` and
`seekdir` pass cookies through unchanged, so programs built on it never send
such a cookie. The vendored `tests/all/p1.rs` still lists `p1_fd_readdir`, but
the published package has no `test-programs-artifacts` dependency and the crate
is not a workspace member, so those tests never build here; built upstream, that
one case would fail. The upstream report records the difference.

Wasmtime 51 and upstream `main` (`26f6ca575e955db17e8fe574fad5ac5be5fcb326`)
still stat every entry with `?` and still skip entries by count, so updating
Wasmtime does not remove the patch. It is not reported upstream yet.

The cases live in `crates/bunwasm-host/src/readdir_conformance.rs`, which
promoted process descriptors run as well; `crates/bunwasm-host/src/slots/tests.rs`
runs them through this adapter:

- reading a fresh listing of names of different lengths in pages of several
  sizes: each gives `.`, `..` and every name once, in byte order;
- reading in small pages while one returned and one unreturned entry are
  unlinked: the unreturned one is never returned, and every other entry is
  returned once;
- resuming after an entry cut short, with the cookie's own entry unlinked, and
  then with an earlier entry unlinked as well;
- refusing a cookie the descriptor never issued, with an empty buffer too;
- an empty-buffer call at cookie 2, after which cookie 3 is still refused;
- a read at cookie 0 whose page holds only `.` and `..`, after an entry was
  created, followed by a resume at cookie 2 that lists the new entry;
- an unreturned file replaced by a directory between pages, which is returned
  as a directory;
- a directory whose permissions are removed after it was opened, read at
  cookie 0 with buffers of 0, 1, 25, 51, 52 and 4096 bytes: every size gets the
  same error, or every size succeeds with the start of the same page;
- the same for a traversal under way: after a page that held only `.`, the
  permissions are removed, and reads at cookie 1 with buffers of 0, 1, 26 and
  27 bytes, made before one of 4096, answer alike. Pages are compared without
  each header's padding.

`slots/tests.rs` also unlinks an entry between the listing and its inode stat,
through a `tracing` subscriber scoped to the call (the patch traces each stat).

Paging stops with a failure if a full page does not move the cookie.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| [`third_party/wasmtime-wasi/src/p1.rs`, `fd_readdir`](#wasmtime-wasi-readdir-of-a-changing-directory) | Upstream bug | Entries unlinked during the listing are left out instead of failing the call with `ENOENT`, and cookies name the entry they follow, so paging survives unlinks. An empty-buffer call issues no cookie. |
