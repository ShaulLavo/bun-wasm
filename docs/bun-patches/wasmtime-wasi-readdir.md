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

Each directory descriptor now keeps the traversal in progress: an open host
directory stream, at most one batch of 64 entries read from it but not yet
returned, and the cookie of the next entry. A call with that cookie continues the
stream, so reading a directory page by page never loses or repeats an entry that
stays in it; the kernel's directory position copes with concurrent unlinks. A page
that cuts an entry short leaves it pending, and the guest may either ask for it
again with the cookie of the last whole entry or skip it with the `d_next` the page
returned for it; both continue the stream. Any other cookie opens a new stream and
skips forward to it, which is upstream's behavior on every call, so `seekdir` back
to an earlier cookie, or a second traversal on the same descriptor, behaves as
upstream does. Cookie 0 rewinds the same way, except that it continues a saved
stream that has not returned an entry yet. The stream is dropped when it reaches
the end or the descriptor closes, so a descriptor holds no listing after a full
read, and a zero-length read opens none. An entry whose inode stat, or cap-std's
fallback stat for its type, reports not found is left out. Other errors still
fail the call.

Wasmtime 51 and upstream `main` take Unix entry types from the directory entries
already, but still fail the call when the inode stat reports not found and still
list the directory again for every page, so updating Wasmtime does not remove
the patch.

`crates/bunwasm-host/src/slots/tests.rs` reads a directory in small pages while
it unlinks an entry already returned and one not yet returned; skips an entry a
page cut short after unlinking one already returned, and retries one from the last
whole entry; unlinks an entry between the listing and its inode stat through a
`tracing` subscriber scoped to that call (the patch traces each stat), run alone in
a child test process because tracing caches callsite interest process-wide; and,
on Linux, checks that the host stream is closed once a listing larger than one
batch has been read.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| [`third_party/wasmtime-wasi/src/p1.rs`, `fd_readdir`](#wasmtime-wasi-readdir-of-a-changing-directory) | Upstream bug | Entries unlinked during the listing are left out instead of failing the call with `ENOENT`, and a cookie that continues the previous page continues one host directory stream. |
