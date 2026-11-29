# Installing npm packages

`bun install` (`bun i`, or `bun ci` for a frozen lockfile), `bun add` (`bun a`), `bun remove` (`bun rm`, `bun r`,
`bun uninstall`), `bun update`, `bun x`, `bun pm`, `bun why`, `bun outdated`, `bun link`, `bun unlink`, `bun patch`,
`bun dedupe` and `bun prune` run across all three engines via the lazy `bun-pm.wasm` binary, which
compiles upstream Bun's package manager (`vendor/bun/src/install`) to `wasm32-wasip1`. Core JS guests (`bun.wasm`,
`bun-jsc.wasm`, `bun-browser.wasm`) do not carry installer code; the host loads `bun-pm.wasm` on demand when a
package-manager command runs. The native launcher supplies network access; the playground and sandbox use their page
fetch bridge. Plain wasmtime without a network host cannot download packages.

```sh
bun install
bun add react react-dom
bun add -D --exact typescript@5.9.3
bun remove typescript
bun update react
bun update react --latest
bun x prettier@3.6.2 --version
bun pm ls
```

Set `BUN_CONFIG_REGISTRY`, `NPM_CONFIG_REGISTRY` or `npm_config_registry`, `--registry`, `.npmrc`, or
`bunfig.toml` to use a different registry:

```toml
[install]
registry = "https://registry.npmjs.org"
```

The installer fetches npm packuments, resolves versions and workspaces with upstream `bun_install` and `bun_semver`,
verifies SHA-512 integrity (SHA-1 for older registry records), and extracts tarballs with Rust `flate2` and `tar`
through upstream `bun_libarchive`'s path normalization and deferred-symlink checks. Both hoisted and isolated linkers
are supported. Platform selection uses the guest's advertised `linux` OS and `wasm32` architecture and substitutes
official WASM companion packages (such as `esbuild-wasm`, `@rollup/wasm-node`, and `@next/swc-wasm-nodejs`) when
applicable. Matching upstream Bun, required dependencies whose `os`/`cpu` metadata excludes `linux`/`wasm32` produce
an `unsupported platform` warning and are skipped without failing the install.

New lockfiles use Bun's text `bun.lock` format. Existing locked resolutions and integrity hashes are reused, including
when a dist-tag changes. `--frozen-lockfile` and `bun ci` reject missing or out-of-date lockfiles (including native
lockfiles that require WASM platform reconciliation) before installation or writes. `--production` omits dev
dependencies and preserves the full lockfile.

Tarballs and packuments are cached in `$BUN_INSTALL_CACHE_DIR`, or
`$HOME/.bun/install/cache` (`node_modules/.bun-cache` when `HOME` is absent).
`BUN_WASM_INSTALL_CACHE=off` redirects the installer's cache to an ephemeral temporary directory that is cleaned up on
exit (including error exits), so no cache files persist in the workspace filesystem while extraction still works
normally. The sandbox and the playground set it, because in the browser that cache lives in the IndexedDB
workspace, where writing and reading archives back costs more than fetching them again through the browser's caches.
`bun x` still keeps its isolated installations under the cache directory's `bunx` folder, as native Bun keeps its own;
they are installed tools, not downloads.
The browser persists successful unauthenticated tarballs up to its 4 MiB cache-only capture budget in Cache Storage
under `bun-wasm-install-v2`, after the response has been consumed. Larger downloads still stream to the guest and
remain eligible for its integrity-checked cache. Metadata uses the guest cache, where configured credentials are
checked before persistence. These caches can be removed to reclaim space.
`BUN_CONFIG_HTTP_IDLE_TIMEOUT` sets the download idle timeout in seconds, with a default of 300.

