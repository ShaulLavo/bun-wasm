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
issued is refused with `EINVAL`. Cookies stay valid while the descriptor is open.

Entries are statted for their inode only as they are written into the guest's
buffer, and one whose stat, or cap-std's fallback stat for its type, reports not
found is left out. Other errors still fail the call. The descriptor caches the
sorted names and types between calls of one traversal, never stats. It reads
them again at cookie 0, or when it has no cached listing, and drops the cache
once a call reaches the end. Entries created after the listing was read can be
missing from that traversal, which POSIX allows.

Wasmtime 51 and upstream `main` (`26f6ca575e955db17e8fe574fad5ac5be5fcb326`)
still stat every entry with `?` and still skip entries by count, so updating
Wasmtime does not remove the patch. A ready-to-file upstream report is kept with
the owner's upstream bug list.

`crates/bunwasm-host/src/slots/tests.rs` covers four cases:

- reading in small pages while one returned and one unreturned entry are
  unlinked: the unreturned one is never returned, and every other entry is
  returned once;
- resuming after an entry cut short, with the cookie's own entry unlinked, and
  then with an earlier entry unlinked as well;
- refusing a cookie the descriptor never issued;
- unlinking an entry between the listing and its inode stat, through a `tracing`
  subscriber scoped to the call (the patch traces each stat).

Paging stops with a failure if a full page does not move the cookie.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| [`third_party/wasmtime-wasi/src/p1.rs`, `fd_readdir`](#wasmtime-wasi-readdir-of-a-changing-directory) | Upstream bug | Entries unlinked during the listing are left out instead of failing the call with `ENOENT`, and cookies name the entry they follow, so paging survives unlinks. |
