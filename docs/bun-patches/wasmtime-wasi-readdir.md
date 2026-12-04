## Wasmtime WASI readdir of a changing directory

Class **Upstream bug**. `third_party/wasmtime-wasi/` copies the published
`wasmtime-wasi` 39.0.2 package, upstream `bytecodealliance/wasmtime` revision
`f66a5b61465c937aba66d73cd5d82f763cc3074f` (`crates/wasi`). Its Apache license is
retained. Registry cache marker files and the published `Cargo.lock` are omitted.

`src/p2/host/filesystem.rs` and `src/p1.rs` change. Preview 1 `fd_readdir`
reads the directory, stats each entry for its type while building the stream,
then stats it again for its inode. Upstream fails the whole call with `ENOENT`
when an entry is unlinked before either stat. POSIX `readdir` may or may not
return such an entry, but never fails over it. Any guest listing a directory that
another process writes to could fail. `bun install` lists the project directory
while lockfile temp files are created and renamed there, and reported a bare
`error: ENOENT`.

Both stats now leave out an entry that reports not found, and `fd_readdir` numbers
cookies by the entries it returns, so a skipped entry does not shift later pages.
Other errors still fail the call. Wasmtime 51 has the same code.

`crates/bunwasm-host/src/slots/tests.rs` lists a directory while a thread creates
and unlinks files in it.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| [`third_party/wasmtime-wasi/`, `read_directory` and `fd_readdir`](#wasmtime-wasi-readdir-of-a-changing-directory) | Upstream bug | Entries unlinked during the listing are left out instead of failing the call with `ENOENT`. |