Root lifecycle scripts and scripts on packages listed in `trustedDependencies` run through `/bin/sh` (the native
launcher lazily registers sibling `bash-web-shell.wasm` and `bash-web-env.wasm` when present beside `--wasm`, unless
explicitly overridden with `--shell` / `--env-utility`). Untrusted dependency install scripts are blocked by default
and report `Blocked N postinstalls`. Pass `--ignore-scripts` to skip all lifecycle scripts (including root scripts),
for example in minimal hosts that do not register `/bin/sh`. `bun patch <pkg>` prepares an unlinked package copy
and `bun install` applies existing `patchedDependencies`, while `bun patch --commit` and `bun patch-commit` (like
`git+` dependencies) require a guest `git` executable on `PATH`, which is not bundled in the default launcher or
browser guest. Workspace members, catalogs, root overrides, and npm aliases follow upstream Bun's installer semantics.

## Remote tarball dependencies

A dependency or root string override can name an HTTP or HTTPS tarball directly:

```json
{
  "dependencies": { "tool": "https://packages.example/releases/opaque.tgz" },
  "overrides": { "transitive-tool": "https://packages.example/releases/another.tgz" }
}
```

The archive's package.json supplies the version and dependency graph, and the
dependency key determines its installed name in `node_modules` (matching native
Bun). Filenames do not determine package identity or version. The same safe
extraction and platform checks apply as for registry packages.
URL queries, fragments and embedded credentials are unsupported.

The first resolution, including `--lockfile-only`, downloads the archive and
records its observed SHA-512 digest in the ordinary bun.lock integrity slot.
There is no expected digest before that first resolution. Compare the generated
integrity with the publisher's expected value before committing the lockfile.
Matching upstream Bun, later installs reuse already-extracted packages from the
cache on warm cache hits and verify the locked digest whenever an archive is
downloaded (including cold-cache installs, `BUN_WASM_INSTALL_CACHE=off`, and
`--frozen-lockfile` without a warm cache). Non-frozen `bun install --force` and
`bun update` re-download direct remote tarball URL dependencies and re-pin their
digest in `bun.lock` with a warning when the bytes change, while cached registry
packages and transitive overrides reuse their extracted cache until the cache is
cleared. Changing a URL records a new source and reinstalls it even when its name and version stay the same. Frozen
installs reject lock changes before installation or writes.

Matching upstream Bun, resolution and download failures on required URL
dependencies and overrides fail the install without publishing `bun.lock`, while
failures on optional dependency edges (including optional edges overridden to a
URL) warn, skip the optional package, and continue. A URL override does not
change an outer package's loader, platform fallback order, or an engine's
WebAssembly capabilities.

## Workspaces and commands

Native hosts create workspace and package-bin links. The page filesystem does
not yet support symbolic links, so workspace and local-link installs fail in the browser until it does.
For package bins, ENOTSUP or EPERM from link creation produces a warning naming
the package and bin. Installation continues and writes its lockfile. Other
errors remain fatal. Node's native WASI also rejects some relative links under
non-root preopens; the bounded upstream comparison records that separate limit.

The installer discovers `workspaces` arrays and object-form `packages` patterns,
along with `catalog:` and `catalog:<name>` definitions from `workspaces.catalog`/
`workspaces.catalogs`, top-level `catalog`/`catalogs`, and `pnpm-workspace.yaml`.
Matching upstream Bun, `.yarnrc.yml` catalogs are read only during `yarn.lock`
migration (projects with standalone `.yarnrc.yml` catalogs and no `yarn.lock`
should move those entries into root `package.json` under `workspaces.catalog`/
`workspaces.catalogs` or migrate with `yarn.lock`), and `bun update` persists
changed `pnpm-workspace.yaml` catalogs into root `package.json` under
`workspaces.catalog` and `workspaces.catalogs` without modifying
`pnpm-workspace.yaml` (`package.json` takes precedence over external YAML
catalogs on subsequent installs).
Members are linked into `node_modules`. Local `link:` and directory `file:`
dependencies resolve relative to the declaring manifest. Running `bun add` from
a member updates its manifest and the root lockfile.

