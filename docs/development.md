# Development

How to build bun-wasm from source, run its tests, and change it. To use bun-wasm without building it, read [Getting started](getting-started.md).

## What you need

The native build runs on Linux x86_64. The CI job "Rust workspace tests (QuickJS host)" is the reference setup, and `.github/workflows/ci.yml` has its exact steps. The playground build and preview also run on macOS.

| Tool | Version | Used for |
| --- | --- | --- |
| Rust | nightly `nightly-2026-09-15`, pinned in `rust-toolchain.toml`, with the `wasm32-wasip1` target | Every crate |
| WASI SDK | 34.0 | C and C++ parts: QuickJS, SQLite, BoringSSL, JavaScriptCore |
| Bun | 1.4.4 | Build scripts, tests, the web apps |
| Node.js | 26 or later | Runtime TypeScript transpile step, host scripts and lexical spread eval |
| cmake, ninja, nasm, clang, libclang-dev, pkg-config, ruby, gperf, bison | Current distro packages | Native dependency builds |
| Binaryen | 133 | `wasm-opt`. The JSC guest requires it. The other builds use it when present. |

`env.sh` sets the toolchain environment, and every build script sources it. Its defaults point at the maintainer's workstation layout under `/work/cache`. Override `RUSTUP_HOME`, `CARGO_HOME`, `WASM_TOOLS`, `WASI_SDK_PATH`, `BUN_WASM_SYSROOT` and `CARGO_TARGET_DIR` before sourcing it to use your own paths. The default `BUN_WASM_SYSROOT` is named after the libc builder and patch pinned in `scripts/waffle-release-inputs.json`, so the first guest build after a Waffle update builds a matching sysroot. Large builds need several GB of RAM, so lower `-j` on a small machine.

## Build the guests and the launcher

Dev builds and tests keep function names and file/line backtraces with
`line-tables-only` debug info. For local-variable inspection, set
`CARGO_PROFILE_DEV_DEBUG=2 CARGO_PROFILE_TEST_DEBUG=2` before the command.
Release profiles are unchanged.

Run a build through `bash scripts/with-build-cache.sh <command...>` to use
sccache when it is installed. The wrapper also works inside the heavy runner:

```sh
bun /work/heavy-runner/current/run.js --class build bun-host -- bash scripts/with-build-cache.sh cargo build -j 2 -p bunwasm-host
```

Set `CARGO_TARGET_DIR` to a checkout-owned path before running the wrapper.
Rust dependencies and CMake C/C++ objects share the disk object cache
(`/work/cache/sccache` on the maintainer's mounted data drive, or sccache's native
default elsewhere). Each invocation owns
and stops a private sccache server; local crates keep Cargo's incremental builds.
Rust `staticlib` packaging runs directly through rustc because the pinned cache
does not hash all transitive native inputs. Other Rust crate types still use the
cache. See [the cache contract and regression](bun-patches/rust-compiler-cache.md).
Set `SCCACHE_DIR` to choose another cache or `BUILD_CACHE=0` to bypass it.

Run each command from the repository root.

```sh
source env.sh
scripts/sync-bun.sh                          # clone oven-sh/bun at the pinned commit and apply patches/bun
scripts/build.sh                             # dist/bun.wasm, the QuickJS guest
scripts/build-bun-browser.sh                 # dist/bun-browser.wasm, the host-engine guest
scripts/build-jsc.sh && scripts/build-bun-jsc.sh   # dist/bun-jsc.wasm, JavaScriptCore (about 10 minutes at -j6 on the maintainer's machine)
scripts/build-bun-tools.sh                   # dist/bun-tools.wasm, lint and fmt
scripts/build-bun-pm.sh                      # dist/bun-pm.wasm, package manager (install, add, remove, update, pm)
cargo build -j 4 --release -p bunwasm-host   # the native launcher, $CARGO_TARGET_DIR/release/bun-wasm
```

