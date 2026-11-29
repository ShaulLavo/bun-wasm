## 0034 Skip directory fd seek before readdir on WASI

File `0034-wasm-skip-directory-fd-seek-before-readdir-on-wasi.patch`. Class
**WASI port**. Upstream `src/sys/dir.rs` and
`src/install/isolated_install/Installer.rs` at Bun revision
`a7733435cf40429e3b35c36072769df2052b80f1`.

`Dir::delete_children` (used by `cache_publish.rs` to clear incomplete cache
directories during reinstall recovery and by `bun pm cache rm`) and the
isolated linker's hardlink-to-copyfile fallback call `set_file_offset(dir, 0)`
under `#[cfg(not(windows))]` to rewind a POSIX directory descriptor before
iterating it. WASI preview1 does not permit `fd_seek` on directory descriptors
(Wasmtime returns `EBADF` and Node's WASI returns `ESPIPE`), and WASI's
`dir_iterator::iterate` always starts reading from readdir cookie `0`.

The patch narrows both rewind guards to `#[cfg(all(not(windows), not(target_os = "wasi")))]`.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| [0034](#0034-skip-directory-fd-seek-before-readdir-on-wasi) | WASI port | Skip `set_file_offset(dir, 0)` before WASI directory iteration in `Dir::delete_children` and `isolated_install/Installer.rs`. |

[Parent context](bun-patch-series.md).

[Ledger scope and pinned revisions](scope.md).