Declared `bin` entries and `directories.bin` files get links under
`node_modules/.bin`. When an entry is absent, `bun run <bin>` resolves installed
package manifests, including scoped packages. `bun run dev` resolves a package script and executes its
JavaScript or TypeScript binary in the selected engine. Quoted arguments,
environment assignments and extra command arguments are supported. Shell
pipelines, redirections and native commands remain unsupported.

`bun update` refreshes selected dependencies within their declared ranges.
`--latest` selects the latest tag. `bun x` and the `bunx` executable alias prefer an installed
binary for an unversioned request, reading the installed package manifest when
its bin link is absent, then use an isolated cache installation.
They leave the project's manifest and lockfile unchanged. Concurrent installs
publish complete cache directories through an atomic rename.

Without `bun.lock`, the installer imports npm, pnpm, Yarn classic or Berry locks
before resolving dependencies. `bun pm migrate` writes a converted lock without
extracting packages. Both paths use the same canonical writer and retain workspace
pins. See [migration behavior and native validation](lockfile-migration.md), including
unsupported source protocols and the installed native Bun's Berry limitation.

## Real Bun installer spike

The pinned source is `4ceda2c2868d3a7703c7737ddd9de7244ec384df`. No vendor
patches were added for this task.

The existing `scripts/port-check.sh bun_install` cannot check this crate from
our outer workspace, which excludes Bun's installer. The script also hardcodes
its target directory and `-j12`, so the isolated probe used its equivalent
`cargo check --target wasm32-wasip1 --keep-going --message-format short -j6`
under a 4 GiB systemd scope. A disposable standalone manifest depended on
`vendor/bun/src/install` and patched libc to this repository's `third_party/libc`.
Checking the vendor workspace directly first failed on six missing mmap/MAP
names because it did not inherit that patch.

The corrected probe found **22 compiler errors**, four in `bun_dns` and eighteen
in `bun_spawn`. DNS needs `sockaddr_un`, `AI_V4MAPPED`, `AI_ADDRCONFIG` and
`AI_ALL`. Process code lacks WASI Poller/SpawnOptions/SpawnProcessResult and
stdio variants, plus ctrl_c and OS-specific match implementations. Those
failures prevent reaching `bun_http` and `bun_install` typechecking.
`bun_install_types`, `bun_semver`, `bun_parsers`, `bun_resolver`, the libarchive
Rust wrapper and `bun_event_loop` typechecked.

There are additional execution blockers after compilation:

- `src/http/HTTPThread.rs:1202` unconditionally starts a native thread and exits
  when spawning fails. The existing inline ThreadPool patch does not cover it.
- `src/install/PackageManager.rs:2329` initializes the uSockets loop;
  `:2508` starts that HTTP thread.
- `src/install/NetworkTask.rs:40` embeds AsyncHTTP, callbacks, streaming state
  and intrusive queues. A fetch adapter must replace that execution boundary.
- `src/install/TarballStream.rs:617` calls libarchive;
  `src/install/extract_tarball.rs:308` uses libdeflate. Typechecking the Rust
  wrapper does not supply the C libraries.
- Lifecycle and git paths pull in process facilities even when scripts are
  disabled.

The probe did not establish a working port within a few days. The runtime path
keeps the current task bounded while reusing Bun's semver and data parsers.
Bun's metadata parser (`src/install/npm.rs:2314`) and lock writer
(`src/install/lockfile/bun.lock.rs`) depend on installer-internal package tables,
so they cannot be linked as independent parser/serializer libraries.

## Verification

Package-manager unit tests in `crates/bunwasm-pm` cover platform substitutions,
Wasm binding promotion, archive extraction containment, and CLI argument
normalization. Run them with `cargo test --locked --offline -p bunwasm-pm`.
End-to-end guest conformance runs against both the native Wasmtime launcher
(QuickJS) and the Node-hosted browser engine:

