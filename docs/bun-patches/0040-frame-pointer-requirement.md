## 0040 Require frame pointers where bun_core reads through them

File `0040-wasm-require-frame-pointers-where-bun_core-reads-thr.patch`. Class
**Upstream bug**. Upstream `src/bun_core/build.rs` at Bun revision
`a7733435cf40429e3b35c36072769df2052b80f1`.

`bun_core::return_address` and `bun_core::debug::StackIterator` read return
addresses through the frame-pointer register without a check. That holds only
when every function keeps its frame. Bun's own build forces this
(`scripts/build/rust.ts`, `-Cforce-frame-pointers=yes`), but nothing in the
crates requires it, so a plain Cargo build compiles without frame pointers and
the read faults at random. `bun_resolver` reads the return address each time it
closes a cached `package.json`.

bun-wasm sets the flag for native x86_64 and aarch64 targets in
`.cargo/config.toml`. Cargo replaces those target flags with any `RUSTFLAGS` or
`CARGO_ENCODED_RUSTFLAGS`, even an empty one. The patch makes `bun_core`'s build
script compile a one-function probe with the compiler, target and effective
flags that build `bun_core`, and stops the build unless the probe's LLVM IR
carries `"frame-pointer"="all"`. Asking the compiler, rather than parsing the
flags, follows rustc's own rules: the strongest setting wins in either order,
`-L` takes the next argument as a path, and option names may use underscores.
Wasm targets are not checked.

Every crate that reads through the frame pointer depends on `bun_core`, so its
build script is the one boundary they all cross.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| [0040](#0040-require-frame-pointers-where-bun_core-reads-through-them) | Upstream bug | `bun_core`'s build script stops a native x86_64 or aarch64 build whose compiler does not keep every frame pointer. |

[Parent context](bun-patch-series.md).

[Ledger scope and pinned revisions](scope.md).