The shipped browser, QuickJS, JSC and tools guests, their cores and their engine sides have no Wasm `name` section: users would download several MB of debug names for nothing. (The experimental SpiderMonkey and Hermes builds still keep names.) Each producer also writes a named copy for profilers and symbolizers that is never shipped: `dist/bun-browser.named.wasm`, `dist/bun-tools.named.wasm`, the untagged `bun-core.named.wasm` in the core build directory (`$CARGO_TARGET_DIR/split-common` by default), and `engine.named.wasm` in the QuickJS and JSC engine build directories. Wasmtime backtraces from the launcher show only function indices; map them to names with the named copy of the same build (for example `wasm-tools print` on it). The browser and tools named copies run as they are: to profile one in a local playground or sandbox build, point its variable (for example `BUN_BROWSER_WASM`) at it and set `BUN_WASM_KEEP_NAMES=1`. Without that variable the site builds, CI export and publication reject a guest that carries names (`scripts/wasm-name-sections.ts`).

You do not need all of them. `dist/bun.wasm` plus the launcher runs programs from a terminal; build `dist/bun-pm.wasm` next to it for `bun install` and package-manager subcommands. The playground needs the guests you want in its engine picker. Every build writes a `.build.json` receipt next to the artifact ([Guest build receipts](guest-build-receipts.md)).

Run a program with the launcher. Use it, not plain `wasmtime run`, because it supplies the `runtime_proc` imports:

```sh
printf 'console.log("hello from bun-wasm");\n' > index.ts
"$CARGO_TARGET_DIR/release/bun-wasm" --wasm "$PWD/dist/bun.wasm" \
	--dir "$PWD::/" --env PWD=/ -- run /index.ts
```

`bun-wasm --launcher-help` lists the launcher options.

## Run the tests

| Command | What it checks |
| --- | --- |
| `scripts/test.sh [--engine quickjs\|jsc\|browser] [name...]` | The end-to-end fixtures in `tests/fixtures/`. Each runs a program and diffs its output against what native Bun 1.4.2 printed. |
| `scripts/test-web.sh` | The playground: type check, unit tests, network fixtures, then Chromium and WebKit ([Browser gate coverage](browser-gates.md)). |
| `bun run quality` | Lint, types, unused code, duplicates and Rust checks ([Code quality](code-quality.md)). |
| `bun run check && bun test ./tests/package/*.test.ts` | The `bun-wasm` package. |
| `bun scripts/refresh-compatibility-docs.ts --check` | The generated tables in the compatibility records. |
| `bun sandbox/tests/page-load-profile.ts --out <dir>` | Not a gate: cold and warm page-load waterfalls of the built playground and sandbox in Chromium and Firefox, from the pages' `bunwasm:stage:*` marks. `--variant name=<web dist>,<sandbox dist>` compares builds interleaved. `--template <id>` picks the sandbox template. Each run also counts the IndexedDB reads and SHA-256 digests of every page worker per boot stage, naming the most-read stored files by their size, and keeps the raw reads in `<run>.reads.json`. A worker's counter is installed shortly after the worker starts, so the report says how late each one landed and names workers whose reads could not be collected. Keep `--profiles` off `/work`, whose disk makes Firefox storage 50 to 100 times slower. |

`scripts/test.sh --update` regenerates a fixture's `expected.txt` with native Bun. Review the diff before you commit it. To add a fixture, create `tests/fixtures/<name>/` with an `index.ts` and an `expected.txt`. The header of `scripts/test.sh` documents the optional files.

## Update the Waffle release closure

Update the exact `@waffle-os/runtime` and `@waffle-os/relay` npm pins in the
manifests that install them. Set the root `waffleHostInterface` to their shared
interface. Keep the `waffle` npm alias on the same runtime version for Bash and
program packages that declare that peer. Root and Web use Bun's isolated linker
so both names resolve to one physical runtime.
Run `.github/scripts/update-waffle-records.sh` to refresh archive hashes, sizes,
tagged source revisions, native source files, and program provenance.
The updater checks npm integrity against the two release tags and rejects mixed
interfaces or changes to packaged native files. It records the packaged runtime
manifest and the tagged source manifest separately and checks the original
program commit and base source identity.
Validation or staging failures keep `scripts/waffle-release-inputs.json` unchanged.
The completed record replaces the old file through an atomic sibling rename.