```bash
INSTALL_ENGINES=quickjs,browser bun test scripts/install-conformance.test.ts
bun tests/install/security.ts
bun tests/install/migration-review.ts
```

`tests/install/run.mjs` starts a local CORS registry with deterministic tarballs.
It tests aliases, add/remove, all dev flags, exact versions, hoisting conflicts,
peers, optional dependencies, skipped lifecycle scripts, registry configuration,
lock reuse/offline reinstall, byte-exact lock output, integrity and archive
containment. A stalled registry checks the configurable HTTP idle timeout.
Tests never contact npm. `web/tests/browser-install.mjs` drives
`bun add is-odd` and a TS import in the playground across Chromium/WebKit and all
three engines. The headless Node host uses a separate fetch worker during synchronous
Rust CLI startup, then keeps its existing asynchronous network adapter for JS.
See [the fixture README](install-fixtures.md).

The install subset is
`cli/install` (113 files), run unchanged with `scripts/bun-suite.sh --network
loopback --jobs 2`. The checked-in full baseline is deliberately unchanged.

The worker verification results are:

| Check | Result |
| --- | --- |
| Local registry, QuickJS | 19 passed, 0 failed |
| Local registry, JSC | 19 passed, 0 failed |
| Local registry, Node host engine | 19 passed, 0 failed |
| Existing fixtures, each engine | 85 passed, 0 failed |
| Playground install workflow | 6 passed, 0 failed, Chromium/WebKit across three engines |
| Native Bun reference | 18 passed, 0 failed, 1 host bridge check skipped |
| Real npm, native launcher | React and React DOM 19.3.1 installed and imported |

| Upstream install subset | Before | After |
| --- | --- | --- |
| Files | 113 | 113 |
| Fully passing files | 0 | 0 |
| Timeouts | 0 | 0 |
| Observed passes | 200 | 233 |
| Observed failures | 4235 | 4203 |
| Skips | 83 | 83 |
| Todos | 22 | 22 |
| Errors | 42 | 42 |

The upstream subset remains broader than this installer. Workspace layouts,
package binaries, patches, migrations and additional commands still fail. The
before/after results are bounded observations, not a complete assertion census.
Installer requests use gzip; browsers select their own transport encoding.
The checked-in upstream baseline remains unchanged.

## WebAssembly distributions

On wasm32-wasip1, the installer selects official WebAssembly distributions at
exactly the version selected for the requested dependency:

| Requested package | Official distribution |
| --- | --- |
| `rollup` 4.x | `@rollup/wasm-node` |
| `esbuild` | `esbuild-wasm` |

This policy applies to root and transitive dependencies. Projects keep their
existing dependency names and imports. Each distribution installs at the
requested package path, such as `node_modules/esbuild`.
The distribution's original package name, files, tarball integrity, and version remain intact.
The lockfile records the actual distribution identity under that path. Frozen
reinstalls use that identity. Rollup versions before 4 keep their original
JavaScript distribution. A missing same-version wasm distribution fails install.

QuickJS and JSC wasm execute published guest wasm through the Rust `wasmi`
interpreter. The browser engine uses its native WebAssembly implementation.
The interpreter adapter supports numeric functions, JavaScript function imports,
exported 32-bit memories, and exported globals. It supports reentrant function imports,
i64 values, and memory growth with detached old buffers. Imported memories,
tables, standalone memory/global construction, shared memory, and JavaScript
imports called by a module's start function are not yet supported. The adapter
implements the listed subset of the WebAssembly JavaScript API. Aliased memory
exports share one object and buffer. Successful growth detaches the old buffer,
including zero-page growth from JavaScript or wasm; failed growth preserves it.
Numeric arguments, imported results, and global assignments use the JavaScript
API conversions. Invalid page counts throw TypeError, capacity failures throw
RangeError, and execution traps throw WebAssembly.RuntimeError. Exceptions from
JavaScript imports and coercion keep their original identity.

