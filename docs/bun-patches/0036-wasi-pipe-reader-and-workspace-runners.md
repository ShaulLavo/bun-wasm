## 0036 WASI pipe reader hooks and upstream workspace script runners

File `0036-wasm-add-WASI-pipe-reader-hooks-and-enable-filter_ru.patch`. Class
**WASI port**. Upstream `src/io/PipeReader.rs`, `src/io/pipes.rs`,
`src/resolver/resolver.rs`, `src/runtime/cli/filter_run.rs`, and
`src/runtime/cli/multi_run.rs` at Bun revision
`a7733435cf40429e3b35c36072769df2052b80f1`.

Upstream `bun --filter`, `bun --workspaces`, `bun run --parallel`, and
`bun run --sequential` run child scripts concurrently and stream their stdout
and stderr through `bun_io::BufferedReader` (`PosixBufferedReader`). On
`wasm32-wasip1`, child pipe handles come from `runtime_proc` rather than WASI
filesystem descriptors, and WASI has no `kqueue`/`epoll` or `sigaction`.

The patch adds four link-time WASI hooks in `PosixBufferedReader`
(`__bun_wasi_pipe_read`, `__bun_wasi_pipe_watch`, `__bun_wasi_pipe_unwatch`,
and `__bun_wasi_pipe_close`) implemented in `crates/bunwasm-pm/src/wasi_spawn.rs`
over `runtime_proc` pipe reads, closes, and readiness polling, closing the
reader handle before dispatching `Self::done`. It also enables
the POSIX spawn/pipe arms of `filter_run.rs` and `multi_run.rs` on
`target_os = "wasi"` using a lightweight resolver/env holder in `bunwasm-pm`
(avoiding a `bun_bundler` link dependency), skips `sigaction` on WASI, and
treats unmounted WASI ancestor directories (`ENOENT` when `queue_slice_len > 0`)
as opaque empty directories in `Resolver::dir_info_cached_miss` so non-root
mounts such as `--dir HOST::/project` work identically to `/` mounts.

`crates/bunwasm-pm/src/cli.rs` also carries two narrow adapted helpers from Bun
revision `a7733435cf40429e3b35c36072769df2052b80f1`: `script_or_command`
(adapted from `src/runtime/cli/script_or_command.rs`, keeping the
`BUN_INTERNAL_SCRIPTS_OF_COMMANDS` recursion guard for `check`/`lint`/`fmt`
scripts without pulling in `bun_runtime`) and `run_command::RunCommand`
(adapted from `src/runtime/cli/run_command.rs`, seeding `npm_config_local_prefix`
and `npm_package_*` env vars and explicit `--env-file` loading over
`bun_resolver` and `bun_dotenv` without `bun_bundler`).

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| [0036](#0036-wasi-pipe-reader-hooks-and-upstream-workspace-script-runners) | WASI port | Add `runtime_proc` pipe hooks to `PosixBufferedReader` (closing handle before `Self::done`), enable `filter_run.rs` and `multi_run.rs` on `target_os = "wasi"`, and treat unmounted WASI ancestor directories as empty in `Resolver`. |
| `crates/bunwasm-pm/src/cli.rs` (`script_or_command`, `run_command`) | Adapted port | Adapted from upstream `src/runtime/cli/script_or_command.rs` and `src/runtime/cli/run_command.rs` at `a7733435cf40429e3b35c36072769df2052b80f1` to run without `bun_bundler` or `bun_runtime`. |
| `crates/bunwasm-pm/src/wasi_spawn.rs`, `crates/bunwasm-pm/src/main.rs` | Original adapter | Implement WASI `BufferedReader` pipe polling over `runtime_proc` and workspace/multi-run CLI argument parsing. |

[Parent context](bun-patch-series.md).

[Ledger scope and pinned revisions](scope.md).
