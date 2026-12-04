## Wasmtime WASI readdir of a changing directory

Class **Upstream bug**. `third_party/wasmtime-wasi/` copies the published
`wasmtime-wasi` 39.0.2 package, upstream `bytecodealliance/wasmtime` revision
`f66a5b61465c937aba66d73cd5d82f763cc3074f` (`crates/wasi`). Its Apache license is
retained. Registry cache marker files and the published `Cargo.lock` are omitted.

`src/p2/host/filesystem.rs` and `src/p1.rs` change. Upstream Preview 1
`fd_readdir` lists the directory, stats each entry for its type while building
the stream, then stats it again for its inode, and fails the whole call with
`ENOENT` when an entry is unlinked before either stat. POSIX `readdir` may or may
not return such an entry, but never fails over it. Upstream also lists the
directory again for every call and skips `cookie` entries of that new listing, so
an entry created or removed between pages shifts the rest: one that was never
removed is skipped or returned twice. `bun install` lists the project directory
while lockfile temp files are created and renamed there, and reported a bare
`error: ENOENT`.

The patch makes three changes:

- The stream takes each entry's type from the listing's `d_type` where the
  platform reports one, instead of a stat. If cap-std has to fall back to a stat
  and it reports not found, the entry is left out.
- Cookie 0 starts a traversal, as wasi-libc's `opendir` and `rewinddir` do. The
  listing taken then, with `.` and `..` first and the inode of each entry, is kept
  on the directory descriptor until the next cookie 0 or until the descriptor
  closes. Later cookies index that listing, so a page never loses or repeats an
  entry that stayed in the directory. An entry removed after the listing may still
  be returned, which POSIX allows.
- An entry whose inode stat reports not found is left out of the listing, and
  later entries are numbered by their position in it.

Other errors still fail the call. Wasmtime 51 and upstream `main` have the same
code, so updating Wasmtime does not remove the patch.

`crates/bunwasm-host/src/slots/tests.rs` reads a directory in small pages while
it unlinks an entry already returned and one not yet returned, and unlinks an
entry between the listing and its stat. A process-wide test `tracing` subscriber
does the second unlink when the patch traces that stat, so it happens every run.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| [`third_party/wasmtime-wasi/`, `read_directory` and `fd_readdir`](#wasmtime-wasi-readdir-of-a-changing-directory) | Upstream bug | Entries unlinked during the listing are left out instead of failing the call with `ENOENT`, and cookies index one listing per traversal. |