Compiled modules and instances are retained until the program exits, even after
their JavaScript wrappers become unreachable. Reuse modules and instances in
long-lived programs. Unbounded repeated compilation or instantiation is outside
this adapter's supported subset until interpreter handles can be reclaimed.
No upstream Rollup implementation is copied, patched, or replaced.

`bun tests/rollup/run.mjs` replays the real Rollup 4.64.7 distribution from the
app-matrix mirror. It checks the parser on Unicode and invalid syntax, the three
hash exports, a complete bundle generation, and a frozen reinstall on each engine. Set `BUN_WASM_LAUNCHER` to
your launcher and `ENGINES` to a comma-separated subset. This check never
records or contacts the public registry.

The unchanged `esbuild-wasm` Node API starts its JavaScript CLI through
`child_process.spawn("node", ...)`. Node commands use a fresh bun-wasm guest,
with the same engine, filesystem, and environment. Go's published `wasm_exec.js`
then runs `esbuild.wasm` through the guest WebAssembly API. The native launcher
and browser subprocess host supply pipes. Callback stdin reads yield to the
event loop while waiting for service packets. Browser workers share a live
filesystem service, so parent edits and child output files are visible independently
of stdin, stdout, or process exit. The service owns segmented storage growth, with
a default 1 GiB total storage cap and a 16 MiB limit per file; there are no
file-change snapshot messages. Plain wasmtime without a subprocess host cannot
use this API.

`MATRIX_CACHE=/path/to/mirror bun tests/esbuild/run.mjs` replays esbuild 0.25.12.
It checks TypeScript and Unicode transforms, invalid syntax, file bundles,
context rebuilds after a file change, plugin callbacks, the CLI, and frozen
reinstalls across all three engines. `bun tests/esbuild/browser.mjs` runs the
same API and CLI checks in the playground under Chromium and WebKit. Build
`web/` first. Both tests use the app-matrix mirror without contacting npm.


The esbuild port's local verification on 2026-10-16 passed:

| Check | Result |
| --- | --- |
| Complete runtime fixtures | 117 passed, 0 failed per engine |
| Deterministic installer fixtures | 20 passed, 0 failed per engine |
| Published esbuild API and CLI, native hosts | All three engines passed |
| Published esbuild API and CLI, Chromium and WebKit pages | All six engine/browser combinations passed |
| Browser host gate | Passed |
| Sandbox HMR | All six runs passed |

The package check includes live browser filesystem changes and context rebuilds.
The bounded upstream files `integration/esbuild/esbuild.test.ts` and
`cli/install/bun-install-cpu-os.test.ts` remain at 0 passes, 3 failures, 1 error,
and no timeouts before and after. The first file cannot download packages in
its loopback namespace; the second requires the missing `Bun.jest` harness API.
Those results do not exercise the published esbuild package, which has its own
recorded-registry check above. The full upstream baseline is unchanged.

[Framework results](app-matrix/esbuild-results.md) record the subsequent Vite,
Astro, and SvelteKit blockers. The report does not measure TCP and ws changes made after that pinned integration.

The esbuild package checks cover synchronous APIs and watch edits without an
explicit rebuild request on every engine, including Chromium and WebKit pages.
See [the package-check instructions](esbuild-checks.md) for offline
mirror requirements.

## Historical combined installer measurement, 2026-10-17

This frozen comparison predates the split of workspace and command support from lockfile migration. Its migration counts describe the migration implementation.

The fixed [25-file selection](bun-test-suite/installer-files.txt) covers every
workspace, manifest-header, lock-migration, update and bunx failure causes.
Each unchanged upstream file has a 15-second deadline and 2-second initial test
timeout, one worker, with loopback-only networking. The paired artifacts are main
`2759d45b` before and installer commit `9651da83` after, including the selected
workspace update fix. Both sides use the same suite, launcher, host sources,
dependencies and deadlines. Only the wasm hash differs within each engine pair.