Regenerate the lockfiles with Bun, then verify frozen installs in all three scopes.
Run the normal quality, package, and Web gates. Use the shared-group CI checks for
both existing engine producers and their Chromium consumers. Keep these gates
blocking while a matching program family or reviewed Bash source is unpublished.

## Change Bun's source

`vendor/bun` is git-ignored and `scripts/sync-bun.sh` re-creates it. Make changes there as commits on the `wasm` branch, never as loose edits, because the sync script refuses a checkout with local changes.

1. Commit the change on the `wasm` branch inside `vendor/bun`. Keep it small: add `target_os = "wasi"` arms and host hooks.
2. Run `scripts/export-patches.sh` to rewrite `patches/bun/*.patch`.
3. Add or update your own classified record under [`docs/bun-patches/`](bun-patches/) in the same change. Record the upstream path and revision, what changed, and why.

[ADR 005](adr/005-patch-bun-minimally-and-keep-a-ledger.md) explains the policy.

## Write runtime code

- Write new code in TypeScript. Do not hand-write JavaScript or commit compiled JavaScript unless a build step forces it.
- Use Rust for native work: filesystem, sockets, crypto, compression, parsing.
- Prefer Bun's own `src/js` modules through the builtin loader over writing new ones ([Bun JavaScript builtins](bun-builtins.md)).
- Write new runtime factories in `crates/bunwasm-runtime/src/js/*.ts` ([Runtime TypeScript](runtime-typescript.md)).

## Where to read next

| To change | Read |
| --- | --- |
| The browser engine or module loading | [The browser engine](engine-browser.md) |
| Network or process functions | [Host ABI](host-abi.md) |
| Relay server qualification | [Relay guest matrix](relay-guest-matrix.md) |
| JavaScriptCore | [JavaScriptCore for wasm32-wasip1](jsc-build.md), [A portable backend for Bun's Rust host functions](bun-jsc-backend.md) |
| The installer | [Installing npm packages](install.md), [Installer fixtures](install-fixtures.md) |
| Publishing a guest | [Guest artifact publishing](guest-publishing.md) |
| Stack behavior | [Stack overflow in wasm](stack-limits.md) |
| How it all fits | [Architecture](concepts/architecture.md) |

The repository takes no GitHub issues. [Agent instructions](../AGENTS.md) hold the conventions agents follow.

## Diagnose a browser PostgreSQL TLS control

For ordinary development, run one control against the existing private Pi
PostgreSQL fixture and loopback relay. This builds the current TLS page and
worker, uses your existing browser guest, and seeds unmodified `pg` 8.16.3 from
an installed dependency directory. It does not consume or rewrite release
handoffs, deliveries, or historical results.

```sh
source env.sh
bun web/tests/tls-development.ts \
  --wasm /work/path/to/bun-browser.wasm \
  --pg-modules /work/path/to/pg-project/node_modules \
  --output /work/tmp/bun-wasm-tls-result
```

The default case is `no-extra-ca`. `--case` also accepts `verified`, `hostname`,
`rejection`, and `plaintext`. Use the fleet runner's `browser` class on the PC.
The Pi owner-busy check and shared lane lock still apply. The fixture image
must already be prepared. The driver creates only its uniquely named container,
volume and scratch, and closes them on completion or interruption.

Read `result.json` for the guest's original error, bounded diagnostic records,
observer delivery and cleanup. Only the exact expected certificate or protocol
rejection passes a negative control. A connection closing without that error
is a failure, not evidence of certificate verification. These development runs
do not establish application TLS acceptance.