The tables describe the frozen pair, including its artifact sizes.

| Engine | Observed passes before / after | Fully passing files before / after | Timeouts before / after |
|---|---|---|---|
| quickjs | 18 / 109 | 0 / 3 | 0 / 0 |
| jsc | 18 / 109 | 0 / 3 | 0 / 0 |
| browser | 18 / 34 | 0 / 1 | 1 / 2 |

| Cause | Files | QuickJS passes before / after | JSC passes before / after | Browser passes before / after |
|---|---|---|---|---|
| Workspaces | 9 | 3 / 73 | 3 / 73 | 3 / 3 |
| Manifest Accept | 5 | 14 / 26 | 14 / 26 | 14 / 26 |
| Lock migration | 4 | 1 / 9 | 1 / 9 | 1 / 4 |
| Update | 4 | 0 / 0 | 0 / 0 | 0 / 0 |
| Bunx | 3 | 0 / 1 | 0 / 1 | 0 / 1 |

| Artifact | Before bytes | After bytes | Change |
|---|---|---|---|
| bun.wasm | 14968707 | 15070118 | +101411 |
| bun-jsc.wasm | 51468834 | 51639677 | +170843 |
| bun-browser.wasm | 14256281 | 14359153 | +102872 |

These are observed counts. They include only tests that registered before a
collection error or deadline. The browser counts have one additional timeout
after the change. Its workspace files are blocked by native Node WASI link
capabilities, so the browser and native pass gains are not interchangeable.
Security scanners, interactive update tables, global links, additional lockfile
protocols and exact upstream diagnostics remain outside this adapter.

At the measured revision, the focused synthetic checks passed on each engine:
20 existing installer cases, both update regressions, and seven installer/command
scenarios. Standard runtime fixtures passed 207/207 per engine. The full web
script passed, including 859 unit tests and Chromium/WebKit checks; HMR passed all
six engine/browser combinations. The separate `browser-installer-links.ts` scenario checks the
browser-page filesystem prerequisite instead of treating headless results as
proof of page support.

The original Chromium page probe reproduced a plain package install succeeding,
then a valid bin entry causing `error: Not supported (os error 58)`. The page
regression now installs a scoped package with two bin entries from fixture
tarballs. It requires warnings for both skipped links, a written lockfile,
execution through `bun run`, a package script and `bunx --no-install`, and a
fatal result for a broken `.bin` directory. Chromium and WebKit run the same
scenario on all three engines. No filesystem-link implementation is changed.


## Registry credentials and archive verification

Registry and tarball URLs are normalized before requests, cache lookup, diagnostics
and lock publication. URL userinfo is discarded and does not create an
Authorization header. Query-bearing transports and embedded npm authentication
options reject before a request.

Configure authentication separately in `bunfig.toml`:

```toml
[install.registry]
url = "https://registry.example.invalid/"
token = "YOUR_TOKEN"
```

A `username` and `password` pair configures Basic authorization instead. Headers
apply to the configured registry's full origin, including same-origin archives
outside its metadata path. Scheme, host or port changes drop authentication.
Package redirects containing userinfo, queries or embedded npm authentication
reject before the next request. Browser redirects whose destination is opaque
reject because the destination cannot be checked.
Authentication values never become part of `bun.lock`, diagnostics or host traces.
Metadata responses containing credential-bearing
URLs or configured authentication values are not cached. Unsafe metadata cache
entries are discarded before reuse. The lock writer checks decoded metadata
strings and rejects echoed credentials before publication.

Archive verification supports SHA-512, SHA-384, SHA-256 and legacy SHA-1. Migration
and verification use the same accepted algorithms. The strongest supported digest
wins. Serialized SRI padding matches native Bun; verification compares decoded
bytes so the native lock survives a frozen installation. Supplied malformed or
unsupported integrity rejects instead of becoming an absent checksum.
