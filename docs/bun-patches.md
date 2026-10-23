# Changes to Bun and other upstream source

This ledger covers the Bun patch series, local changes to vendored dependencies, and copied or adapted upstream source outside vendor directories at this revision. Bun is pinned to `9510e74152073d850a18758ca41114d8f214ffa6` by `scripts/sync-bun.sh`. WebKit is Bun's fork at `3d3257150c40a1aabdc5f8b48d5b33d0413674cb`, pinned in `jsc/common.sh`.

Copied implementations include translations into another language and fragments retained inside otherwise original files. Generated upstream bundles and copied data tables are also listed. Directory names do not determine provenance.

Original adapters that call upstream APIs, implement the same public contract, or reproduce observed output without retaining an upstream implementation are bun-wasm source. They do not get a fork entry merely for being inspired by Bun or Node. Mixed files below identify the adapted portions separately from original host code.

Each row has one class. A file with independent changes has separate rows.

- **Port** means the change is required by wasm32, WASI, or the browser. Missing support for this new target is not a Bun bug.
- **Host feature** means bun-wasm adds a hook or behavior for its host.
- **Upstream bug** means the original code is incorrect independently of the new host. This includes incorrect 32-bit algorithms even when the distributed native Bun binary cannot reach them.

| Patch or source | Class | Change |
| --- | --- | --- |
| [Quality fixes in adapted source](#quality-fixes-in-adapted-source) | Port | Mechanical formatting and lint fixes in the existing Bun/Node ports, without changing their upstream revision. |
| [Native-host XML and optional hooks](#native-host-xml-and-optional-hooks) | Host feature | Scalar XML indexing and explicit unsupported trace/macro hooks let the full workspace link on the native host. |
| [Quality checks and original adapters](#quality-checks-and-original-adapters) | Host feature | Original quality commands and tighter host/test typings, with small control-flow extractions. |
| [Bun public transpiler adapter](#public-transpiler-adapter) | Port | Adapt the real Rust parse/print and scan paths to the engine-independent native boundary. |
| [Generated `bun:wrap` helpers](#bun-wrap-helpers) | Host feature | Load Bun's unmodified runtime helpers through the builtin registry. |
| [Partial strict comparison](#partial-strict-comparison) | Port | Translate Bun's native partial-comparison rules to TypeScript for all engines. |
| [Builtin resolution spelling adapter](#builtin-resolution-spelling-adapter) | Host feature | Original `require.resolve` and `Module._resolveFilename` adapter preserves bare and node-prefixed builtin requests without changing loader identities. |
| [Standard output cursor adapter](#standard-output-cursor-adapter) | Host feature | Original stdout and stderr cursor methods forward ANSI bytes, callbacks, and write return values through the existing writer. |
| [Filesystem stream constructors](#filesystem-stream-constructors) | Host feature | Original callable ReadStream and WriteStream adapters use the shipped Node stream lifecycle over WASI file descriptors. |
| [Request async-body adapter](#request-async-body-adapter) | Host feature | Original Request adapter converts Node and other async-iterable request bodies into ordered byte streams. |
| [HTTP response header preparation](#http-response-header-preparation) | Host feature | Original ServerResponse adapter prepares implicit headers through overridable writeHead before sending existing wire bytes. |
| [Stack constructor-column query](#stack-constructor-column-query) | Host feature | Original numeric source query avoids whole-line transfers for stack column adjustment while retaining full inspect excerpts. |
| [VM context-global adapter](#vm-context-global-adapter) | Host feature | Original context-global view keeps default globalThis and top-level this property writes on the supplied context. |
| [CommonJS source compilation adapter](#commonjs-source-compilation-adapter) | Host feature | Original `Module._compile` adapter evaluates caller-provided JavaScript with the existing CommonJS wrapper and host dynamic-import resolver. |
| [Small public runtime adapters](#small-public-runtime-adapters) | Host feature | Original matcher, native and browser promise reaction, version, web-brand and resolver-diagnostic adapters. |
| [Test fake-clock adapter](#test-fake-clock) | Host feature | Original TypeScript scheduler and Date adapter shared by all engines. |
| [`jsc/webkit-wasi.patch`, C-loop host interruption](#engine-interruption) | Host feature | Poll the process host at saved interpreter trap points; preserve native uncatchable termination. |
| [Engine signal adapters](#engine-interruption) | Host feature | Original QuickJS/JSC callbacks poll fatal cancellation without entering JS; handled signals stay pending for ordinary event-loop delivery. |
| [HTMLRewriter adapters and lol-html linkage](#htmlrewriter) | Host feature | Original parser sessions, async handler dispatch and streaming wrappers on all engines. |
| [X509Certificate adapters](#x509certificate) | Host feature | Original BoringSSL data bindings and Node certificate wrapper over existing KeyObjects. |
| [X.509 hostname option matcher](#x509-hostname-option-matcher) | Port | Adapt Bun's OpenSSL-compatible Rust matcher because BoringSSL removed four option behaviors. |
| [X.509 alternative name formatting and Node license](#x509-alternative-name-formatting) | Port | Translate Bun and Node certificate-name quoting to Rust without JSC and retain the Node MIT notices. |
| [Certificate regression fixtures](#certificate-regression-fixtures) | Port | Retain unchanged upstream certificate and test-key data for metadata, signature and escaping checks. |
| [`third_party/licenses/lol-html-LICENSE`](#htmlrewriter) | Port | Retain the vendored parser's BSD license for wasm distribution. |
| [Third-party interrupt instrumentation](#third-party-interrupt-instrumentation) | Host feature | Original TypeScript binary rewriter, content-addressed loader and rescued browser fixtures; module-internal countdowns avoid per-entry host calls. |
| [Portable installer and package command adapters](#portable-installer-and-package-commands) | Host feature | Original filesystem, lockfile and command adapters over Bun's matcher, parsers and semver. |
| [Foreign lockfile migration](#foreign-lockfile-migration) | Host feature | Original format and credential-boundary adapters preserve selected records, workspace locations, optional edges and credential-free sources. |
| [Migration archive fixtures](#migration-archive-fixtures) | Host feature | Unchanged abbrev archives verify the real npm workspace fixture and extraction against its recorded checksums. |
| [`crates/bunwasm-jsc/cpp/helpers.cpp`, finalizer dispatch](#jsc-finalizer-dispatch) | Host feature | Original adapter for full collection and deferred cleanup in the wasm event loop. |
| [`scripts/transpile-runtime.ts`, runtime TypeScript](#runtime-typescript) | Host feature | Original build adapter and guest types; preserve runtime factory loading. |
| [Compression and archive adapters](#compression-and-archive-adapters) | Host feature | Original Web stream driver, Bun function wrappers, archive reader and native handle registry. |
| [`src/js/zlib.ts`, Node zlib streams](#compression-and-archive-adapters) | Port | Node's `lib/zlib.js` stream, flush, limit and validation logic over the native handle. |
| [`src/compression.rs`, native codec contexts](#compression-and-archive-adapters) | Port | Bun's native zlib, Brotli and Zstd handle calls and its Web stream coder steps. |
| [`third_party/brotli/`](#compression-and-archive-adapters) | Port | Google Brotli 1.2.0 C source at Bun's pinned revision, built by `build.rs`. |
| [`third_party/zlib-ng/`](#compression-and-archive-adapters) | Port | zlib-ng 2.3.3 portable C source, Bun's pinned zlib, built by `build.rs`. |
| [`third_party/tar/src/entry.rs`, symlink timestamp adapter](#tar-wasi-extraction) | Host feature | Original Rust adapter for no-follow WASI timestamp updates. |
| [`third_party/tar/src/pax_sparse.rs`, GNU PAX sparse adapter](#tar-wasi-extraction) | Host feature | Original GNU PAX sparse 1.0 parser that feeds the upstream sparse block reader. |
| [`third_party/tar/`, WASI extraction](#tar-wasi-extraction) | Port | WASI symlink support and permission handling over the unchanged tar extractor. |
| [Compression constants](#compression-and-archive-adapters) | Port | Public Brotli and Zstd constant names and integer values for the Node adapter. |
| [Standard output error adapters](#standard-output-errors) | Host feature | Original Rust and worker adapters preserve EPIPE and block on temporary output backpressure. |
| [Global Web Worker adapter](#web-worker-adapter) | Host feature | Original TypeScript EventTarget and worker-global adapters over the existing thread transport. |
| [Worker threads adapters](#worker-threads-adapter) | Host feature | Original TypeScript worker, clone, port-routing, browser module loading and stream adapters over separate host guest instances, with dynamically bound control pipes and typed wait outcomes. |
| [Cross-worker descriptor ownership](#cross-worker-descriptor-ownership) | Host feature | Original process and filesystem adapters transfer open descriptions, preserve shared file offsets and revoke process-owned endpoints before publishing exit. |
| [Missing executable errors](#missing-executable-errors) | Host feature | Original Bun/Node and native adapters consume eight-byte typed process/job completions, map seven portable startup errnos, and preserve failed Node streams. |
| [Process-owned pipe adapters](#process-owned-pipe-adapters) | Host feature | SharedPipe-derived ring copying with original per-process publication, admission-validated EOF, reader relay and descriptor-transfer adapters. |
| [Runtime-owned network consumer](#runtime-owned-network-consumer) | Host feature | Original per-process session wiring over Waffle's borrowed runtime network, with physical-stop cleanup and shared preview observation. |
| [Caller-owned Bun package adapters](#caller-owned-bun-package-adapters) | Host feature | Original Waffle registration boundary, verified asset loader, package build and immutable guest publication tooling. |
| [Descriptor kinds and storage modes](#descriptor-kinds-and-storage-modes) | Host feature | Original Rust descriptor-kind adapters and page startup handling adopt the pinned Waffle contract without guessing pipe types or changing workspace names. |
| [Child process JSON IPC](#child-process-json-ipc) | Host feature | Original TypeScript JSON framing and lifecycle adapter over Waffle runtime_proc pipes, including implicit fork channels and process bootstrap. |
| [Guest process ABI](#guest-process-abi) | Host feature | Original direct runtime_proc imports, descriptor-bound Bun spawn and worker control pipes, process-aware idle waits, native/Node linkers, nonblocking filesystem preparation and lazy browser process integration. |
| [Process startup and executable identity](#process-startup-and-executable-identity) | Host feature | Original startup-before-wait observation, admitted executable metadata, lazy-root cancellation and Node child tool routing; no upstream implementation copied. |
| [Node startup diagnostic drain](#node-startup-diagnostic-drain) | Host feature | Use Waffle's public cancellable, bounded asynchronous diagnostic drain for the Node process host's immediate stderr writes. |
| [`crates/bunwasm-host/src/process/executables.rs`](#native-executable-admission) | Host feature | Original native executable markers, exact module selection and live process-owned access requests. |
| [Native process descriptor bridge](#native-process-descriptor-bridge) | Host feature | Original Wasmtime linker, memory-sharing Wasm delegation wrappers and shared-description adapters route process pipes through preview1 fds without copying wasi-libc or Wasmtime implementations. |
| [Filesystem vectored reads](#filesystem-vectored-reads) | Host feature | Original readv/readvSync and FileHandle.readv adapters avoid summed-capacity allocations, use one bounded read for non-regular descriptors, preserve shared cursors and follow Bun's empty-vector contract. |
| [Patched sysroot, native descriptor bridge and JSC receipts](#patched-sysroot-and-native-descriptor-bridge) | Port | Consume Waffle's wasi-libc preopen-scan patch through its installed builder, keep inherited WASI descriptors in the runtime's real fd namespace with shared offsets, and reject stale ICU/JSC inputs through exact receipts. |
| [Deadline descendant ownership](#cross-platform-web-tests) | Host feature | Original PID/birth deadline supervision and Linux child-subreaper adapter preserve detached descendants across launcher death. |
| [CMake toolchain cache preflight](#cmake-toolchain-cache-preflight) | Port | Reject an existing CMake cache whose recorded compiler, toolchain file, target, system, processor or sysroot does not match the requested native or WASI configure/build. |
| [Module preparation benchmark host](#module-preparation-benchmark-host) | Host feature | Original Node benchmark harness runs the actual guest in a worker with the shared process broker and descriptor ABI, preserving responsive synchronous process calls. |
| [JSC prebuild inputs](#jsc-prebuild-inputs) | Host feature | Original build-cache fingerprint and content-preserving config staging avoid rebuilding unchanged WebKit objects for workstation scratch policy. |
| [Vendor source synchronization](#vendor-source-synchronization) | Host feature | Original patch-tree verification updates existing clones and detached worktrees without overwriting local changes. |
| [0001](#0001-platform-selection-and-pointer-layout) | Port | Select WASI implementations and support 32-bit layouts and pointer tags. |
| [0002](#0002-filesystem-threading-and-layout) | Port | Add WASI directory iteration, stat, watcher, and single-thread primitives. |
| [0003](#0003-transpiler-dependencies) | Port | Supply WASI wakers, CPU features, crash, and resolver implementations. |
| [0004](#0004-inline-thread-pool) | Port | Drain scheduled tasks on the calling thread. |
| [0005](#0005-monotonic-timer) | Port | Use WASI's monotonic clock instead of the bare-wasm timer stub. |
| [0006](#0006-open-flags-and-file-descriptor-paths) | Port | Adapt WASI open flags and track paths for opened descriptors. |
| [0007](#0007-string-equality) | Upstream bug | Correct string comparisons that skip bytes with 32-bit `usize`. |
| [0008](#0008-await-context-hooks) | Host feature | Add optional printer hooks to preserve browser async context. |
| [0009](#0009-bake-completion) | Port | Complete bake bundles through the synchronous WASI event loop. |
| [0010](#0010-semantic-import-locations) | Host feature | Collect semantic import locations in Bun's scan and print passes for host module linking. |
| [0011](#0011-lint-layout-assertions) | Port | Make semantic type-argument and lint-message size assertions pointer-width aware. |
| [0012](#0012-wasi-lint-rule-docs) | Port | Generate and embed Bun's compressed lint rule docs in WASI artifacts. |
| [0013](#0013-strict-wasi-lint-boundaries) | Port | Correct native-only cfgs and mark individual native poller/watcher declarations unused on WASI. |
| [0014](#0014-run-time-await-hooks) | Host feature | Record `await` spans in Bun's scan pass and route direct-eval sources through the browser engine's await hooks. |
| [`jsc/webkit-wasi.patch`, platform hunks](#webkit-platform-hunks) | Port | Compile the C-loop interpreter and WTF for WASI. |
| [`jsc/webkit-wasi.patch`, module slots](#webkit-module-import-slots) | Upstream bug | Give import slots a full JSValue stride and initialize the whole slot. |
| [`jsc/webkit-wasi.patch`, non-JIT declarations](#webkit-non-jit-declarations) | Upstream bug | Expose a required enum without DFG and add two missing includes. |
| [`third_party/libc/src/wasi/mod.rs` and `posix_compat.rs`](#libc) | Port | Declare missing WASI POSIX types and functions. |
| [`third_party/rquickjs-sys/quickjs/quickjs.c`, buffer tags](#quickjs-data-conversion) | Host feature | Query ordinary and shared buffer classes without throwing. |
| [`third_party/rquickjs-sys/quickjs/quickjs.c`, call locations](#quickjs) | Host feature | Original adapter matches JSC's call-site columns in UTF-16 units. |
| [`third_party/rquickjs-sys/quickjs/quickjs.c`, inspection helpers](#quickjs) | Host feature | Inspect keys and iterator entries without consuming them. |
| [`third_party/rquickjs-sys/quickjs/quickjs.c`, async context](#quickjs) | Host feature | Capture and restore async context in promise reactions. |
| [`third_party/rquickjs-sys/build.rs`](#quickjs) | Host feature | Rebuild when the locally patched C sources or binding header change. |
| [`third_party/rquickjs-sys/quickjs/quickjs.c`, WASI stack checks](#wasm-stack-guards) | Port | Restore the stack checks on WASI and reserve shadow stack for host frames, so recursion throws before the host wasm stack runs out. |
| [`third_party/rquickjs-sys/quickjs/libregexp.c`, WASI stack reservation](#wasm-stack-guards) | Port | Reserve shadow stack per regexp group nesting level, so the parser's stack check trips before the host wasm stack runs out. |
| [`jsc/webkit-wasi.patch`, `StackBounds.cpp` budget](#wasm-stack-guards) | Port | Bound JSC's native recursion to a host-configurable budget below the host wasm stack. |
| [Console recursion fixture](#wasm-stack-guards) | Port | Adapt Bun's console-constructor stack exhaustion control to a standalone fixture. |
| [`jsc/build-icu.sh`, makefile rewrite](#icu) | Port | Select a usable cross-build makefile without native assembly output. |
| [`jsc/build-icu.sh`, filtered ICU data](#icu) | Port | Reduce the embedded locale data to fit the wasm memory budget. |
| [`scripts/sync-bun.sh`, compiler-free codegen](#nested-bun-dependencies) | Port | Generate Rust tables without configuring Bun's native compiler or linker. |
| [`vendor/bun/vendor/rust-argon2`, inherited patch](#nested-bun-dependencies) | Host feature | Preserve Bun's low-memory Argon2 hash verification behavior. |
| [`crates/bunwasm-glue/src/bun_native.rs`](#copied-and-generated-bun-source) | Port | Replace standalone parser base64 and zlib stubs with working Rust implementations. |
| [`crates/bunwasm-build/src/lib.rs`](#build-command) | Port | Extract Bun's build command from its JSC runtime. |
| [Lint and format command adapters](#lint-and-format-commands) | Port | Compile Bun's native linter, formatter, CLI parsers, and Yarr regex bindings for WASI. |
| [Lint process environment](#lint-process-environment) | Host feature | Original `configuration_process.rs` adapter and test host run ordinary runtime_proc children with bounded time/output; runtime adapters register object modules. |
| [`crates/bunwasm-build/src/dev_server/facade.rs`, `crates/bunwasm-build/src/dev_server/graph.rs`, `crates/bunwasm-build/src/dev_server/finalize.rs`](#bake-graph-adaptations) | Port | Adapt bake's graph owner, context types, and bundle finalization to synchronous WASI. |
| [`crates/bunwasm-build/generated/bake.client.js`, `crates/bunwasm-build/generated/bake.error.js`](#generated-bake-clients) | Port | Embed Bun's generated browser HMR client and error overlay. |
| [`crates/bunwasm-transpiler/src/lib.rs`, source-map collector](#transpiler-source-map-collector) | Port | Retain Bun's small printer callback outside its runtime crate. |
| [`crates/bunwasm-runtime/src/js/inspect.js`, Bun formatter](#bun-console-formatter) | Port | Translate Bun's formatter and property enumeration to JavaScript. |
| [`crates/bunwasm-runtime/src/js/inspect.js`, Node formatter](#node-inspection) | Port | Adapt Bun's Node inspection implementation to ordinary engine intrinsics. |
| [`crates/bunwasm-runtime/src/js/inspect.js`, host hooks](#inspection-host-hooks) | Host feature | Let the host expose promise, proxy, namespace, and iterator state. |
| [`vendor/bun/src/node_path/lib.rs`](#node-path) | Port | Run Bun's unmodified POSIX and Windows path algorithms over UTF-16 slices. |
| [`scripts/generate-node-path.ts`](#node-path) | Port | Extract Bun's relative-path computation with guest-resolved paths supplied by the adapter. |
| [`vendor/bun/src/runtime/node/path.rs`](#node-path) | Port | Adapt the public path argument traversal and validation order to the JavaScript boundary. |
| [`crates/bunwasm-runtime/src/js/path.ts`](#node-path) and `src/node_path.rs` | Host feature | Original adapters for JavaScript validation, guest cwd, and lossless UTF-16 transport. |
| [`crates/bunwasm-runtime/src/js/buffer.js`](#node-buffer-fragments) | Port | Adapt Node Buffer construction and concatenation routines over typed arrays. |
| [`crates/bunwasm-runtime/src/js/events.js`](#node-event-emitter) | Port | Adapt Node listener bookkeeping without native async hooks. |
| [`crates/bunwasm-runtime/src/js/events.js`, listener publication](#node-event-emitter) | Host feature | Original mutation hook publishes signal dispositions before user listener-removal callbacks. |
| [`crates/bunwasm-runtime/src/js/util.js`](#node-utility-fragments) | Port | Adapt argument parsing, comparison helpers, and inspection tables. |
| [`crates/bunwasm-runtime/src/js/assert.js`](#node-assertions) | Port | Adapt assertion helpers and messages to the local inspector and equality implementation. |
| [`crates/bunwasm-runtime/src/js/bun_sqlite.js`](#bun-sqlite) | Port | Move Bun's SQLite wrapper and inherited transaction code onto Rust SQLite natives. |
| [`crates/bunwasm-runtime/src/js/array_buffer_sink.js`](#bun-array-buffer-sink) | Port | Adapt Bun's byte sink lifecycle and option parsing to engine-owned typed arrays. |
| [`crates/bunwasm-runtime/src/engine_quickjs.rs`, string boundary](#quickjs-string-boundary) | Host feature | Decode lone UTF-16 surrogates as replacement characters at the native boundary. Original adapter. |
| [`web/src/engine-host.js`, GC hook](#host-gc-hook) | Host feature | Capture host GC before guest code replaces globals. Original adapter. |
| [`crates/bunwasm-runtime/src/js/cookie.js`](#bun-cookies) | Port | Translate Bun's cookie parsing, validation, and binding behavior. |
| [`crates/bunwasm-runtime/src/js/string_decoder.js`](#node-string-decoder) | Port | Translate Node's chunk-decoder state machine to JavaScript. |
| [`crates/bunwasm-runtime/src/js/bun_test.js`, diff formatting](#bun-test-diff-formatting) | Port | Translate Bun's colorless diff rendering around a local line differ. |
| [`crates/bunwasm-runtime/src/js/node_url.js`](#node-url-helpers) | Port | Adapt Node URL helpers around the local URL implementation. |
| [`crates/bunwasm-runtime/src/js/builtins.js`, `crates/bunwasm-runtime/src/js/net.js`, HTTP tables](#http-status-tables) | Port | Retain HTTP status data separately from the original networking adapters. |
| [`crates/bunwasm-runtime/src/js/{builtins,bootstrap}.js`, `web/src/engine-host.js`, caller origin](#caller-source-origin) | Host feature | Read caller origins through the existing engine stack parser. Original adapter. |
| [`crates/bunwasm-runtime/src/js/temporal.js`](#temporal) | Host feature | Package the unmodified Temporal polyfill for engines without Temporal. |
| [`crates/bunwasm-semver/src/lib.rs`](#portable-semver-host-functions) | Port | Compile Bun's semver host functions unchanged against a portable `bun_jsc` subset. |
| [`crates/bunwasm-bun-jsc/`, `crates/bunwasm-bun-jsc-macros/`, runtime semver and host GC adapters](#portable-semver-host-functions) | Host feature | Original adapters connect Bun's host functions to the shared data-native interface and preserve the host GC hook. |
| [`crates/bunwasm-runtime/src/js/stack_trace.js`](#structured-call-sites) | Host feature | Original CallSite adapter for QuickJS and JSC stack capture. |
| [`crates/bunwasm-runtime/src/js/net.js`, HTTP socket state](#http-socket-state) | Host feature | Original HTTP socket writability getter over the host connection state. |
| [`crates/bunwasm-runtime/src/directory.rs`, `src/js/node_fs.js`, `web/src/engine-host.js`, directory cursors](#directory-cursors) | Host feature | Original directory handles, bounded reads, recursive traversal and Node Dir adapters. |
| [Waffle browser services](#waffle-preparation) | Host feature | The Waffle package owns the browser runtime, worker/executor, filesystem, terminal, network and preview adapters separately from Bun policy. |
| [Preview document policy](preview-policy.md) | Host feature | Original opt-in Bun service-worker document policy, bootstrap injection and scoped redirect-refusal audit over the unchanged Waffle preview transport. |
| [`waffle/core/`, `waffle/fs/`, MemFS and pipe adapters](#browser-runtime-core) | Host feature | Original WASI, shared filesystem, IndexedDB persistence, lazy residency, startup diagnostics and descriptor adapters. |
| [`web/tests/persistence-browser-worker.ts`, persistence corpus](#browser-runtime-core) | Host feature | Original browser test adapter reproduces the local storage spike's generated sizes and synthetic bytes; no package contents or upstream implementation. |
| [`waffle/proc/`, browser and Bun process adapters](#browser-process-service) | Host feature | Original process supervisor, executable registry, jobs, registered signal dispositions including Node/Bun's ignored SIGPIPE default, immutable final-kind query and byte-sized exit statuses. |
| [`waffle/fs/`, filesystem quiescence](#filesystem-quiescence) | Host feature | Original shared admission and revocation fence lets controllers stop workers only after direct filesystem operations finish. |
| [`waffle/fs/opfs.ts`, OPFS access-handle and quota adapters](#opfs-storage-adapter) | Host feature | Original one-file-per-payload storage adapter with guidance for occupied workspaces; adapts SLICC-kernel's Apache-2.0 `src/fs/opfs.ts` at 88c5bb3 for NotReadableError retries and QuotaExceededError mapping while retaining bun-wasm's checksummed snapshots, lazy index and bounded cache. |
| [`scripts/browser-build.ts`](#browser-package-resolution) | Host feature | Resolve the consumer's exported runtime files through an absolute package path that works with Bun's isolated linker. |
| [`web/src/native-stream-state.ts`](#native-browser-stream-completion) | Host feature | Original native completion bridge and WHATWG iterable conversion adapter preserve native construction and cancellation. |
| [Cross-platform web test adapters](#cross-platform-web-tests) | Host feature | Original scratch, child-process cleanup, command-deadline and existing-browser-cache adapters run the same assertions on Linux and macOS. |
| [Wasmi memory identity and growth](#wasmi-memory-identity-and-growth) | Port | Expose stable memory identity and successful growth, including zero-page growth. |
| [esbuild distribution, worker capability, and subprocess adapters](#esbuild-webassembly-distribution) | Host feature | Select the unchanged official wasm distribution, detect unavailable workers, and support asynchronous stdin through process descriptors with live shared filesystem changes and large files. |
| [Rollup distribution and WebAssembly adapters](#rollup-webassembly-distribution) | Host feature | Select an unchanged official wasm distribution and execute it through original interpreter adapters. |
| [`scripts/app-matrix/`](#app-compatibility-fixtures) | Host feature | Original app fixtures and local registry recorder, with no copied framework implementation. |
| [`crates/bunwasm-runtime/generated/builtins/`](#bun-generated-builtins) | Port | Lower Bun-generated JavaScript builtins to a lexical intrinsic table shared by all engines. |
| [`scripts/generate-bun-builtins.mjs`, `src/js/bun_builtins.js`, `src/js/bun_builtin_globals.ts`](#builtin-loader-adapter) | Host feature | Generate the selected builtin closure and load factories through Engine. |
| [`web/src/crypto-host.js`, `crypto-inputs.js`](#native-crypto-capabilities) | Host feature | Preserve native crypto, fill the verified AES-192 gap and enforce the runtime input bound. |
| [`crates/bunwasm-crypto-sys/`, standalone crypto linkage](#standalone-crypto-linkage) | Host feature | Original native archive owner shared by runtime and parser/glue consumers. |
| [`third_party/licenses/boringssl-LICENSE`](#webcrypto-backend) | Port | Retain BoringSSL license notices with the wasm backend. |
| [`crates/bunwasm-runtime/src/crypto.rs`, GCM adapter and `third_party/licenses/aes-gcm-MIT`](#webcrypto-backend) | Port | Adapt RustCrypto GCM to WebCrypto nonce and tag lengths. |
| [`crates/bunwasm-runtime/src/js/crypto_keys.js` and `crypto_host_keys.js`, Node key adapters](#node-crypto-key-adapters) | Host feature | Original Node key objects, encodings and signatures over the WebCrypto backend. |
| [`crates/bunwasm-runtime/src/js/crypto.js`, shared key adapters and `web/src/engine-host.js` provider capture`](#webcrypto-backend) | Host feature | Original WebCrypto validation and opaque keys over RustCrypto. |
| [`crates/bunwasm-runtime/src/js/net_address.js`, IP predicates](#tcp-and-ip-helpers) | Port | Adapt Bun's engine independent IPv4 and IPv6 predicates. |
| [TCP adapters and HTTP upgrade sockets](#tcp-and-ip-helpers) | Host feature | Original adapters add duplex sockets, empty-EOF completion, write-side shutdown and bounded native handle allocation over the existing host ABI. |
| [Embedded WHATWG Streams](#whatwg-reader-lock-errors) | Port | Pinned portable streams with Bun reader-lock error text. |
| [Streams AST hooks](#whatwg-reader-lock-errors) | Host feature | Original generator adapter preserves Node completion hooks and error codes. |
| [HTTP request and response framing](#http-framing) | Host feature | Original header state, validation, streaming bodies, response cancellation independent of transport disposal before and during writer ownership, Agent pool and upgrade response adapters shared by all engines. |
| [`crates/bunwasm-runtime/src/js/ws_builtin.js`](#portable-ws-builtin) | Port | Bundle the unchanged published ws implementation for the shared Node APIs. |
| [`src/js/loop_scheduler.ts` and callback batching](#fair-loop-scheduling) | Host feature | Original portable I/O turns, pending-signal dispatch before check callbacks, and bounded immediate batches. |
| [`src/js/fs_watch.ts` and `node_fs.js` wiring](#portable-filesystem-watcher) | Host feature | Original polling watcher over the shared WASI file operations, with Node listener identity. |
| [`src/js/exit_provenance.ts` and lifecycle hooks](#runtime-exit-provenance) | Host feature | Original opt-in exit diagnostics over the existing event loop and error handlers. |
| [`scripts/generate-ws.sh` and builtin resolution](#portable-ws-builtin) | Host feature | Original module wrapper supplies Bun's builtin ws import and require on every engine. |
| [`crates/bunwasm-runtime/src/js/function.js`](#generated-function-parser-locations) | Host feature | Original generated-function import adapter using parser positions and an intrinsic helper. |
| [`patches/bun/0010-wasm-expose-semantic-dynamic-import-locations-to-the.patch`](#generated-function-parser-locations) | Port | Bun parser and printer import metadata, reused unchanged from the semantic-import lane. |
| [`crates/bunwasm-runtime/src/engine_quickjs.rs`, data conversion; `host.rs`, native-test import gate](#quickjs-data-conversion) | Host feature | Original adapter checks buffer tags before calling a throwing getter. |
| [`third_party/rquickjs-sys/quickjs/quickjs.c`, buffer tag predicate](#quickjs-data-conversion) | Host feature | Original nonthrowing class query for ordinary and shared buffers. |
| [`crates/bunwasm-runtime/src/js/function.js`](#generated-function-imports) | Host feature | Original generated-function adapter with module-relative dynamic imports. |
| [`src/js/bun_console_constructor.js`](#bun-console-constructor) | Port | Generate Bun's Console constructor with lexical engine-independent hooks. |
| [`scripts/generate-bun-console.mjs`, `src/js/console_constructor.js`, global Console wiring](#bun-console-constructor) | Host feature | Original generation and runtime adapters expose the shared constructor and its streams. |

## Waffle preparation

Class **Host feature**. These are original bun-wasm adapters, not copied Bun, Node or
WebKit implementations. Waffle is the source-first browser runtime package at
`https://github.com/ShaulLavo/waffle`, consumed by bun-wasm through the exact Git revision
recorded in `web/package.json` and `web/bun.lock`. Its `index.ts` / `runtime.ts` composition owns
the page filesystem, registration, shared process identities and lazy supervision. A stable
global symbol guards one live owner; consumers borrow capabilities rather than receiving teardown
ownership.

Waffle's page filesystem and terminal adapters live in `waffle/browser/`. Their consumer-facing
configuration injects worker URLs and storage settings, retains Bun's workspace namespace in the
web wrapper, and removes outward runtime imports. Terminal destinations remain callback codecs,
not interactive terminal discipline. Generic tests live with the framing and terminal code;
Bun-specific process assertions stay in web tests.

Waffle's ring, protocol and HTTP/1 framing live in `waffle/browser/net/`. Generic `helper.ts`
requires an injected fetch function instead of importing Bun's installation cache. Generic
`host.ts` owns handles, rings, connection state and ordinary bytes; `web/src/net/host.ts` retains
guest-memory pointers, native function names and numeric slot bindings. `web/src/net/helper.ts`
retains only Bun's installed-fetch policy.

Waffle's preview protocol, request/socket routing and configurable service-worker handler live
in `waffle/browser/`. Bun's `web/src/{preview,sw}.ts` keep registration defaults, fixed module-cache
scope and guest websocket injection. These are original host adapters, not an upstream
service-worker implementation.

Waffle's generic worker bootstrap/protocol and process admission, descriptor transport,
finalization and supervision live in `waffle/proc/` and `waffle/browser/`; injected executors
keep only Bun engine, networking-slot and cache policy in `web/src/{bun-executor,bun-launcher}.ts`.
The guest imports `runtime_proc` directly; browser Bun processes use Waffle's process-owned
descriptors, pipes and typed outcomes rather than a separate `SubprocessHost` transport.
`web/src/subprocess-broker.ts` registers Bun executables and roots each run in that shared service.
Existing pipe provenance and interruption adapters remain classified in their sections below.

Waffle's `build.ts`, explicit conditional exports, trusted-Git install check and installed
package/source-asset/provenance tooling are original build/test adapters. They emit ignored
per-module JavaScript for Node without bundling independent state copies, preserve source-first
browser/Bun use and keep the 7 KiB core gate. No upstream implementation is copied by these
packaging changes.

## Engine interruption

Class **Host feature**. The WebKit patch changes
`Source/JavaScriptCore/llint/{LowLevelInterpreter.asm,LLIntSlowPaths.cpp}` and
`Source/JavaScriptCore/runtime/VMTraps.h` at Bun's WebKit revision
`3d3257150c40a1aabdc5f8b48d5b33d0413674cb`. Single-threaded WASI cannot use a
watchdog thread to publish VM trap bits while JavaScript runs. A per-VM countdown
therefore polls the host every 1,024 ordinary C-loop trap points, including loop
backedges and function entries. The existing trap slow path saves the interpreter
PC and stack before polling; generic exception/unwind checks do not poll the host.
A true callback result requests JSC's distinguished uncatchable termination
exception. Fatal polling uses the same mandatory `runtime_proc.signal` import as
cooperative signal handling. This is a host extension, not an upstream bug.

Original adapters in `crates/bunwasm-runtime/src/{engine,engine_quickjs,engine_jsc,lib,host}.rs`,
`crates/bunwasm-jsc/{cpp/helpers.cpp,src/sys.rs}`,
`crates/bunwasm-host/src/{slots,process/stdio}.rs`, and `waffle/proc/abi.ts`
implement `(signal=0, mode=4)` through `runtime_proc.signal`. It observes fatal cancellation
without consuming the authoritative per-signal handled pending set. QuickJS
installs its public `JS_SetInterruptHandler` through rquickjs's interrupt API,
without changing upstream QuickJS, amortizing host calls across eight ordinary
engine polls (about 80,000 backedges/calls). Neither engine callback enters JS.

Handled signals wait for the next ordinary event-loop turn, matching Node. An
earlier design dispatched them inside engine callbacks; review rejected that
because QuickJS also polls during native regexp operations, and reentry can break
native borrowed state or runtime timer invariants. No interpreter-specific
reentry hook or runtime critical-section suppression is needed. The original
`crates/bunwasm-runtime/src/js/{process.js,process_signals.ts}` adapter serializes cooperative dispatch,
including recursive broken-pipe handling. Default signals already have an
immutable host outcome; a fatal checkpoint unwinds Wasm without entering guest
catch/finally blocks, including while a handled callback is CPU-bound. The
browser-native engine needs no new hook and remains covered by worker termination.

The original `waffle/proc/abi.ts` adapter implements the same fatal-only mode 4
for generic process imports. The original `waffle/proc/signals.ts` helper preserves
pending-signal wake hints during cooperative dequeue. The original
`web/src/{runner,bun-executor,subprocess-broker}.ts` adapters use the process's
shared signal state and Waffle worker transport. Signal delivery wakes the process client
and the directory used by process polling; short timeout rescans are not the signal
notification mechanism. Cooperative dequeue consumes its wake hint without consuming
another pending signal.

These adapters and the browser proof/benchmark harness are original implementations,
not copied source. JSC polling covers JS safe points, not a single uninterrupted
native operation; QuickJS retains its existing native-operation interrupt polls.

## Third-party interrupt instrumentation

**Class: Host feature (original adapter).** `waffle/interrupt/rewriter.ts`, `loader.ts` and
`check.ts` are original TypeScript source, following the binary-format exploration in our
2026-10-16 spike-5 prototype (`/work/reports/browser-runtime/spikes/5-interrupt-injection/rewriter.js`).
The production implementation replaces the spike's unconditional function-entry host calls
and per-activation loop sampling with one private module-global countdown shared by function
entries and loop headers. It adds native pre/post validation, an explicit supported-feature
allowlist, metadata refusal, a SHA-256 compiled-module cache and fatal-outcome-only host checks.
Bun and the own shell remain cooperative programs and are not rewritten.

Conceptual prior art (no implementation copied): DFINITY's
[New WebAssembly instrumentation](https://medium.com/dfinity/new-webassembly-instrumentation-2c93631e5718)
checks its internal instruction counter at reentrant function/loop entries; paritytech's
[`wasm-instrument` gas metering](https://github.com/paritytech/wasm-instrument/tree/master/src/gas_metering)
and Filecoin's `fvm-wasm-instrument` use internal mutable globals to avoid expensive per-block
host calls. Our countdown counts cancellation checkpoints rather than instruction gas, does
not meter blocks, and traps only after the supervisor has selected signal death.

`waffle/tests/fixtures/interrupt-browser-loops.ts` adapts our own spike-5 `loops.wat` into a
readable TypeScript binary generator, preserving its independent teardown-only rescue word.
`interrupt-browser-workload.ts` freezes our own spike-5 `workload.c`/`workload.wasm` (2026-10-16),
not third-party source. Source SHA-256:
`d3eebbef9920faf0d12f3d2220e0425b80a9fc71f1919206103b3277724ec74c`; binary SHA-256:
`08c117f62e1323401b32ad116c85eab45765a6cffedd68970547bbad462406c8`. It was compiled with wasi-sdk
clang 23.1.0 / LLVM `895aa2c896ada719451be2e3673c83da8ddf1141`, `-O2 -nostdlib`, a WASI
wasm32 target, exported memory and a 16 MiB maximum memory. Source comments preserve exact
flags. The benchmark optionally takes the retained spike rewriter as an external input; it is
bundled only into the disposable measurement app, never into the shipped runtime.


## Browser process service

Class **Host feature**, **original adapters** in `waffle/proc/`,
`web/src/{bun-executor,bun-launcher,subprocess-broker,worker,runner,shared-fs}.ts`,
`web/src/engine-host.js`, `web/src/net/{host,trampoline}.ts`,
`web/scripts/{node-host,node-spawn,node-signals,node-process}.ts`, the `node-host.mjs` entry, `waffle/core/wasi.ts`,
`crates/bunwasm-host/src/{main,slots}.rs`,
`crates/bunwasm-host/src/process/{mod,descriptors,pipe,stdin,stdio,wasi}.rs`, and
`crates/bunwasm-runtime/src/{host,natives,lib}.rs` plus `src/js/spawn.ts` and `src/js/{process,bootstrap}.js`
and their runtime types. These implement this project's process contract; no upstream
implementation is copied into these original adapters. The separate original mutation hook in
the already-ported EventEmitter is classified under [Node event emitter](#node-event-emitter).
Child creation, pipes, waits, jobs, kills and signals use mandatory `runtime_proc` imports,
not Bun process slots or an optional capability probe. Only the 14 networking slots remain,
at indices 0–13 (`docs/host-abi.md`); there is no separate signal slot.
The generic service shares compiled modules and keeps process ids separate from job ids.
The browser launcher selects an executable's guest adapter instead of inheriting the
spawning process's engine. A small reservation/activation bridge is separate from the
lazily loaded supervisor. All Bun process I/O uses the same process-owned descriptors and
pipe endpoints as other guests; no Bun-only pipe implementation remains.
The shared guest keeps executable names intact; native and Node host registries explicitly
recognize `bun`, `/bun`, `node`, `/node`, `/usr/local/bin/bun` and `/usr/local/bin/node`
instead of silently running Bun for an arbitrary executable.

Each process has per-signal default, ignored or handled dispositions. An unhandled SIGINT,
SIGTERM or SIGPIPE immediately selects its typed default outcome and revokes; only handled
signals queue for guest delivery and retain the guest's own exit status. Registration/removal
publish synchronously, and removing a pending handler to default takes that action immediately.
A 65-cell signal table couples disposition with a per-signal pending bit, preserving distinct
signals and clearing pending before once-listener removal. The mandatory `runtime_proc.signal`
import supplies registration, dequeue, fatal polling and self-signals. Cooperative guest event-loop turns
pump handlers without keeping an otherwise idle program alive. The original JS process adapter
initializes SIGPIPE as ignored to match observed Node 26.7.0 and Bun 1.4.2 behavior, with no upstream
implementation copied. Registering a SIGPIPE listener selects handled delivery and removing the
last listener restores default (including once listeners), matching both native runtimes.
Removing unrelated listeners preserves the initial ignored disposition. Generic host signal
controllers retain the preview1 default.
EPIPE remains catchable by the guest; an escaping EPIPE follows the ordinary uncaught-error path,
prints the error and exits 1. It does not synthesize SIGPIPE or consume pending signals, even when
a SIGPIPE listener exists. Physical host signals are forwarded separately. Plain preview1 guests retain default
SIGPIPE and its status 141. Typed signal decisions precede worker error hooks, which must not
relabel default signal death as an ordinary worker error. The Node host installs generic process
and signal imports alongside the networking slot dispatcher, guarded by process lifetime.
SIGKILL immediately records 137 and revokes before physical termination; it cannot be caught
or ignored. A shared atomic terminal-result primitive arbitrates guest completion, startup
failures and default actions, preserving the winning status and whether it came from an ordinary
exit or a signal. The native Wasmtime adapter also retains an immutable typed outcome: default
actions select immediately, while handled signals do not take the fatal cancellation path.
The original `runtime_proc.wait` adapter returns the immutable outcome kind and code on
every host; no child-pipe metadata selector remains. The guest allocates its two directional
worker control pipes through `runtime_proc.pipe` and binds their dynamically assigned child fds
in the spawn request. Native worker completion closes the incoming reader and
outgoing writer before publication, preserving EPIPE/EOF at the correct endpoints.
The shared Bun facade reads that selected kind
rather than guessing from status 143 or a prior kill request. Synchronous spawn error
paths also observe completion before reading the final kind; a forced-stop request is not
proof that signal death won. Worker receivers consult that typed kind before synthesizing
an ordinary uncaught-worker error. Native descriptor and network allocations check their handle ranges before creating
resources, returning EAGAIN at exhaustion instead of wrapping or routing a handle into
another service.
The native linker's original
`wasi_snapshot_preview1::proc_exit` adapter preserves ordinary exit codes 126–255, which
Wasmtime 39.0.2's standard preview-1 implementation rejects as traps. The upstream reference
is `bytecodealliance/wasmtime`, `crates/wasi/src/p1.rs` at
`f66a5b61465c937aba66d73cd5d82f763cc3074f`; no implementation is copied. The adapter
uses the launcher's existing byte-sized OS exit convention (for example, -1 becomes 255),
then returns Wasmtime's typed `I32Exit` so normal exits cannot be confused with traps or
negative child-control results. Root and child stores use the same linker setup. The browser
WASI adapter and host-JS engine exit adapter apply the same byte-sized convention before
publishing completion. Original tiny-Wasm and host-engine tests cover negative and oversized
values through the real exit path and child wait/final-signal transport. The original Rust `readStdin` adapter flushes buffered
stdout before blocking, so a parent's readiness-before-input handshake cannot deadlock.
These are original host protocol extensions, not copied upstream implementations.
Filesystem revocation no longer claims
that `Worker.terminate()` proves death: an original admission/critical-section guard in
`waffle/fs/{protocol,client,shared,service}.ts` proves host operations quiescent before lock
reaping and physical termination; an ordinary guest exit acknowledgement also proves quiescence.
Children use independent process revocation identities while
sharing the filesystem service's root revocation word. New browser fixtures and timing
harnesses are original test programs, not copies of the spike implementations.

## Test fake clock

Class **Host feature**, **original adapter** in `crates/bunwasm-runtime/src/js/fake_timers.ts`,
with routing in `bootstrap.js`, `bun_test.js`, `process.js` and `web.js`.
No upstream implementation is copied. The reference contracts are Bun's
`src/runtime/test_runner/timers/FakeTimers.rs` and
`src/jsc/bindings/JSMockFunction.cpp` at `cd95fa7a13b3f13be73e512b38ec111c1c228084`.

Bun's implementation calls its JSC global object, native timer heap and virtual machine.
Those cannot run through the portable builtin loader. The adapter keeps fake timer handles
in a separate queue, advances a nanosecond clock, and exposes the controls through `jest`
and `vi`. Global timers and `node:timers` share scheduling and cancellation. Runtime-owned
callbacks use the real timer interface, so filesystem, worker, crypto, compression, readline, and subprocess
work survives fake-clock restoration. Host wakeups use the captured native clock. Timers
created before fake-clock activation keep their real ownership. A separate running-callback
stack keeps numeric handles discoverable during nested drains. Cancellation and `clearAllTimers`
close those running handles without including them in the pending timer count.

A stable Date constructor wrapper preserves references saved before activation, explicit
constructor arguments, subclasses and Date instances. Its current time also supplies native
Intl formatters when callers omit the date. `setSystemTime` rebases wall time without changing
timer deadlines. Performance and process high-resolution time use the fake monotonic clock.
`runOnlyPendingTimers` uses Bun's latest pending deadline as its horizon. Timer callbacks
drain the runtime-owned `process.nextTick` queue synchronously. Browser native Promise jobs
remain deferred until the synchronous host drain returns. The portable scheduler bounds a single
drain at 100,000 callbacks to reject an endless interval or recursive timer.

## OPFS storage adapter

Class **Host feature**, original adapter in `waffle/fs/opfs.ts`, informed by SLICC-kernel
`src/fs/opfs.ts` at commit `88c5bb3` (Apache-2.0). The SLICC implementation's bounded sync-access
handle retry loop for `NotReadableError`/`InvalidStateError` and its `QuotaExceededError` to
`ENOSPC` mapping are adapted here. The layout, snapshot recovery, Web Lock lifetime, lazy payload
reads, browser-specific create concurrency and 64-handle cache are original Waffle behavior;
no SLICC code is copied verbatim.
The pinned Waffle ownership contract queues an occupied Web Lock instead of refusing it.
The original playground UI adapter displays waiting, disables startup controls and continues
automatically in the same document when the owner closes. Browser fixtures observe waiting,
await disposal before reopening and retain acknowledged saved bytes without reload. The
adapted SLICC retry and quota behavior stay unchanged. The measured OPFS corpus and browser
evidence are maintained with Waffle in
[`docs/benchmarks/filesystem-persistence-opfs-2026-10-17.json`](https://github.com/ShaulLavo/waffle/blob/main/docs/benchmarks/filesystem-persistence-opfs-2026-10-17.json).

## Filesystem quiescence

Class **Host feature**, **original adapters** in `waffle/fs/{protocol,client,shared,service,index}.ts`.
No Bun, Node, WebKit or other upstream implementation is copied; there is no upstream source
path or revision for this host-only protocol.

Each connection owns a shared count of synchronous host sections. Admission increments before
checking revocation and precedes any direct lock acquisition, capability-reference mutation or
page write. Nested operations keep the count nonzero until the outer operation releases its
locks. `waitForFilesystemQuiescence(identity)` revokes first, then observes or asynchronously
waits for zero, proving no future entrant can touch storage even if the worker remains alive.
The service uses this admission proof before releasing pins, rather than sampling lock owners,
which misses an operation between admission and acquisition. Controllers can then reap and stop
the worker without stranding a lock or allowing a write into reclaimed pages. An independently
proven-dead reap also settles pending waiters without resetting the count or losing a wakeup.

No section spans an await or guest Wasm call. Direct reads, writes and appends retain their
existing locks and zero-intermediate-copy paths, with one additional outer admission increment,
revocation check, decrement and final-exit notification. Regression tests cover revocation
between admission and its check, nested metadata operations, service pin retention, and a live
worker paused inside a locked write followed by a rejected late write.

## Standard output errors

Class **Host feature**, **original adapters** in `crates/bunwasm-runtime/src/lib.rs`,
`src/natives.rs`, `src/js/spawn.ts`, `src/js/{process,web}.js`, `web/scripts/node-host.ts`,
`web/scripts/node-stdio.ts`, `web/src/{bun-executor,worker}.ts`, and
`crates/bunwasm-host/src/process/{mod,pipe,stdio}.rs`, and its original `net/error.rs` error record.
No Bun or Node implementation is copied or adapted for this change.
Rust output natives return write errors with Node-style `EPIPE`, errno `-32`, and
syscall `write`. The synchronous process writers emit their stream's `error` event.
Failed writes in one batch share the first error object and one stream error event.
All pending write callbacks receive that error on the next tick. The event runs
after ticks scheduled by those callbacks. During failure and callbacks, `writable`
is false; it resets to true before their ticks and the event. `destroyed` stays false,
matching Node v26.7.0's standard-stream reset. A later failure starts a new batch.
An unhandled error ends the guest with status 1. A listener can handle the error.
The Node WASI adapter waits only for temporary `EAGAIN` backpressure and returns
WASI `PIPE` for closed output. Worker child adapters preserve the same error and
close inherited output transports when their downstream reader disappears.
The minimal readable stream invokes its underlying cancellation callback so
canceling a subprocess reader actually closes its pipe.
Native child pipes attach the OS `EPIPE` number to their error. Wasmtime 39.0.2
translates an `ErrorKind::BrokenPipe` without an OS errno to generic WASI `IO`.
Child exit closes its owned stdin reader. Native and worker stdin write errors
retain `code`, `errno`, and `syscall` through the public Bun and Node writers.
Worker hosts retain each pipe's error until the handle is closed, so unrelated
network errors cannot replace it on either the engine or WASI-slot bridge.
The native cancellation wrapper delegates the underlying WASI output stream
instead of wrapping inherited stdio in Wasmtime's asynchronous output queue.
That queue becomes permanently closed after EPIPE and returns generic EIO on
later writes. Direct delegation preserves EPIPE for later batches and retains
cancellation while waiting for child-pipe capacity. No Wasmtime code is copied.

The browser's top-level stdout and stderr write to a terminal through messages,
so they have no OS reader that can close. Browser child pipes do have readers;
the real-browser subprocess check cancels those readers on all three engines.
The regression fixtures and Python OS-pipe driver are original test code.
The driver checks QuickJS and JSC under both the native launcher and Node's
worker host, plus the host engine under Node.
## Fair loop scheduling

Class **Host feature**, **original adapter** in `src/js/loop_scheduler.ts` and
`bootstrap.js`. No upstream implementation is copied, so there is no upstream
path or revision.

The scheduler gives I/O a turn between callback turns, even when callbacks keep
queuing immediates or timers remain due. Immediate callbacks queued during an
existing batch wait for the next batch, so due timers can run. Microtasks still
drain between callback turns. Before entering callbacks, the scheduler also drains
pending handled signals and yields to the job queue when a handler ran, at most
once before letting I/O and callbacks progress. This bound prevents a handler
that resends its signal from a microtask from starving callbacks. JSC can
execute the entry module during the job drain, after Rust's initial signal poll;
without this checkpoint a signal received during synchronous sleep ran after the
next immediate. The checkpoint stays outside engine interruption callbacks and
preserves the existing I/O phase. This uses the existing signal and I/O interfaces
and adds no host ABI slot.

## Portable filesystem watcher

Class **Host feature**, **original adapter** in `src/js/fs_watch.ts`, wired by
`src/js/node_fs.js`. No upstream implementation is copied. Bun's
`src/js/internal/fs/watch.ts` at `cd95fa7a13b3f13be73e512b38ec111c1c228084`
wraps a private native filesystem watcher that these engines cannot call.

The adapter snapshots file identity, size and modification time through the
existing Rust filesystem operations. A referenced 100 ms timer polls for change
and rename events. Recursive traversal does not follow directory symlinks.
`close`, `ref`, `unref`, persistent options and abort signals control the actual
timer. Closing a watcher releases its timer and signal listener. Polling can
coalesce changes between samples and does not promise an OS event count.
Both `watch(path, callback)` and `watch(path, options, callback)` register the
original callback directly, matching Node v22.14.0 `lib/fs.js` `watch()` and
`lib/internal/fs/watchers.js` EventEmitter dispatch. No Node source is copied.
The fixture checks raw listener identity, single registration, `once`, `off`,
removal by the original callback, and callback receiver on both overloads.
`watchFile` and the promise-based watcher remain unsupported.

## Runtime exit provenance

Class **Host feature**, **original adapter** in `src/js/exit_provenance.ts`, with
lifecycle hooks in `bootstrap.js` and `process.js`. No upstream implementation is
copied, so there is no upstream source path or revision.

`BUN_WASM_TRACE_EXIT=1` emits JSON to stderr at explicit exits, fatal errors and
loop completion. Each record contains the guest code, exit reason, JS stack,
refed timers, immediates, ticks, pending I/O, message-port references and network
handle count. The app matrix records the host code and signal separately, along
with timeouts and harness termination. Normal runtime output is unchanged when
the flag is absent.

## Portable ws builtin

`crates/bunwasm-runtime/src/js/ws_builtin.js` is generated from `index.js` and
`lib/*.js` in the published websockets/ws release `v8.18.3`. Its npm tarball
integrity is
`sha512-PEIGCY5tSlUt50cqyMXfCzX+oOPqN0vuGqWzbcJ2xvnkzkq46oOpz7dQaTDBdfICb4N14+GARUDw2XV2N4tvzg==`,
pinned in `docs/bun-test-suite/dependencies/bun.lock`. The original MIT license
is embedded in the generated source and retained in `third_party/ws/LICENSE`.

`scripts/generate-ws.sh` uses native Bun to bundle those CommonJS files without
changing their implementation. Its original wrapper preserves strict mode,
maps Node imports to the runtime builtin registry, and returns module.exports.
Optional native addons remain external and unavailable. The library's existing
JavaScript implementations handle their absence. The Rust resolver recognizes
`ws` as a Bun builtin; no project dependency is injected. The CommonJS dispatcher
uses the builtin factory registry as well as reserved prefixes, so `require("ws")`,
`createRequire` and `import.meta.require` use the same module as an ESM import.

Bun's own `src/js/thirdparty/ws.js` at
`ddab8382bdf6b02f22653758d901fb83ceb85aa8` requires the private C++ WebSocket
constructor and private HTTP upgrade hooks. Those bindings are not available
on our engines. The portable upstream implementation uses the existing
node:net and node:http adapters instead. It adds no host networking path.
See [the ws builtin](ws-builtin.md) for generation and verification.

## TCP and IP helpers

The 2026-10-18 empty-EOF correction in `node_net.js` is an original **Host
feature** adapter. An accepted socket with no buffered bytes must process its
readable EOF before its writable side has finished. Waiting for both sides
creates a cycle with Duplex's automatic write-side completion. The adapter now
calls its existing zero-byte read after empty EOF. Buffered data is preserved.
`net-tcp-empty-fin` forces server acceptance before the client ends, then checks
readable end, socket close and server close. Native Bun 1.4.2 and Node 26.7.0
supply the controls;
unchanged main and the response-streaming guest both fail before the correction.

The IP regular expressions in `crates/bunwasm-runtime/src/js/net_address.js` come
from Bun `src/js/internal/net/isIP.ts` at
`4ceda2c2868d3a7703c7737ddd9de7244ec384df`. The port removes TypeScript annotations
and the module export wrapper. The predicates themselves are unchanged.

The other address helpers, `node_net.js`, `bun_tcp.js`, and the changes to
`net.js`, the Rust host and the browser hosts are original adapters. They share
one byte transport with fetch, Bun.serve, and WebSockets. The added host slots
provide write-side shutdown and the local endpoint. HTTP upgrade listeners get
a real Socket with the bytes received after the request header. The original
adapters also own pipe backpressure across multiple destinations, cancellation of queued writes, exact-size
reads, timeout listener cancellation, and bounded HTTP upgrade handshakes.
The native network allocator also rejects handle exhaustion before starting an
operation or consuming an accepted socket, preserving the separate process/pipe
handle range and returning EAGAIN without partial resource creation.
No additional upstream implementation was copied for these corrections.

Bun's `src/js/node/net.ts` depends on native Bun sockets, private stream modules,
and runtime intrinsics. Its BlockList and SocketAddress use native bindings.
These adapters implement the public contracts over our host handles while those
bindings remain unavailable. This is not a switch to Bun's full net module.
The upstream comparisons are recorded in [TCP support](tcp.md).

## Browser runtime core

Class **Host feature**, **original adapters** in `waffle/core/`, `web/src/fs.ts`, `waffle/fs/`, and `waffle/proc/{pipes,worker-pipes}.ts`.
Waffle's `core/` and `fs/` sources provide the WASI, descriptor, shared-filesystem and memory
backend adapters consumed by `web/`; there is no copied Bun, Node, WebKit, brush-web or
browser_wasi_shim implementation in this layer. The preview1 adapter uses opaque filesystem
handles keyed by object identity (not serialized inode metadata), reference-counted descriptions
and descriptor readiness. The filesystem worker and shared-memory protocol are original
TypeScript adapters with no copied upstream implementation. The OPFS spike informed the
scheduling choice, not the implementation. One worker allocates inodes, owns open identities
and services all guests. Ancestor revocation cancels requests and releases each guest's references; bounded
read/stat caches use a shared mutation epoch. Atomic append selects EOF and writes the whole
request under shared mutation and file locks; conditional creation carries the caller's exclusivity intent. Transient
result handles are pinned together before eviction, and rejected cache reads do not touch guest
buffers. Shared ancestor wakeups also cancel blocked and asynchronous guests if the filesystem
worker fails. The sandbox's original network adapters send notification-only file-change events
after a shared-FS save, rather than replaying its old bytes. Copy-at-spawn and merge-at-exit are removed.
The original `waffle/fs/shared.ts` adapter adds shared file metadata, per-inode locks and
service-owned 64 KiB page tables across 16 MiB SAB segments. Original connection adapters
publish zero-byte growable segment references before execution, so service-owned backing
growth is visible even to a synchronous guest that cannot drain port messages. Retained file reads and in-capacity
writes and appends stay in the guest; namespace edits and geometric capacity growth stay
at the backend boundary. A guest read holds the file lock once and copies straight into guest
buffers; writes and appends also hold the global mutation lock. Each checks revocation once
while holding its locks and reads or writes slot fields only under the lock that guards them.
Negative `fd_pread`/`fd_pwrite` offsets return EINVAL. Original per-connection capability tables let cached opens and closes
change atomic local references while the service retains sole ownership of backend pins. The default configurable storage cap is 1 GiB; pool exhaustion uses
WASI ENOSPC and the per-file page-table limit uses EFBIG. Owner-tagged locks let revocation
reclaim abandoned guest locks without changing allocator state. This is original bun-wasm code,
not an adapted upstream allocator or filesystem. Path walking remains a local MemFS detail. Bun's
reserved socket slot bridge stays configured by `web/`, not imported into the generic core.
The persistence layer in `waffle/fs/{storage,indexeddb,persistent}.ts` is also an original adapter,
not copied or translated from PGlite, SQLite, Emscripten, or another upstream. The storage spike
informed its batched scheduling and crash-safety requirements. It adds immutable payloads,
checksummed incremental metadata, dual base snapshots, strict atomic IndexedDB commits, lifetime
Web Locks and lazy data hydration. Shared revision counters capture direct guest writes; clean
persisted data can leave the pool without changing inode identity. The editor adapters wait for
a durable checkpoint before marking a save complete, seed workspaces once, and explicitly reset
sandbox templates. `waffle/core/wasi.ts` routes both preview1 sync calls through this boundary.
The original worker/controller adapters in `waffle/fs/service.ts` and `web/src/shared-fs.ts`
now send startup failures as plain message and stack fields before revoking pending requests.
Unprintable rejection reasons and throwing stack getters still produce a diagnostic, and a
failed diagnostic transfer still dispatches the worker error fallback.
The playground catches startup rejection, displays the complete diagnostic, and enables Reload
for ordinary filesystem failures as well as ownership loss. The original startup fault fixture
checks the failed state, clicks Reload and requires a usable editor after navigation.
OPFS waits for an occupied Web Lock, reports waiting in the UI and resumes automatically after
the owner releases it. IndexedDB retains its default original takeover adapter. A new holder steals the lock, allocates a persisted epoch, and checks that epoch
inside every write transaction. A displaced page stops persistence and preserves visible editor text.
These changes extend bun-wasm's own adapters at `b14f536f`; no upstream implementation is copied.
The original persistence browser fixtures in `web/tests/persistence-browser-{main,worker}.ts`
and their Playwright/Safari runners exercise these adapters without a wasm build. The corpus
fixture retains only generated package-file sizes from the original local storage spike's
`build-corpus.py` output, identified by its SHA-256 in `fixtures/persistence-corpus.json`.
The worker reproduces the spike's original `fs-worker.js` synthetic seeded-word generator
(SHA-256 `4ea7e6f89a64af1c53b3b5eb5deb30291ff9f2dbbf7222cdee03ca627fe6e3fc`),
including its small-file seeds `17+i` and three large-file seeds `10033+i`. Local changes
add browser-native payload-read counters, incremental checkpoint timings and full-byte
integrity checks. This is original benchmark input, not copied package content or a Bun,
Node, WebKit, PGlite, or SQLite implementation.
Unbundled Node host adapters import Waffle's exported JavaScript memory helper through
`waffle/core/memory-views`, so headless CLI workflows remain dependency-free.
The original browser-build adapter resolves declared exports through the consuming app.
It validates the installed-package boundary and returns consumer-installed aliases for both
exported and relative imports, hiding isolated-cache directory names. No upstream code is copied.

## Browser package resolution

Class **Host feature** for the original adapter in `scripts/browser-build.ts`. The adapter resolves
the consuming app's declared `waffle` browser exports and verifies that each target stays inside
the installed package. Bare package imports and relative runtime imports return paths under
the same consumer-installed alias, preserving one module identity without exposing physical
cache directory names containing `..` to Bun's file-namespace plugin-path check. Mixing a
symlink alias with physical relative imports duplicated `FilesystemError` and broke the
installer's typed EEXIST handling during reinstall. A synthetic symlinked-package build checks
error-constructor identity with a double-dot cache name, alongside real-browser reinstall
acceptance. No upstream source is copied.

## Portable semver host functions

Class **Port** for the source selection in `crates/bunwasm-semver/src/lib.rs`.
The upstream implementation is oven-sh/bun `src/semver_jsc/SemverObject.rs`
at pinned upstream revision `9510e74152073d850a18758ca41114d8f214ffa6`.
The vendored patched tree is `4ceda2c2868d3a7703c7737ddd9de7244ec384df`.
This file is unchanged between those revisions. The adapter compiles it directly with
`#[path]`, so no copy or generated rewrite can drift from the pinned source.
Its `order`, `satisfies`, and `intersects_for_testing` bodies all compile.

Class **Host feature** for the original adapters in `crates/bunwasm-bun-jsc/`,
`crates/bunwasm-bun-jsc-macros/`, `crates/bunwasm-semver/src/lib.rs`, and
`crates/bunwasm-runtime/src/semver.rs`, `crates/bunwasm-runtime/src/js/bun.js`, and
the GC hook in `web/src/engine-host.js`. These implementations are ours.
They provide the source-compatible names and free-host-function macro needed by this
one module. They use call-scoped string slots, immediate boolean and int32 results,
and explicit errors instead of JSC's tagged values and C++ call ABI.
The runtime adapter maps the actual upstream function table to its native names.
`crates/bunwasm-runtime/src/js/builtins.js` exposes the upstream intersection function
through the existing internal test module. JavaScript still owns argument coercion.
The public semver wrapper rejects Symbol primitives with Bun's canonical error
message. The host GC adapter captures the host's original function before user
code can replace it. Bun's upstream harness replaces global `gc` with a wrapper
around `Bun.gc`; looking up global `gc` on every call otherwise recurses.

This replaces our duplicated semver host-function logic, while retaining the existing
pure Bun semver parser used by package installation. See
[the backend spike](bun-jsc-backend.md) for the limits of this subset.

## Structured call sites

`crates/bunwasm-runtime/src/js/stack_trace.js` is an original adapter for the public
`Error.captureStackTrace` and `Error.prepareStackTrace` contracts. It does not copy
Bun, Node or WebKit source. QuickJS-ng at the vendored rquickjs-sys 0.13.0 revision
already supplies structured frames but omits queries used by stack-inspection
packages. The adapter extends that frame prototype. Bun's WebKit fork at
`3d3257150c40a1aabdc5f8b48d5b33d0413674cb` supplies captured stack text through
`Source/JavaScriptCore/runtime/ErrorConstructor.cpp`. The adapter parses those
frames through our existing inspector before invoking a custom capture formatter.
JSC captures raw frames immediately and selects the formatter only when the stack
is read. Parsed JSC CallSites carry already-mapped locations so their string and
getter forms use the same coordinates. Ordinary JSC Error construction stays native.
QuickJS's private native formatter collects raw CallSites. Its public formatter is
selected lazily by the Error prototype accessor or capture accessor. Successful
results, including non-string values, are memoized; formatter exceptions propagate
at access. A holder without a cached reentrant default permits a later read to retry.
No engine constructor is replaced.
Receiver and method metadata unavailable from these engines returns undefined or
null; eval-origin metadata is unavailable and returns undefined. Engine placeholders such
as `<input>` are not reported as source origins.
The regression fixture uses the public capture API without copying a package.

Successful stack values are memoized in an original WeakMap adapter, independently
of the holder's descriptor. Mutable holders may receive a data property;
frozen and sealed holders keep their accessor. Capture rejects non-extensible
or non-configurable targets before native capture mutates them, matching the
Node/V8 public contract. A single formatting guard covers all errors: reentrant
reads memoize the default stack, successful outer formatters may replace that
value, and throwing formatters clear the guard in finally. These are original
adapters derived from behavior probes, with no Node/V8 implementation copied.

## HTTP socket state

The HTTP server socket facade in `crates/bunwasm-runtime/src/js/net.js` is an
original adapter, with no upstream implementation copied. Its `writable` getter
reads the existing host connection's closed and closing states. Published Koa
3.0.1 checks this Node socket property before sending the response body; an
absent property made a live connection appear unwritable. The lifecycle fixture
checks both an open connection and a connection closed after its response.

## Rollup WebAssembly distribution

`crates/bunwasm-runtime/src/install/resolve.rs` selects the official
`@rollup/wasm-node` npm distribution for Rollup 4 at the same version. The
measured package is 4.64.7, including `dist/native.js`,
`dist/wasm-node/bindings_wasm.js`, and `dist/wasm-node/bindings_wasm_bg.wasm`.
These upstream files remain unchanged inside installed projects. No Rollup
implementation is retained in this repository.

`crates/bunwasm-runtime/src/wasm.rs` and `src/js/webassembly.js` are original
adapters over the public `wasmi` 0.46.0 API and the WebAssembly JavaScript API.
They do not adapt an upstream implementation. The Wasmi dependency has the
small port described below. Resumable host traps let JavaScript imports reenter
wasm without holding a Rust borrow across JavaScript execution. Memory synchronization keeps
JavaScript views and interpreter memory consistent across those calls.
`tests/fixtures/webassembly` is original test code; `tests/rollup/run.mjs`
executes the real published parser and hashes through the recorded registry.


## Wasmi memory identity and growth

Class **Port**. `third_party/wasmi` copies the published Wasmi 0.46.0 crate,
upstream `crates/wasmi` at revision `50ac76771d631f642e8c4c61bf44c99546024461`
from `wasmi-labs/wasmi`. The MIT and Apache license files come from that revision.
Cargo uses this local crate through `[patch.crates-io]`; Wasmi Core and its other
dependencies remain published crates.

Local changes are limited to these files:

- `src/memory/mod.rs` derives equality on store-guarded memory handles and exposes
  the growth generation. Successful public growth increments that generation.
- `src/store/inner.rs` owns a generation counter for each allocated memory.
- `src/store/pruned.rs` increments the counter after successful wasm growth.
- `src/engine/translator/visit.rs` and `src/engine/executor/instrs/memory.rs`
  preserve zero-page growth instead of replacing it with a memory-size read.
- `src/engine/translator/tests/op/memory/memory_grow.rs` updates the corresponding
  translation expectation to retain the zero-page growth instruction.

The JavaScript API requires a new buffer after every successful unshared growth,
even when its size stays the same. Tracking growth inside the interpreter covers
both constant and dynamic wasm instructions, as well as JavaScript calls. Failed
growth does not increment the counter. Store-guarded handle equality lets aliased
exports share one JavaScript object without conflating separate empty memories.
All other retained upstream files are unchanged.


## App compatibility fixtures

`scripts/app-matrix/apps.mjs` contains original minimal projects that use published framework APIs. The dependency versions in that file identify the npm upstream revisions. No template source or upstream implementation is copied or adapted. The runner, registry recorder, network namespace wrapper, shared assertions/classifier, and browser driver are original bun-wasm host adapters. The namespace wrapper uses Linux user/network namespaces without changing any upstream source. Retained diagnostic fixtures under `scripts/app-matrix/review-evidence/` are unmodified logs from the pinned packages in the 2026-10-15 census, including Next 15.5.6, Prisma 6.17.1, Vite 7.1.12 and Rollup 4.64.7; they are regression inputs, not adapted implementations. The browser driver calls the existing playground test helpers. Recorded dependency tarballs remain unmodified in the external cache, verified by SHA-256; registry metadata is rewritten only in loopback responses to point tarballs at that mirror.

## QuickJS data conversion

`engine_quickjs.rs::to_val` is an original adapter over rquickjs 0.13.0 and the
vendored QuickJS-ng API. No upstream source is copied. The adapter now checks
`JS_bunwasm_IsArrayBufferLike` before `ArrayBuffer::from_object`. The latter calls the throwing
`JS_GetArrayBuffer` getter even for non-buffer objects and leaves a TypeError
pending while returning None. Ordinary arrays and objects must cross the native
boundary without creating an exception. Native Rust tests also require the
WASI-only import in the original `host.rs` adapter to be target-gated; native
builds report that import route unsupported rather than linking a WASI symbol. The import-selector regression exposed
this on QuickJS; a native Rust regression also observes the pending exception.
The original helper added to `third_party/rquickjs-sys/quickjs/quickjs.c` checks
both ArrayBuffer and SharedArrayBuffer class tags without invoking a getter.
QuickJS's existing `JS_IsArrayBuffer` recognizes only the first class, so using it
alone would lose the shared-buffer conversion that the getter already supports.
`JS_bunwasm_IsDetachableArrayBuffer` is another original inspection helper. It
checks the ordinary-buffer class and detached flag before a transfer mutates any
buffer. It copies no upstream implementation.

## Generated function imports

`crates/bunwasm-runtime/src/js/function.js` is an original adapter for the public
Function, AsyncFunction, GeneratorFunction and AsyncGeneratorFunction constructors.
It uses the caller-origin helper and Bun parser keyword positions to route
generated dynamic imports through the runtime resolver. No Bun, Node, QuickJS or WebKit implementation is
copied. Native constructors still parse the arguments and construct the function. On QuickJS
and the host engine, native parsing validates the original function before Bun's
parser identifies replacements. Methods named `import` remain intact and invalid
original syntax still throws. Temporary
validation functions are never executed. JSC keeps its native constructors because
its generated imports already preserve the caller origin. The host adapter also
attaches the creating module's source URL to generated bodies. Otherwise the
constructor proxy itself would replace available eval-origin metadata with an
internal runtime location, even in a body without an import. This directive is
visible in generated function source, as is the dynamic-import replacement.
This fixes the published Prettier 3.6.2 CLI's generated import without changing
its package or fixture. Caller-origin lookup temporarily uses the runtime's own
stack formatter so user custom formatters cannot change module resolution.

## Caller source origin

Class **Host feature**. Original bun-wasm adapter for `bun:jsc.callerSourceOrigin`.
The contract is defined by `src/jsc/modules/BunJSCModule.h`, `functionCallerSourceOrigin`,
at Bun revision `4ceda2c2868d3a7703c7737ddd9de7244ec384df`. No upstream implementation is copied.
The native implementation walks JSC call frames. This adapter uses the existing stack parser
for QuickJS, JSC and browser engines, then encodes the calling file as a file URL.
Browser module URL mapping stays in the engine host. Without a caller frame, it returns `null`. Preserve V8 eval creation metadata while formatting call sites. Missing-source user frames remain distinct from native frames. The origin adapter stops at opaque user frames and rejects pseudo filenames such as `<input>` instead of scanning onward to an unrelated module. V8 eval sourceURLs bypass host-frame URL filtering after registered module URLs are resolved. Source-map URLs do not name the calling script. These stack adapters are original implementations.
WebKit's browser engine omits eval source locations even with `sourceURL` directives.
CommonJS uses eval in this host, so its caller origin is `null` there. The adapter stops at
an opaque caller frame instead of reporting a later ES module as the caller. ES modules work
in WebKit, and CommonJS origins work in QuickJS, wasm JSC and the Node host.

## Bun patch series

The filenames below are relative to `patches/bun/`. Their diffs are the complete source of truth, including each affected file. The file inventories are included so a reader can check coverage without applying the patches.

### 0001 platform selection and pointer layout

File `0001-wasm-wasi-arms-for-alloc-core-errno-32-bit-pointer-t.patch`. Class **Port**.

Select the POSIX-like code for WASI, add WASI errno definitions, and keep bare wasm stubs separate. Enable real printing, environment access, number formatting, paths, and I/O. Adapt `SmolStr`'s stored pointer word, allocator tags, and `EncodedSlice` pointer tags to 32 bits. Gate native ABI assertions on 64-bit pointers. The 32-bit encoded pointer scheme requires linear memory below 512 MiB, enforced by our link flags.

Without it the toolchain crates fail to compile for WASI, 64-bit constants overflow, and bare-wasm branches drop output or return incomplete results. These are support additions for a target Bun does not ship. An explicit 64-bit assertion is a target restriction, unlike the silently incorrect algorithm in 0007.

Files touched, relative to `vendor/bun/`:

- `src/ast/e.rs`
- `src/bun_alloc/arena_box.rs`
- `src/bun_alloc/baby_vec.rs`
- `src/bun_alloc/basic.rs`
- `src/bun_alloc/lib.rs`
- `src/bun_core/Global.rs`
- `src/bun_core/debug.rs`
- `src/bun_core/env_var.rs`
- `src/bun_core/lib.rs`
- `src/bun_core/output.rs`
- `src/bun_core/string/SmolStr.rs`
- `src/bun_core/string/mod.rs`
- `src/bun_core/tty.rs`
- `src/bun_core/util.rs`
- `src/crash_handler/lib.rs`
- `src/dotenv/env_loader.rs`
- `src/errno/lib.rs`
- `src/errno/wasi_errno.rs`
- `src/event_loop/SpawnSyncEventLoop.rs`
- `src/glob/GlobWalker.rs`
- `src/io/PipeReader.rs`
- `src/io/PipeWriter.rs`
- `src/io/lib.rs`
- `src/io/openForWriting.rs`
- `src/io/posix_event_loop.rs`
- `src/js_parser/parse/parse_entry.rs`
- `src/js_printer/renamer.rs`
- `src/md/ansi_renderer.rs`
- `src/opaque/lib.rs`
- `src/paths/resolve_path.rs`
- `src/paths/string_paths.rs`
- `src/resolver/fs/stat_hash.rs`
- `src/resolver/lib.rs`
- `src/resolver/resolver.rs`
- `src/semver/lib.rs`
- `src/sourcemap/Mapping.rs`
- `src/spawn_sys/lib.rs`
- `src/spawn_sys/spawn_process.rs`
- `src/sys/PosixStat.rs`
- `src/sys/dir.rs`
- `src/sys/file.rs`
- `src/sys/lib.rs`
- `src/threading/ThreadPool.rs`
- `src/uws_sys/SocketContext.rs`
- `src/windows_sys/externs.rs`

### 0002 filesystem threading and layout

File `0002-wasm-sys-dir-iterator-stat-futex-watcher-spawn-types.patch`. Class **Port**.

Add a `readdir`-based directory iterator, WASI stat timestamps, platform types, errno conversions, and WASI watcher stubs. Supply futex operations for a single-thread runtime and gate further 64-bit AST, FFI, HTTP, parser, and source-map layout assertions. Finish cfg corrections from 0001, including removing its duplicate page-size fallback and separating Unix-only Rust APIs from WASI APIs.

Without it directory resolution is unavailable, platform definitions do not type-check, and layout assertions reject wasm32. The watcher does not create native OS watches. Browser file changes are driven by the host. These are port choices rather than fixes to native Bun behavior.

Files touched, relative to `vendor/bun/`:

- `src/analytics/lib.rs`
- `src/ast/b.rs`
- `src/ast/e.rs`
- `src/ast/expr.rs`
- `src/ast/lib.rs`
- `src/ast/nodes.rs`
- `src/ast/stmt.rs`
- `src/ast/symbol.rs`
- `src/bun_alloc/lib.rs`
- `src/bun_core/lib.rs`
- `src/bun_core/string/SmolStr.rs`
- `src/bun_core/string/immutable.rs`
- `src/bun_core/util.rs`
- `src/cares_sys/c_ares.rs`
- `src/collections/array_hash_map.rs`
- `src/errno/wasi_errno.rs`
- `src/event_loop/ConcurrentTask.rs`
- `src/http_types/h2.rs`
- `src/md/parser.rs`
- `src/paths/lib.rs`
- `src/semver/lib.rs`
- `src/sourcemap/InternalSourceMap.rs`
- `src/sourcemap/Mapping.rs`
- `src/spawn_sys/lib.rs`
- `src/sys/PosixStat.rs`
- `src/sys/fd.rs`
- `src/sys/lib.rs`
- `src/sys/linux_syscall.rs`
- `src/sys/sys_uv.rs`
- `src/threading/Futex.rs`
- `src/threading/ThreadPool.rs`
- `src/uws_sys/Loop.rs`
- `src/uws_sys/SocketContext.rs`
- `src/uws_sys/SocketGroup.rs`
- `src/watcher/INotifyWatcher.rs`
- `src/watcher/WasiWatcher.rs`
- `src/watcher/Watcher.rs`
- `src/watcher/WindowsWatcher.rs`
- `src/watcher/lib.rs`
- `src/windows_sys/externs.rs`

### 0003 transpiler dependencies

File `0003-wasm-io-waker-crash-handler-resolver-bun_transpiler-.patch`. Class **Port**.

Add WASI CPU-feature reporting, crash-handler branches, an inert I/O waker, WASI resolver stat hashing, and platform selection for the mini event loop. Without it the transpiler's dependency graph cannot type-check for WASI or references native platform machinery. WASI has neither native CPUID nor Bun's native wake mechanism.

Files touched, relative to `vendor/bun/`:

- `src/crash_handler/CPUFeatures.rs`
- `src/crash_handler/lib.rs`
- `src/io/lib.rs`
- `src/resolver/fs/stat_hash.rs`
- `src/resolver/lib.rs`

### 0004 inline thread pool

File `0004-wasm-thread-pool-runs-scheduled-tasks-inline-on-sing.patch`. Class **Port**.

`src/threading/ThreadPool.rs` drains its task queue inline on wasm without atomics. Nested schedules on the same pool are handled by the outer drain loop, and `warm` starts no workers. Without it the bundler tries to spawn unsupported threads and cannot complete its parse work. Native thread scheduling is unchanged.

### 0005 monotonic timer

File `0005-wasm-Instant-backed-system-timer-on-wasi.patch`. Class **Port**.

`src/perf/system_timer.rs` selects the existing `Instant` implementation for WASI, leaving the timer stub for bare wasm. Without it the resolver's timer reset takes the unsupported stub path. WASI supplies a monotonic clock, while bare wasm does not require one. Native Bun already uses `Instant`.

### 0006 open flags and file descriptor paths

File `0006-wasm-openat-access-mode-and-fd-paths-on-wasi.patch`. Class **Port**.

`src/sys/lib.rs` supplies `O_RDONLY` when an open has no access-mode bits and calls bun-wasm's fd-path bookkeeping when descriptors open and close. `get_fd_path` reads that bookkeeping. Without it an `O_DIRECTORY`-only open fails with `EINVAL` because WASI's `O_RDONLY` is nonzero, and the resolver cannot recover a descriptor's path. Native targets have different flags and fd-path facilities.

### 0007 string equality

File `0007-wasm-strings-eql-compares-8-byte-words-on-32-bit-tar.patch`. Class **Upstream bug**.

`src/bun_core/string/immutable.rs::eql_long` counts eight-byte words but originally loads and advances by `usize`. It also skips its four-byte tail on 32-bit targets. Read eight-byte words consistently and always check the four-byte tail. Without it different strings can compare equal, causing incorrect identifier matching and minified loop labels.

This classification is a judgment about the algorithm, not a claim that native Bun 1.4.2 ships a broken 32-bit binary. The same Rust function is incorrect on any 32-bit platform. Extracting the exact unpatched function from the pinned source gives `eql(b"abcd", b"wxyz", true) == true` on wasm32 and `false` on native x86_64. The patched function returns `false` on wasm32. The installed native Bun 1.4.2 is 64-bit and does not reach the faulty width case.

The ready-to-file report and complete standalone Rust reproduction are in the owner's `/work/reports/upstream-bugs/README.md` and `bun-wasm-eql/repro.rs` beside it. No upstream issue has been posted.

### 0008 await context hooks

File `0008-wasm-optional-await-hooks-in-the-printer-for-a-host-.patch`. Class **Host feature**.

`src/js_printer/lib.rs` adds `BUNWASM_AWAIT_HOOKS`, off by default. It prints `await x` through `__bunwasm_capture` and `__bunwasm_resume`, and adds matching hooks around `for await` bodies and after loops. Labeled loops keep valid `continue` targets. The browser runtime enables this during its own transpiles, never for ordinary `bun build` output.

Without it browser-engine `AsyncLocalStorage` loses its frame across suspension because that host lacks Bun's engine integration. This adds a host contract, not a repair to Bun's normal printer output.

### 0009 bake completion

File `0009-Drive-bake-completion-from-the-WASI-mini-event-loop.patch`. Class **Port**.

`src/bundler/bundle_v2.rs` exposes `finish_wasi_dev_server` to wait for parsing and call the existing bake completion path. Without it bun-wasm's synchronous mini event loop cannot drive the native asynchronous completion task, so dev-server bundles cannot finish through that path. Native bake already schedules its completion.

### 0010 semantic import locations

File `0010-wasm-expose-semantic-dynamic-import-locations-to-the.patch`. Class **Host feature**.

Upstream paths are `src/js_parser/lib.rs`, `src/js_parser/parse/parse_import_export.rs`, and `src/js_printer/lib.rs` at pinned Bun revision `9510e74152073d850a18758ca41114d8f214ffa6`. A scoped, thread-local parser collector records the original UTF-8 keyword offset when Bun scans a dynamic import expression. A printer collector records emitted UTF-8 spans for static paths and dynamic keywords during the existing transpile pass. Both restore the previous collector on return or unwind. Import.meta and property names never enter the dynamic-import branches. Parsing and printing otherwise behave unchanged.

The original adapters in `crates/bunwasm-transpiler/src/lib.rs`, `crates/bunwasm-cli/src/main.rs`, and `crates/bunwasm-runtime/src/{transpiler,modules,engine_host}.rs` return spans with transpiled code and cache them by source path. Transformed modules are not parsed again for linking. Unchanged JavaScript reuses the AST and dynamic-import locations from the parse already required for module classification, skips printing and keeps original source offsets. For `.mjs` and `.cjs`, whose extensions already decide the format, Bun's scan-only parser supplies imports without a full transform. An absence check for `import` and `from` skips that scan when neither can occur. The scan adapter changes a leading `#!` into `//` before parsing, matching runtime normalization and preserving all UTF-8 byte offsets, including CRLF and Unicode prefixes. Eval sources use Bun's scan-only parser once; an absence check for `import` and `from` skips eval scanning when no import or re-export is possible. The ESM-to-CJS adapter sets a scoped referrer so the bundler printer emits dynamic-import hooks directly, then caches its output. It does not scan the bundle again. Host prologues shift the stored byte spans without parsing. The import arguments remain intact, including import attributes and template substitutions. This is a bun-wasm host requirement, not an upstream Bun bug.

### WebKit platform hunks

File `jsc/webkit-wasi.patch`. The following hunks have class **Port**.

| WebKit file | Change | What breaks without it |
| --- | --- | --- |
| `Source/JavaScriptCore/CMakeLists.txt` | Link the two LLInt extractors with imported memory. | wasm-ld trims trailing zero data that offlineasm expects to scan. |
| `Source/JavaScriptCore/heap/RegisterState.h` | Avoid `setjmp` and provide an inert WASI register-state structure. | WASI has no supported native register-spill API. Wasm locals need the separate spill-pointers finalization. |
| `Source/JavaScriptCore/runtime/JSCBytecodeCacheVersion.cpp` | Exclude `dlfcn.h` for WASI. | The dynamic-loader header is unavailable. |
| `Source/JavaScriptCore/runtime/Options.cpp` | Add the WASI `size_t` parser specialization. | WASI's distinct integer types leave the option parser without an implementation. |
| `Source/WTF/wtf/PlatformHave.h` | Disable the resource-header capability on WASI. | Native resource API assumptions fail. |
| `Source/WTF/wtf/PlatformOS.h` | Define `OS(WASI)` and include it in Unix-like selection. | WASI gets no usable platform selection. |
| `Source/WTF/wtf/PlatformRegisters.h` | Avoid the native ucontext header. | The header is unavailable. |
| `Source/WTF/wtf/RandomDevice.cpp` | Use `getentropy` in chunks of at most 256 bytes. | WASI has no `/dev/urandom` path. |
| `Source/WTF/wtf/RawHex.h` | Include WASI's distinct 32-bit integer overloads. | The integer overload set is incomplete for the WASI ABI. |
| `Source/WTF/wtf/StackBounds.cpp` | Read wasm-ld's shadow-stack bound symbols. | Native pthread stack discovery cannot find the wasm shadow stack. |
| `Source/WTF/wtf/dtoa/utils.h` | Recognize wasm's correct double operations. | double-conversion rejects the unrecognized architecture at compile time. |
| `Source/bmalloc/libpas/src/libpas/pas_lock.h` | Accept WASI in the lock platform selection. | The header rejects this target even though bmalloc is disabled. |
| `Source/cmake/OptionsJSCOnly.cmake` | Disable native API tests for WASI. | The cross-build includes unsupported test targets. |
| `Source/cmake/WebKitCommon.cmake` | Recognize CMake's WASI system name. | Configure rejects the OS. |

`jsc/wasi-jsc.cmake`, `jsc/configure.sh`, and `jsc/shim/wasi-compat.{h,c}` plus `madvise.c` are our **Port** configuration and glue, not edits to upstream source. They select the C-loop interpreter, system malloc, single-thread GC, and disabled JIT/Wasm tiers; supply temporary-file helpers and inert signal/scheduling declarations; and link the WASI support library. Without them the target cannot configure or link. `jsc/finalize.sh` runs Binaryen's `--spill-pointers`, without which conservative GC misses references in wasm locals. See [the JSC notes](jsc-build.md).

### WebKit module import slots

Files `Source/JavaScriptCore/runtime/JSModuleEnvironment.{h,cpp}` in `jsc/webkit-wasi.patch`. Class **Upstream bug**.

Allocate the module record, import count, and each import slot at a full variable-slot stride. Zero the whole import slot before clearing its pointer. Without this, pointer-sized slots on 32-bit targets overlap when addressed through `importSlotScopeOffset` as JSValue-sized variables. An import can resolve to another imported module's binding. Clearing only the pointer also leaves the rest of a JSValue load uninitialized.

The mismatch concerns pointer width and slot addressing, not a missing WASI API. That is why this is an upstream bug. The installed native Bun 1.4.2 uses 64-bit pointers and passes `tests/fixtures/engine-esm-imports`; it cannot exercise the width mismatch. A native 32-bit WebKit build has not been run. The same slot-size relationship makes that configuration suspect, but this ledger does not claim a native 32-bit reproduction. The ready-to-file report in the owner's upstream list records that limit.

### WebKit non-JIT declarations

Files `Source/JavaScriptCore/dfg/DFGAbstractHeap.h`, `Source/JavaScriptCore/runtime/JSModuleLoader.cpp`, and `Source/JavaScriptCore/runtime/VM.cpp` in `jsc/webkit-wasi.patch`. Class **Upstream bug**.

Move `AbstractHeapKind` outside the DFG-only guard because `DOMJIT::Effect` uses it without DFG. Include `<wtf/Scope.h>` in the two translation units that use its helpers. Without these changes the fork's C-loop configuration fails to compile.

This is a judgment call. The build failures are in a non-JIT configuration and do not depend on WASI syscalls or wasm pointer size. They are upstream configuration bugs, although bun-wasm is what needs that configuration. Running the installed native Bun 1.4.2 cannot test missing compile-time declarations. Its default build does not exercise this configuration. A fresh native C-loop build has not been attempted. The owner's ready-to-file report states the source evidence and the unrun native build check separately.

### libc

`third_party/libc` is libc **0.2.186**, selected by `[patch.crates-io]`. Class **Port**.

Only two source files differ from the published crate. `src/wasi/mod.rs` adds the unused POSIX fields to `rusage`, exposes the existing p2 socket definitions on p1, and exports `posix_compat`. New `src/wasi/posix_compat.rs` declares missing mmap, signal, process, spawn, terminal, resource, scheduling, and socket APIs and constants. `bunwasm-posix` supplies absent symbols. Without this layer Bun's POSIX-oriented crates fail to compile or link for wasip1. The compatibility module reuses p2's existing `MSG_NOSIGNAL` rather than exporting a second ambiguous definition, and imports its types through the parent module without a redundant prelude import. These declarations describe bun-wasm's shim contract; they do not establish that upstream libc has the wrong WASI ABI.

The vendored package omits upstream tests and Cargo's `.cargo_vcs_info.json`. Other retained source and build files match the published 0.2.186 crate.

### QuickJS

`third_party/rquickjs-sys` is rquickjs-sys **0.13.0**, with its bundled QuickJS-ng. Every change below has class **Host feature**.

| File and area | Change | What breaks without it |
| --- | --- | --- |
| `quickjs/quickjs.c`, parser call locations | Original adapter records the callee, property, or constructor position in UTF-16 units after parsing arguments. | Stack frames and source maps point to QuickJS's argument position instead of Bun/JSC's call position. This is a compatibility policy, not an ECMAScript violation by QuickJS. |
| `quickjs/quickjs.c`, `JS_bunwasm_OwnKeysInOrder` | Return ordinary-object keys in JSC's inspection order, with integer keys sorted and symbols interleaved by insertion. | Bun-compatible console inspection cannot reproduce that order through `Reflect.ownKeys`. |
| `quickjs/quickjs.c`, `JS_bunwasm_IteratorEntries` | Snapshot remaining Map/Set iterator entries without advancing the iterator. | Console inspection either lacks the entries or consumes the user's iterator. |
| `quickjs/quickjs.c`, async context | Store and trace a context value, capture it in promise reactions, restore it for jobs, and expose get/set functions. | QuickJS `AsyncLocalStorage` loses its store across promise and await boundaries. The original engine has no obligation to implement Node's API. |
| `build.rs` | Add rerun tracking for `quickjs` and `quickjs.bind.h`. | Local C changes can leave Cargo using a stale engine until another input invalidates it. This hook supports our fork. |

The four parser call-location assignments use a cursor owned by `JSParseState` to
count UTF-16 code units from the selected token's saved line start. The
existing parser initializer zeros it. A changed line or backwards token resets
it; monotonic positions on one line scan each prefix byte once with the bundled
bounded UTF-8 decoder. Astral code points count two units, BMP characters and TAB
one. Explicit rewinds may rescan a prefix. There is no filename/global cache,
source-line allocation or transfer, lexer-wide coordinate change, or token
selection change. Source-location emission, maps, CallSites and the host numeric
stack query retain their existing roles. Genuine inspection still receives full
source lines. A multiline string or template advances the scanner beyond the
token's starting line. The call-column cursor uses `JSToken.line_start`, and
`js_parse_get_pos` saves that origin so the existing seek can retokenize the
same literal without assigning its final scanner line to its start. This is
private coordinate bookkeeping, not a lexer line-policy rewrite.

`node-stack-position.test.ts` compiles the actual extracted assignments, cursor,
initializer and bundled decoder into a small C probe. It also extracts the real
lexer, string/template/regexp scanners, private token/state structs and
get-position/seek functions. Small allocation/value sinks support only the tested
syntax; they do not stand in for an engine acceptance run. Actual tokenization
checks multiline LF/CRLF/bareCR literals and repeated seeks, including unchanged
following-token and scanner state. It covers state resets,
independent parsers, line changes, rewinds, Unicode widths and bounded work on a
large minified line. This is not a complete engine build. The shared
`stack-source-position` fixture checks raw and formatted constructor, direct,
identifier and property-call positions against JavaScript UTF-16 indexing and
keeps its mapped TypeScript assertion. Standard Node's raw constructor position
uses `new`; the existing JS regex adjustment supplies the constructor position.
Corrected native and browser guest execution remain separate acceptance gates.

No existing binding source or C header is modified. Our Rust engine declares the added functions. The vendored tree keeps Linux x86_64 and wasm32-wasip1 bindings and the C files needed by the library, dropping other targets, shell programs, tests, build tooling, and package metadata. It adds the license copy. These packaging choices do not change retained upstream implementations. Every other retained source file matches the published crate.

### ICU

`jsc/build-icu.sh` builds ICU **78.3**. Class **Port** for each of the following changes.

The script copies `source/config/mh-linux` to `mh-unknown` in the wasm source tree and clears `GENCCODE_ASSEMBLY` there. Without this build-time rewrite ICU has no usable WASI platform makefile and attempts unsupported native assembly output. There are no other local ICU source edits.

The script also filters the embedded data to root and English locales and removes converters, transliterators, and Unicode names. This is a data modification, not a C++ source patch. Without filtering the binary carries substantially more locale data against the 512 MiB wasm limit. Other locales fall back to root. Flags disable mmap, dynamic loading, and native timezone globals. These are port configuration decisions.

### Nested Bun dependencies

`scripts/sync-bun.sh` fetches Bun's pinned `oven-sh/lol-html` and `sru-systems/rust-argon2`. There are no bun-wasm edits to lol-html.

It applies Bun's own `patches/rust-argon2/legacy-low-memory.patch` to rust-argon2's `src/common.rs` and `src/context.rs`. Class **Host feature**. This inherited Bun extension accepts nonzero memory costs below `8 * lanes` and pads allocated memory, so hashes produced by Bun's legacy low-memory behavior can still verify. Without it those hashes are rejected by the dependency. This is Bun's existing application policy, not a new wasm fix or a bug in rust-argon2. The patch also updates the dependency's tests.

Bun's compiler-free `scripts/build.ts --mode=codegen --profile=debug --buildDir=build/debug --configure-only` at revision `9510e74152073d850a18758ca41114d8f214ffa6` generates its normal Rust build options and byte-class tables without selecting a native compiler, downloading SDKs, or writing a host linker override. Selecting this existing upstream mode in `sync-bun.sh` is **Port** build configuration; the upstream codegen implementation is unchanged. No build script rewrites Bun Rust source beyond the exported patch series. `scripts/wasify.py` is an editing helper, not an invoked build transformation. Its exported edits belong to the patch series above.

### Copied and generated Bun source

`crates/bunwasm-glue/src/bun_native.rs` copies the pinned Bun file `src/sema/standalone/native.rs`. Class **Port**. Its only implementation changes supply base64 length, encode, strict decode, and lenient decode functions and a working `compress2` backed by `miniz_oxide`. The standalone parser intentionally leaves these as stubs. Without replacements wasm bundling paths that need base64 or compression fail. This does not repair the native Bun implementations, which link their real libraries.

All Bun paths in the following sections refer to `oven-sh/bun` at `9510e74152073d850a18758ca41114d8f214ffa6`, the pin above. This includes Node implementations carried in Bun's tree. Bun's original MIT source and its inherited Node and better-sqlite3 code retain their respective upstream provenance.

For direct Node ports, the historical import revision is **not recorded** in the source headers or introducing commit `45671e47b114b16d5953d3ebecee1fbebf2678b5`. The audit compares them with [`nodejs/node` v22.20.0, `caa20e28dc1f21a97f7b2a7134973fd6435b65f0`](https://github.com/nodejs/node/tree/caa20e28dc1f21a97f7b2a7134973fd6435b65f0). That is a reproducible comparison revision, not a claim about the original import. Recognizable adapted fragments are included even when their headers do not declare a port.

### Build command

`crates/bunwasm-build/src/lib.rs`. Class **Port**. Upstream `src/runtime/cli/build_command.rs` and build-option definitions in `src/runtime/cli/Arguments.rs` at the Bun pin.

Retain the option setup, `BundleV2::generate_from_cli` flow, output writing, and summary formatting. Replace the JSC command context with `BuildArgs` and returned `BuildOutput` values. Printing and process exit belong to the caller. Omit native executable compilation, bytecode, app mode, server components, check/watch modes, macros, and plugins. This extraction lets WASI call the real bundler without linking Bun's JSC runtime. The local CLI parsers around it are adapters, not copies of the whole upstream argument parser.

### Bake graph adaptations

`crates/bunwasm-build/src/dev_server/facade.rs`, `crates/bunwasm-build/src/dev_server/graph.rs`, and `crates/bunwasm-build/src/dev_server/finalize.rs`. Class **Port**. Upstream `src/runtime/bake/DevServer.rs`, `src/runtime/bake/dev_server/mod.rs`, and `src/runtime/bake/dev_server/source_map_store.rs` at the Bun pin.

The facade retains graph context and result structures, trace-bit handling, and CSS accumulation. The graph owner adapts bundle extraction, source-map entry shapes, route indices, and the HMR runtime accessor. Finalization translates the host-independent part of `DevServer::finalize_bundle`, including receiving emitted JS/CSS/HTML and updating import edges. These are adapted implementations, not merely original wrappers around unchanged graph modules.

Replace the native server's locks, watchers, route machinery, and scheduling with single-thread state, host notifications, and synchronous output. Keep the frontend bundling path without native server-component execution. `dev_server/mod.rs` and `hooks.rs` wire this state into BundleV2. `cache.rs` adds bun-wasm's dependency-cache format. Those host adapters and the cache implementation are original code.

The incremental graph, packed map, and serialized-failure implementations are compiled directly through `#[path]` from `src/runtime/bake/dev_server/{incremental_graph,packed_map,serialized_failure}.rs`. They are unchanged upstream modules, not additional copied forks.

### Generated bake clients

`crates/bunwasm-build/generated/bake.client.js` and `crates/bunwasm-build/generated/bake.error.js`. Class **Port**. Upstream `src/codegen/bake-codegen.ts` generates these from `src/runtime/bake/hmr-runtime-client.ts`, `src/runtime/bake/hmr-runtime-error.ts`, and their imported client/runtime modules at the Bun pin.

`scripts/generate-bake.sh` runs that generator and copies the resulting bundles without a local source rewrite. They supply Bun's HMR protocol, React refresh integration, and browser error overlay to the WASI dev server. The script is our adapter. The generated JavaScript is upstream code, and `--check` compares both embedded files with fresh generator output.

### Transpiler source-map collector

`crates/bunwasm-transpiler/src/lib.rs`, `ChunkCollector` and its `OnSourceMapChunk` implementation. Class **Port**. Upstream `src/runtime/cli/pm_diff_normalize.rs` at the Bun pin.

Retain the small callback that stores the emitted `bun_sourcemap::Chunk` in an `Option`. The local caller converts its buffer into the returned mappings string. This supplies source maps without the native runtime. The surrounding arena lifecycle, public transpile API, parser module-kind reporting, diagnostic conversion, and await-hook control are local adapters to Bun's parse/print APIs. Module classification uses the pinned parser's export kind, syntax flags and live static import records, rather than searching printed strings. Syntax-free scripts retain package and filename classification, and data loaders report their generated ESM format. `node_fs.js` vectored writes and `natives.rs` counted `write`/`pwrite` calls are original adapters over the host descriptor ABI; no Node implementation is copied. The native vectored operation accumulates complete chunks, returns progress on a short write or a later error, and leaves positioned-write cursors unchanged. Printed CommonJS factories receive Bun's sixth per-module import-meta argument when present; ordinary factories retain five arguments. The parser's real `import.meta` flag takes precedence over `require` and `__dirname` signals when choosing module grammar. They do not copy `src/runtime/api/JSTranspiler.rs` as an implementation.

### Bun console formatter

`crates/bunwasm-runtime/src/js/inspect.js`, the Bun formatting factory. Class **Port**. Upstream `src/jsc/ConsoleObject.rs`, `src/jsc/VirtualMachine.rs` (`print_error_instance_body`), and `src/jsc/bindings/bindings.cpp` (`JSC__JSValue__forEachPropertyImpl` and `JSC__JSValue__forEachPropertyOrdered`) at the Bun pin.

Translate Rust and C++ formatting into JavaScript, retaining the estimated-line-length accounting, type-specific rendering, error frames, and property order. Replace direct JSC operations with intrinsic brand checks and host inspection calls. This preserves Bun's console and `Bun.inspect` output across QuickJS, JSC, and the browser engine without the native console bindings. `console.js` routes output and manages groups, counters, and timers using this formatter. It is an original adapter.

### Node inspection

`crates/bunwasm-runtime/src/js/inspect.js`, `createNodeInspect`. Class **Port**. Upstream `src/js/internal/util/inspect.js` at the Bun pin, itself Node's MIT-licensed inspection implementation.

Retain substantial inspection and format logic, including layout, strings, containers, option handling, and substitution formatting. Replace primordials, Bun intrinsics, internal imports, and native preview helpers with captured ordinary intrinsics, JavaScript emulation, and the local engine hooks. Package the implementation as a factory with `nodeInspect`, `nodeFormat`, and `nodeFormatWithOptions` exports. This makes `node:util` inspection available outside Bun's internal module system. It is distinct from the Bun console formatter in the same file.

### Inspection host hooks

`crates/bunwasm-runtime/src/js/inspect.js`, host integration around both formatters. Class **Host feature**. These are original bun-wasm additions around the Bun sources cited above, not another copied upstream file.

Read promise state/results, proxy targets, namespace brands, ordered keys, and remaining iterator entries through `internal` hooks. Use source-line lookup for error display. These hooks let an engine host expose information ordinary JavaScript cannot inspect reliably or without consuming an iterator. The QuickJS implementations are classified separately in the vendored-engine section.

### Node path

`vendor/bun/src/node_path/lib.rs`, Bun upstream revision
`9510e74152073d850a18758ca41114d8f214ffa6`. The path sources are unchanged in
the measured WASI checkout `5e0baa66516f3af00b008cdf1521c681317741e8`.
Class **Port**. The existing `bun_node_path` crate is a direct dependency, with no
source changes. Its POSIX and Windows basename,
dirname, extname, isAbsolute, normalize, join, and parse algorithms run on
`u16` slices. These are the same algorithms Bun's runtime and toolchain use.
The previous partial Node POSIX implementation in `src/js/path.js` is removed.

`crates/bunwasm-runtime/src/node_path.rs` and `src/js/path.ts` are **Host feature**
original adapters. Little-endian UTF-16 buffers preserve JavaScript code units,
including lone surrogates and U+FEFF. JavaScript validates and converts arguments
before native calls. The adapter implements POSIX resolve, relative, format, namespace
conversion, and `_makeLong` over the native lexical operations and guest
`process.cwd()`. Bun's native resolve and relative functions read a process-wide
filesystem singleton, so calling them directly would use the toolchain's cwd
instead of the current guest cwd. The adapter does not initialize or change
that shared state.

`scripts/generate-node-path.ts` extracts Bun's Windows resolver, tail normalizer,
and six private helpers from the same upstream file. Class **Port**. It replaces the
two cwd reads with a supplied guest cwd slice and specializes the tail normalizer
to Windows. Bun's device selection, separator handling, tail normalization and
output writes remain unchanged. The generated upstream functions retain their
original control flow. Dependency imports come through the authored adapter so
Cargo dependency analysis sees the crates used by generated source. The original
host adapter passes validated UTF-16 paths
and the current guest cwd to this resolver. It replaces the previous handwritten
Windows resolution algorithm, which could create a false UNC root by joining
cwd `/` and a relative tail before normalization.

The generator also extracts each relative function's computation after its
resolution preamble. It specializes `T` to `u16` and accepts resolved input slices
instead of reading cwd. Bun's comparisons, separator scans, UNC rules, and output
writes remain unchanged. The generator rejects an unexpected source shape or
residual cwd dependency. Argument traversal and suffix-before-path validation adapt
`src/runtime/node/path.rs` at the same revision. POSIX resolution stops checking
arguments at an absolute path; Windows resolution validates every argument.
`matchesGlob` uses the existing Bun glob native and normalizes
Windows separators, matching `src/js/node/path.ts` at the same revision.

### Node Buffer fragments

`crates/bunwasm-runtime/src/js/buffer.js`. Class **Port**. Comparison sources are Node `lib/buffer.js` at the Node comparison revision, plus Bun `src/js/builtins/JSBufferConstructor.ts` and `src/node-fallbacks/buffer.js` at the Bun pin. The direct Node import revision is not recorded.

Retain recognizable Buffer constructor dispatch, `fromObject` array-like handling, and concatenation fragments. Adapt the FastBuffer pattern to locally allocated `Uint8Array` storage without Node's native binding, unsafe allocator, or pool. Local codecs, `DataView` numeric access, validation helpers, and factory wiring provide the remaining implementation. This is a mixed file with adapted routines, not an unmodified copy of Node's entire Buffer module.

### Node event emitter

`crates/bunwasm-runtime/src/js/events.js`. Class **Port**. Comparison sources are Node `lib/events.js` at the Node comparison revision and Bun `src/js/node/events.ts` at the Bun pin. The direct Node import revision is not recorded.

Retain listener storage conventions, once-wrapper state, listener removal, and remove-all behavior. Replace primordials, internal validators, and native async-resource or EventTarget integration with local validation and runtime scheduling. The module also supplies local promise and async-iterator helpers. These changes provide Node-style listener semantics on the guest event loop without native async hooks.

The listener-publication hook is a separate **Host feature**, an **original adapter**, not copied
from Node or Bun. It runs immediately after listener storage mutates and before user removal
observers, publishing this host's signal disposition synchronously. It covers prototype calls,
once wrappers, removal, remove-all and reentrant observers without replacing the retained
EventEmitter bookkeeping or adding native async hooks. Its process/stdout consumers are original
host adapters described under [Browser process service](#browser-process-service).

### Node utility fragments

`crates/bunwasm-runtime/src/js/util.js`. Class **Port**. Upstream Node `lib/internal/util/parse_args/{parse_args,utils}.js`, `lib/internal/util/comparisons.js`, `lib/internal/util.js`, and `lib/util.js` at the Node comparison revision. Also compare Bun `src/js/node/util.ts` and inspection tables in `src/js/internal/util/inspect.js` at the Bun pin. The direct Node import revision is not recorded.

Adapt parse-argument tokenization, own-property option lookup, short-option groups, strict validation, defaults, and negative options. Replace internal errors and primordials with local helpers and Bun's messages and token names. Retain comparison helper structure and memo conventions, inheritance and promisification fragments, and inspection option/color/style tables. Replace native type checks with intrinsic brand checks and engine hooks. Formatting delegates to the separate inspection port. Bun's deep-equality variant and the surrounding module wiring are local implementations, not copies of Node's whole utility module.

### Node assertions

`crates/bunwasm-runtime/src/js/assert.js`. Class **Port**. Upstream `src/js/node/assert.ts` and `src/js/internal/assert/assertion_error.ts` at the Bun pin, which carry Node assertion code.

Retain assertion dispatch, expected-exception matching, async rejection helpers, readable operator messages, and assertion-error formatting conventions. Replace internal imports, native diff helpers, and primordials with the local utility inspector, equality functions, and a JavaScript diff renderer. Source-expression recovery is omitted, so `ok(false)` reports `false == true`. This runs assertions without Bun's internal bindings. The adapted helpers are separate from the locally written diff implementation.

### Bun SQLite

`crates/bunwasm-runtime/src/js/bun_sqlite.js`. Class **Port**. Upstream `src/js/bun/sqlite.ts` and the behavior implemented by `src/jsc/bindings/sqlite/JSSQLStatement.cpp` at the Bun pin.

Adapt Database/Statement behavior, constants, named-parameter handling, strict mode, query caching, and transaction wrappers. Replace `$cpp` calls and JSC statement objects with numeric handles and `native.sqlite` operations implemented in Rust in `crates/bunwasm-runtime/src/sqlite.rs`. JavaScript shapes values and rows while Rust binds and steps the unmodified SQLite library. This keeps SQLite usable without Bun's C++ engine bindings. The Rust ABI adapter is original code, not a copy of `JSSQLStatement.cpp`.

The transaction controller and wrapper retain code Bun explicitly attributes to Joshua Wise's better-sqlite3 `lib/methods/transaction.js`. The retained upstream revision is Bun's pin. A separate better-sqlite3 import revision is not recorded in that section. Keep BEGIN/COMMIT, nested savepoints, rollback, and the four transaction modes, replacing statement ownership/preparation with the local native-handle model. This is inherited copied implementation, not an original transaction adapter.

### QuickJS string boundary

Class **Host feature**. Original adapter using QuickJS-ng through rquickjs-sys 0.13.0.
Retain the valid UTF-8 fast path. If QuickJS returns a string containing lone UTF-16
surrogates, read its UTF-16 units through `JS_ToCStringLenUTF16`, replace unpaired units
with Rust's `String::from_utf16_lossy` and release the QuickJS buffer. This prevents
native UTF-8 consumers from receiving `undefined` for a valid JavaScript string.
No upstream implementation is copied or modified.

### Bun ArrayBufferSink

Class **Port**. Upstream `src/runtime/webcore/ArrayBufferSink.rs`,
`src/runtime/webcore/streams.rs` and `src/runtime/webcore/Sink.rs` at Bun
`9510e74152073d850a18758ca41114d8f214ffa6`.

Translate the byte ownership, streaming flush, repeated end, restart and closed-sink behavior
to JavaScript typed arrays. Preserve the start option parser's own-property check, strict
boolean modes, numeric watermark detection and getter ordering before the live-sink check.
The closed-sink error text comes from `Sink.rs`.

The upstream module depends on `bun_jsc`, so it cannot be imported as an independent Rust
crate. Engine-owned buffers let every engine reclaim abandoned sinks without a new native
handle table or finalizer interface. String writes use the existing Rust UTF-8 encoder.
The watermark remains an allocation hint and causes no eager reservation in this adapter.
The callable constructor and private JavaScript storage are original binding adapters.
Detached backing stores produce an owned empty chunk before view bounds are read or a new view is constructed. Capture ArrayBuffer, SharedArrayBuffer, TypedArray and DataView intrinsic getters to extract the real backing buffer and
bounds before copying. Own properties and accessors cannot replace those internal slots.
This byte-view extraction is also an original binding adapter.
The unsupported GC-tuning member is absent from `Bun.unsafe`, so the upstream harness's
capability check can run byte-content tests without requesting unavailable GC controls.

### Host GC hook

Class **Host feature**. Original host adapter. Capture an exposed host collector before
installing guest globals. Bun's `test/harness.ts` at revision
`9510e74152073d850a18758ca41114d8f214ffa6` replaces global `gc` with a call to `Bun.gc`;
looking up that guest wrapper from the host hook recurses. Hosts without an exposed collector
still cannot force collection. No upstream implementation is copied.

### Bun cookies

`crates/bunwasm-runtime/src/js/cookie.js`. Class **Port**. Upstream `src/jsc/bindings/{Cookie,CookieMap}.{cpp,h}` and `src/jsc/bindings/webcore/{JSCookie,JSCookieMap}.cpp` at the Bun pin.

Translate cookie parsing, attribute validation, serialization, CookieMap behavior, and binding coercions into JavaScript. Replace native objects with WeakMap-backed state, use local string/date operations, and route inspection through Bun.inspect. These changes preserve the API without JSC host classes. This is a translated port even though it shares little literal source text with C++.

### Node string decoder

`crates/bunwasm-runtime/src/js/string_decoder.js`. Class **Port**. Upstream Node `src/string_decoder.cc` at the Node comparison revision. The import revision is not recorded.

Translate the buffered/missing-byte state machine into JavaScript using a four-byte `lastChar`, `_buffered`, and `_missing`. Preserve UTF-8 continuation handling, UTF-16 surrogate tails, base64 groups, and flush behavior. Replace native buffers and binding calls with the local Buffer factory, and expose the StringDecoder methods and state getters. This handles split characters without Node's native decoder.

### Bun test diff formatting

`crates/bunwasm-runtime/src/js/bun_test.js`, pretty-value and diff-formatting helpers. Class **Port**. Upstream `src/runtime/test_runner/pretty_format.rs` and `src/runtime/test_runner/diff/printDiff.rs` at the Bun pin.

Translate the colorless formatting path, sorted keys, expected/received sections, context chunking, line prefixes, and agent-mode thresholds to JavaScript. Replace Bun's tuned Myers line differ with a local common-prefix/suffix trim and LCS implementation for small diffs, with a bounded large-diff path. This reproduces useful test diagnostics without the native test runner. Discovery, scopes, matchers, mock tracking, scheduling, and snapshot storage in the rest of the file are local implementations that follow Bun's observable contract.

### Node URL helpers

`crates/bunwasm-runtime/src/js/node_url.js`. Class **Port**. Upstream `src/js/internal/url.ts` (`urlToHttpOptions`) and `src/js/node/url.ts` (legacy Url fields and format fragments) at the Bun pin. Related code also exists in `src/node-fallbacks/url.js`.

Retain HTTP option extraction, IPv6 hostname handling, auth decoding, legacy field initialization, and format escaping. Replace native URL machinery and internal validators with the local WHATWG URL implementation and error helpers. File-URL conversion and the simplified legacy parse/resolve wrapper are local code. This adapts the copied helpers without importing Bun's native URL binding.

### HTTP status tables

`crates/bunwasm-runtime/src/js/builtins.js` (`STATUS_CODES`) and `crates/bunwasm-runtime/src/js/net.js` (`STATUS_TEXT`). Class **Port** for packaging shared HTTP data. Comparison source `src/js/internal/http.ts` at the Bun pin.

The builtins module retains the status-code/reason table. The network module keeps a smaller reason-phrase table for response output. The callable Node `Stream` constructor and descriptor vectored writes are original adapters, not copied Node implementations. These are standard HTTP values rather than a copied server implementation. Networking, streams, request dispatch, and host transport around the tables are original bun-wasm adapters.

### Temporal

`third_party/temporal/entry.js`, `package.json`, and `bun.lock` pin `@js-temporal/polyfill` **0.5.1** and **jsbi 4.3.2**. Class **Host feature** for packaging the fallback.

`scripts/vendor-temporal.py` bundles the unmodified packages, minifies them, and wraps the CommonJS output as a factory in `crates/bunwasm-runtime/src/js/temporal.js`. Without the wrapper our engine cannot load the fallback used for Bun's TOML date values. There are no local changes to either dependency's source. The entry, lockfile, and copied licenses record its provenance.

## Port bugs fixed in bun-wasm's own code

### Zero-length stdin reads waited for EOF

`crates/bunwasm-runtime/src/natives.rs`, native `read` callback. A zero-length stdin read called `std::io::stdin().read` with an empty buffer. Rust's buffered stdin reader fills its internal buffer when empty, causing an 8 KiB WASI read that waits for input or EOF. `fs.readSync(0, new Uint8Array(0), 0, 0, null)` therefore hung on an open pipe. Native Bun 1.4.2 returns `0` immediately.

Return an empty byte result for fd 0 before entering buffered stdin when the requested buffer is empty. Other fds use unbuffered `File::read` after lookup in our fd table, so they do not have this buffered-stdin cause. Their error and seek paths are preserved. Callback `fs.read` and promise `FileHandle.read` delegate to `readSync`, which calls this native. `readv` and `readvSync` are not implemented. Full-stream `readStdin` intentionally reads until EOF and is a different operation.

QuickJS, JSC, and the browser-host engine install the same native table, so the fix applies to all three. No Bun or third-party source changes for this fix. The fixture `tests/fixtures/fs-empty-read` covers empty and nonempty destination buffers with zero requested length, options, regular files, invalid descriptors, callbacks, and promises. `tests/test-empty-stdin.py` holds a pipe open until the guest exits and kills and reaps it on timeout. Closing the pipe as test input would conceal the defect.

The normal `scripts/test.sh` runner uses the open-pipe driver for this fixture. Reproduce under wasmtime with `source env.sh && python3 tests/test-empty-stdin.py`. The same test accepts `--engine native`, `--engine jsc`, and `--engine browser`; browser runs the host-engine wasm through Node's V8 and WASI host. This is an engine-host regression, not a browser UI test.

## Audit method

The inventory comes from `patches/bun/*.patch` and tracked files under `crates/`, `web/`, `sandbox/`, `scripts/`, `jsc/`, `site/`, and `third_party/`. The copied-source pass reads provenance headers, license notices, declared translations, generated-source inputs, and source-write operations. It also compares nontrivial implementation lines and token sequences against Bun's sources, then checks candidates against the exact Bun pin with `git show <pin>:<path>`. Direct Node comparisons use the exact reference revision above. Literal matching alone misses translated ports such as cookies, console formatting, and string decoding.

The sweep includes browser WASI/FS/network/engine bridges, sandbox cache/editor wiring, script runners, JSC FFI declarations and C++ helpers, and build-time shims. These are original adapters, configuration, or API declarations except for the entries explicitly listed above. Shared calendar names, public field layouts, and ordinary API-call boilerplate do not establish copied implementations. For example, the PerformanceEntry field assignments in `web.js` match a public data shape, and the JSC loader callbacks use the engine's required signatures. They are not classified as upstream forks on that basis.

The inventory and marker search can be repeated from the repository root. Marker hits are review candidates, not an automatic proof of copying.

```sh
git ls-files crates web sandbox scripts jsc site third_party
rg -n -i --max-columns 240 'copyright|license|ported|port of|adapted|copied|derived|based on' crates web sandbox scripts jsc site
```

Retained libc and rquickjs-sys files were compared byte-for-byte with the matching published crates in Cargo's registry. The `vendor/bun` working tree must be clean after applying all ten commits. There are no additional unexported Bun source modifications in the audited checkout.

SQLite is supplied by the unmodified `libsqlite3-sys` crate. `.cargo/config.toml` sets its documented compile flags to match Bun where possible and disable unsupported WASI facilities; it does not rewrite the amalgamation. No additional third-party source rewrites were found in crate build scripts. Test fixture npm packages are source inputs for compatibility tests, not runtime forks.

## Bun generated builtins

Class **Port**. Upstream Bun source revision `9510e74152073d850a18758ca41114d8f214ffa6`, generated by `src/codegen/bundle-modules.ts`. The source modules are `src/js/internal/freelist.ts`, `src/js/node/querystring.ts`, and `src/js/node/punycode.ts`. The module-name table comes from the generated internal-module registry and `src/jsc/modules/NativeModuleList.h`. Native-hook identities come from `GeneratedJS2Native.h`. Error-code ordering comes from `src/jsc/bindings/ErrorCode.ts`.

The numbered JavaScript files in `crates/bunwasm-runtime/generated/builtins/` retain Bun's generated implementations. The local generator changes intrinsic identifiers, intrinsic property calls, private property names, and the module export marker. It preserves the module's algorithms. The registry, binding names, and catalog are derived upstream data, rather than handwritten runtime implementations. `scripts/generate-bun-builtins.sh --check` reproduces every generated file. Bun's license is retained alongside the generated sources.

## Builtin loader adapter

Class **Host feature**. `scripts/generate-bun-builtins.mjs`, its shell runner, the selection manifest, and `crates/bunwasm-runtime/src/js/bun_builtins.js` are original adapters. `src/js/bun_builtin_globals.ts` is the original bootstrap capture of intrinsic constructors, before application code can replace public globals. They call Bun's codegen and consume its generated module protocol. They do not copy the codegen implementation. Rust source lookup and Engine natives are original bun-wasm glue. The loader uses lazy factories, isolated caches, explicit unsupported errors, and the existing builtin implementations for dependencies not switched yet. [bun-builtins.md](bun-builtins.md) records its limits and hook status.


## WebCrypto backend

`crates/bunwasm-runtime/src/crypto.rs` links RustCrypto primitives and its maintained JWK,
PKCS#8 and SPKI parsers. Cargo.lock pins the dependency revisions. Bun's BoringSSL pin `41bf9b59c2ebf277a7aa427e1ecad5cc80dd4d4f` handles RSA signing,
verification and OAEP encryption and decryption through the original `crates/bunwasm-crypto-sys/c/rsa.c` adapter.
BoringSSL also owns RSA key generation, component validation and PKCS#1 parsing. The
RustCrypto RSA dependency is excluded because it documents RUSTSEC-2023-0071. The maintained
RustCrypto PKCS#8 and SPKI parsers handle the outer key-format envelopes.
`scripts/sync-crypto.sh` downloads the unmodified source. `third_party/licenses/boringssl-LICENSE`
is the unmodified LICENSE from that pin. The crypto placeholders in `crates/bunwasm-glue/src/extra.rs` are removed so Bun and this
adapter use BoringSSL's real allocator, stack and X.509 interfaces with their correct ABI.
The three SSL session placeholders remain because TLS sessions are outside this adapter. The build disables assembly,
threads and socket BIOs on WASI, as in the earlier successful runtime spike.

The original request adapter
and `src/js/crypto.js` connect them to every Engine through the existing data-native bridge.
Bun's WebCrypto implementation calls JSC and native C++ bindings, so it cannot run as an
engine-independent builtin yet.

The `gcm` helper adapts `aes-gcm` 0.10.3 `src/lib.rs`, `init_ctr`, `compute_tag`, and its
`AeadInPlace` implementation from RustCrypto/AEADs. WebCrypto accepts runtime nonce lengths
and 32-bit and 64-bit tags, while that crate requires a type-level nonce length and tags of at
least 96 bits. The adapter uses the same RustCrypto AES, CTR32 and GHASH implementations,
authenticates before decryption, and compares tags with `subtle::ConstantTimeEq`. Its MIT
license is retained in `third_party/licenses/aes-gcm-MIT`. This is a port, not an upstream bug.

`scripts/generate-crypto-vectors.mjs` and both crypto fixture directories are original test
adapters. Native Node generates signatures, key formats, ciphertext and derived bytes for
comparison with wasm. No upstream test implementation is copied.
## Generated-function parser locations

The generated-function adapter now uses original import-keyword byte positions
from Bun's full parser, then converts them to UTF-16 offsets in each original
constructor argument. It keeps comments, templates, property names, regex literals
and caller strings intact. Native constructors validate the original arguments
before rewriting. A function literal accesses a fixed intrinsic-prototype helper,
so lexical globalThis bindings and with scopes cannot capture the callback.
Specifier conversion occurs once inside an async function and rejects Symbols.
This is original glue, with no package implementation copied.

| File | Classification | Upstream and local changes |
| --- | --- | --- |
| patches/bun/0010-wasm-expose-semantic-dynamic-import-locations-to-the.patch | Upstream patch | Reused unchanged from the semantic-import lane, Bun wasm commit cd95fa7a13b3f13be73e512b38ec111c1c228084. Exposes parser keyword positions and printer metadata. |
| crates/bunwasm-transpiler/src/lib.rs function_imports | Original adapter | Constructs the native function grammar around original argument ranges and translates parser offsets. |

Patch 0010 touches src/js_parser/lib.rs, src/js_parser/parse/parse_import_export.rs
and src/js_printer/lib.rs at upstream Bun revision
9510e74152073d850a18758ca41114d8f214ffa6. The parser collector records only real import
expressions and restores its previous thread-local state on unwind. The printer
metadata is consumed by the semantic-import lane; this adapter consumes only the
parser collector. The existing shared vendor checkout was read, never edited.


## Node crypto key adapters

`src/js/crypto_keys.js` is an original adapter, not copied Bun or Node code. It shares the
WebCrypto backend while providing synchronous Node operations, Writable signing objects,
PEM encoding, encrypted PKCS#8/PKCS#1/SEC1 formats and WebCrypto key conversions. BoringSSL's original PEM and PKCS#8 APIs perform key encryption and decryption in `crates/bunwasm-crypto-sys/c/rsa.c`. `src/crypto.rs` adds Node's PKCS#1 and SEC1
formats through the BoringSSL and RustCrypto parsers and converts ECDSA signatures between DER
and IEEE P1363. Bun's Node crypto builtin requires a native binding, so loading its generated
JavaScript alone cannot supply this behavior. The new fixture is original test code.

`scripts/generate-node-key-vectors.mjs` generates six native Node encrypted-key and signature
vectors for the original Node key fixture. Its synthetic keys and passphrase are test data.

The pinned cipher-name registry references BoringSSL's CFB and Blowfish entry points. The
Node build selects these objects in `crates/bunwasm-crypto-sys/build.rs` and compiles the unchanged `decrepit/cfb/cfb.cc` and `decrepit/blowfish/blowfish.cc`
from the same pin into its own Cargo output directory. The shared prebuilt archive remains
read-only. These are dependency build selections, not copied or patched implementations.

## Bun Console constructor

`crates/bunwasm-runtime/src/js/bun_console_constructor.js` is generated from
Bun's `src/js/builtins/ConsoleObject.ts`, function `createConsoleConstructor`,
at revision `9510e74152073d850a18758ca41114d8f214ffa6`. Bun attributes this
constructor to Node's `lib/internal/console/constructor.js` at
`d2c7c367741bdcb6f7f77f55ce95a745f0b29fef/lib/internal/console/constructor.js`.
The existing generated-builtins directory contains Bun's license.

`scripts/generate-bun-console.mjs` removes TypeScript and lowers dollar intrinsics
to a lexical adapter. It preserves the constructor body, including both overloads,
stream writes, method binding, per-instance state, inspect options, colors,
groups, timers, and tables. `--check` checks reproducibility against the pinned
source. This function is a Bun global-object builtin, outside its module registry.
Bun's `src/js/node/console.ts` only exports the global singleton, so switching
that module's factory cannot supply the missing constructor.

`src/js/console_constructor.js` is an original adapter. It supplies ordinary
JavaScript brand checks, uncurried calls, validation errors, and Bun's existing string-width API. Its public dependencies use the runtime's
builtin module registry. The ordinary polyfill loader compiles the generated
function on first access to `console.Console`. The global singleton keeps its
Bun formatter; new instances use Bun's Node Console and existing Node inspector.
`src/js/console.js` adds the lazy constructor and the global stdio properties.
The original `src/js/bun.js` adapter now derives `Bun.enableANSIColors` from
FORCE_COLOR, NO_COLOR, and stderr's TTY state. Bun's Console reads this flag
when automatic color mode encounters FORCE_COLOR; the old constant false
prevented forced colors on every engine.

The generated constructor also embeds Bun's
`src/js/internal/util/debuglog.ts` time formatter, with its default export
replaced by the constructor's lexical require. The formatter retains Bun's
Node v26.3.0 adaptation, including minute and hour output. No local formatter
approximates the upstream implementation.

The generator also routes the constructor's `Error.captureStackTrace` call to
an original adapter. JSC's bare stack strings omit the Trace name and message;
the adapter prepends them while preserving stack frames. Browser engines
without captureStackTrace use Error.stack. It leaves a native Node-style
header and a custom prepareStackTrace result intact. This supplies the Node
console contract without changing the engine's global Error constructor.

Bootstrap captures its default stack formatter identity for this adapter.
An installed user formatter stays authoritative; the runtime's own default
frame-only formatter still receives the Console Trace header.

### WebCrypto review corrections

The original host adapter captures SubtleCrypto and its key constructors before bootstrap
replaces globals. The browser engine exposes that same provider; QuickJS and wasm JSC use
the shared RustCrypto/BoringSSL adapter. Supported native cryptographic operations stay with the native provider.
SHA-1 JWK identifiers are HS1, RS1 and PS1. HMAC generation validates the required hash
before allocating key material. The ECDSA adapter left-pads short P-384 prehashes with zeros,
preserving the integer defined by ECDSA while meeting ecdsa 0.16.9's prehash input bound.
No upstream source was copied or changed for these corrections.

### Node key review corrections

Class **Host feature**. The original `crypto_host_keys.js` adapter retains the browser's
native provider and connects its asynchronous keys to synchronous Node key records. It
imports wasm keys into that provider before native operations. Matching native KeyObject
roundtrips retain their native CryptoKey. Secret conversion uses raw material instead of
JWK; RSA signatures reject unsupported padding before dispatch. No upstream implementation
was copied or changed for these corrections.
## Native crypto capabilities

Class **Host feature**. Original host adapters. `web/src/crypto-host.js` probes each native
AES algorithm with a valid 192-bit key. Only a confirmed unsupported 192-bit operation uses
the existing RustCrypto backend. Supported native operations retain their provider and keys.
Mixed wrapping uses an exportable native HMAC key as a raw byte container when a native
wrapping key must wrap a wasm AES-192 key. A separate native probe detects AES-KW JWK
alignment gaps; only those calls serialize and pad the JWK before native raw wrapping. The HMAC operation is never used. This preserves
native wrapping with non-extractable, wrap-only keys. `crypto-inputs.js` preserves the runtime's
2 GiB input boundary before native copies, including algorithm-dictionary buffer members.
No upstream cryptographic implementation is copied or changed.


## Directory cursors

Class **Host feature**. `crates/bunwasm-runtime/src/directory.rs` and the directory
APIs in `src/js/node_fs.js` and `web/src/engine-host.js` are original adapters. They implement Node's public
`opendir`, `opendirSync`, `fs.promises.opendir` and `Dir` contract without copying
an upstream implementation. Bun's `src/js/node/fs.ts` at pinned upstream revision
`9510e74152073d850a18758ca41114d8f214ffa6` was read as a reference. Its `Dir` eagerly
collects directory entries through native `fs.readdir`, so it cannot supply bounded
reads over this runtime's WASI directory handles.

Rust owns open `std::fs::ReadDir` cursors and recursive traversal. Each native read
returns at most `bufferSize` entries. Raw filename bytes cross the engine boundary
before JavaScript applies the requested encoding. JavaScript owns the async operation
queue, callback timing, Dirent construction, iteration and explicit disposal.
Closing drops the active native cursor and pending traversal paths. `FinalizationRegistry`
releases abandoned native IDs through an idempotent native release. Its unregister
token is separate from the owner, because the pinned QuickJS stores tokens strongly.
Runtime shutdown clears the remaining cursor table after user exit listeners, including when the host
retains the wasm instance. The browser engine also clears it in `EngineHost.exit`
before notifying the host. This covers `reallyExit`, abort, self-kill and fatal
errors that bypass exit listeners. The release is idempotent across both paths.
Native exits also clear the table before skipping engine teardown.
The public path representation stays separate from the lookup string, so Buffer paths remain Buffers in `Dir.path` and
`Dirent.parentPath`. The async queue keeps a refill operation active through its callback,
while an already-buffered read does not block synchronous work. The fixture is original
test code and runs against Node as a contract control.

Recursive traversal is breadth-first. Node's order can change with buffer size;
this adapter does not promise that order. Directory enumeration order is unspecified.

## JSC finalizer dispatch

Class **Host feature**. The additions to `crates/bunwasm-jsc/cpp/helpers.cpp`,
`src/sys.rs` and `crates/bunwasm-runtime/src/engine_jsc.rs` are original adapters.
They call WebKit's existing full-collection and deferred-work APIs. No upstream
implementation is copied or modified. The references are
`Source/JavaScriptCore/API/JSBase.cpp`, `heap/Heap.cpp`, `runtime/VM.cpp`,
`runtime/DeferredWorkTimer.h` and `runtime/JSFinalizationRegistry.cpp` in Bun's
WebKit fork at `3d3257150c40a1aabdc5f8b48d5b33d0413674cb`.

The public `JSGarbageCollect` API reports an abandoned object graph without
forcing collection. The adapter collects synchronously with the VM's atom table
installed, then restores the calling thread's table. Event-loop microtask draining
also dispatches deferred work, which is where JSC schedules registry callbacks.
Without this dispatch, collected directory owners retain their native cursors.

## esbuild WebAssembly distribution

Class **Host feature**. The distribution selector in
`crates/bunwasm-runtime/src/install/resolve.rs` maps `esbuild` to the matching
`esbuild-wasm` version. The original subprocess adapter in
`crates/bunwasm-runtime/src/js/spawn.ts` accepts `node` as a guest runtime name.
The original stdin adapters in `crates/bunwasm-runtime/src/js/node_fs.js`,
`crates/bunwasm-runtime/src/natives.rs`,
`crates/bunwasm-host/src/process/mod.rs`, `process/stdin.rs`, `process/stdio.rs`,
its slot and notification hooks,
and the Waffle process ABI let callback reads wait through the host I/O loop.
The original `node_fs.js` callback adapter selects `procRead` for fd 0 when the
process ABI is available, rather than calling the networking `hostRead` slot.
It registers a descriptor READABLE subscription with the existing `net.js`
waiter scheduler and retains the waiter for WASI EAGAIN (`-6`). Other negative
WASI errnos become Node-style read errors: `-2` is EACCES and `-4` is
EADDRNOTAVAIL, not legacy retry or synchronous-fallback statuses. Completion
preserves the caller's buffer and captured async context. Synchronous reads,
non-stdin callback reads, and promise FileHandle reads keep their existing WASI
native path. The original fixture `scripts/node-fs-runtime-proc.test.ts`
executes these fs and waiter implementations with a controlled native boundary;
it covers partial reads, EOF, empty reads, readiness retries, error mapping,
callback context, and the unchanged synchronous paths. This is a change to our
original host adapter, not copied Bun, Node, or esbuild code.
The original browser filesystem service in `waffle/fs/`, connected by
`web/src/fs-worker.ts` and `web/src/worker.ts`, gives parents and descendants
one live filesystem identity. Changes are visible before stdin, stdout, or exit
boundaries, including parent edits while a persistent child waits without stdin.
The service replaces the earlier snapshot baselines and filesystem mailboxes;
open descriptors retain their original file identity across removal or replacement.
Native hosts use their shared physical filesystem.
The original shared allocator uses sparse two-level page tables so one file can
span all storage segments within the configured cap. Table blocks are returned
on truncation, removal, or failed growth. Growth reserves tables after choosing
physical capacity, so geometric growth can fall back to the remaining free pages.
Metadata remains within the original
24 MiB connection buffer. Allocation range errors use WASI EFBIG, number 22;
number 27 is EINTR and would make Rust retry a rejected write indefinitely.
The original browser test adapter in `web/tests/stop-shell.ts` waits for an idle
shell before submitting the next command. Ctrl-C text can appear before
asynchronous worker cleanup finishes.
The synchronous path reads the WASI descriptor without Rust stdin prefetching.
The native WASI and host interfaces share a buffer, including bytes read ahead.
This prevents Go's service loop from blocking JavaScript callbacks and preserves
stdin position when callers mix synchronous and callback reads.
No upstream implementation is copied or patched. The published esbuild 0.25.12
files `lib/main.js`, `bin/esbuild`, `wasm_exec_node.js`, `wasm_exec.js`, and
`esbuild.wasm` install unchanged from the official npm tarball. Its source is
`evanw/esbuild` tag `v0.25.12`, including `lib/npm/node.ts`,
`lib/npm/node-platform.ts`, `npm/esbuild-wasm/bin/esbuild`, and the Go compiler runtime.
The package owns that Go runtime revision. Our test fixtures and subprocess
changes are original adapters, separate from those upstream files.

The worker-thread adapter now loads and starts separate guests. SharedArrayBuffer
cannot cross those guest boundaries yet, so esbuild's synchronous worker backend
still needs that follow-up. No package-specific environment override is installed.

Filesystem visibility does not depend on timestamp comparisons or host I/O
polling: the shared service owns namespace changes and the allocator, and shared
file locks and epochs protect direct reads and writes. The original `wasiPipe`
adapter only transports bytes; it has no filesystem synchronization hooks.
The applications select hoisted native Bun installs to avoid the recorded build
plugin path-validation bug; no upstream loader or global package state changes.

## Wasm stack guards

Class **Port**. The upstream files are QuickJS-ng `quickjs/quickjs.c` from
rquickjs-sys 0.13.0, and Bun's WebKit `Source/WTF/wtf/StackBounds.cpp` at
`3d3257150c40a1aabdc5f8b48d5b33d0413674cb`.

QuickJS disables its stack limit on WASI in both `JS_NewRuntime2` and
`update_stack_limit`. Remove those exceptions so the existing guards in the
interpreter, property accessors, JSON serializer, and parser work on the C
shadow stack. A wasm host keeps call frames outside linear memory, so those
guards see only part of each recursion level. The `js_reserve_wasm_frame`
macro, compiled only for WASI, reserves a constant number of shadow-stack bytes
in the recursive functions whose host frames are larger than their shadow
frames: the JSON serializer, parser and reviver, `Array.prototype.flat`, Proxy
traps (through `get_proxy_method`, renamed `get_proxy_method1` behind a
macro), bound and async calls, `ToPrimitive`, `JS_Call`, `JS_CallFree`, and
the expression, unary and statement parsers, and `re_parse_disjunction` in
`libregexp.c` through the same macro there. Sizes are measured per path; no
upstream algorithm or error changes. Our Rust engine adapter requests the
measured stack budget. It is original adapter code and retains no upstream
implementation.

The WebKit WASI port bounds the C shadow stack to a native recursion budget
below the host wasm call-stack limit, read from `BUN_WASM_STACK_KIB` when set,
while retaining JSC's exception reserve. Its separate C-loop JavaScript frame
reservation keeps its existing capacity. This extends the platform hunk in
`jsc/webkit-wasi.patch`; it changes no upstream JavaScript algorithms. The
browser worker's choice of budget in `web/src/worker.ts` is original code.
[Stack limits](stack-limits.md) records the measurements and reproducer.

`tests/fixtures/stack-overflow-console/index.js` adapts the script in Bun's
`test/js/node/console/console-constructor-exception.test.ts` at upstream
`9510e74152073d850a18758ca41114d8f214ffa6`. Class **Port**. The local fixture
runs directly on all engines, verifies the caught error type, and prints a
fixed recovery marker instead of spawning a child test process.

## Runtime TypeScript

Class **Host feature**. `scripts/transpile-runtime.ts`, the runtime embedding build step,
`src/js/runtime.d.ts`, the typecheck configuration and build regression tests are original
bun-wasm adapters. They call the host Node.js `node:module.stripTypeScriptTypes` API in whitespace-preserving
strip mode. No Node implementation is copied. No upstream implementation
is copied or changed. `src/js/glob.ts` and `src/js/bun_builtin_globals.ts` are the existing
original adapters renamed from JavaScript with type annotations. Glob option assembly returns a tuple derived from the positional native contract. The builtin loader adapter
section above records their original role; neither file is an upstream fork.

The host stripper blanks erasable TypeScript during Cargo's build, preserving JavaScript
constructor calls, class fields and source coordinates. The loader still
looks up the same extension-free names. Existing `.js` sources remain raw. No TypeScript parser
or typecheck is added to the wasm runtime.

## Standalone crypto linkage

Class **Host feature**. `crates/bunwasm-crypto-sys/` is the original RSA FFI and build
adapter moved from `crates/bunwasm-runtime/`. It owns the unmodified pinned BoringSSL
archive, libc++ and WASI library search paths. Both the runtime and the WASI parser
support crate depend on it. Removing Bun's crypto placeholders requires this dependency
wherever parser support is linked, including the standalone transpiler example.
The archive is linked once through Cargo's `links` identity. The runtime no longer owns
a second native build. `crates/bunwasm-transpiler/build.rs` and `crates/bunwasm-build/build.rs` supply the standalone
example and bundler WASI startup objects because the shared environment disables Rust's self-contained C runtime.
No upstream implementation changed. `scripts/test-transpiler-example.sh` and its mandatory
invocation from `scripts/build.sh` remain unchanged.

## Worker threads adapter

`crates/bunwasm-runtime/src/js/worker_threads.ts` implements worker metadata,
guest lifecycle and routed port ownership. `worker_codec.ts` serializes cyclic
object graphs and transferable buffers and ports. `worker_channel.ts` frames
control messages over two private host pipes. `worker_stdio.ts` adapts the existing
subprocess streams to Node streams. These are original TypeScript implementations.

The original Rust adapters in `crates/bunwasm-host/src/process/` give each worker
its own Wasmtime instance and control pipes. The original Node host adapter in
`web/scripts/node-host.ts` starts another physical Node worker. The browser host
adapters in `web/src/{worker,bun-executor,bun-launcher}.ts` use Web Workers and
Waffle's process-owned pipe buffers. Nested guests share a root port broker and the existing child
budget. Bootstrap, process, spawn and structured-clone hooks connect those
adapters to the guest event loop. No upstream source was copied.

The original loader in `web/src/content-modules.ts` creates blob module URLs for
acyclic browser imports. Only a cycle reserves a named URL before its source is
available. Eval workers need no HTTP module request, so an uncontrolled WebKit
worker cannot bypass the module service worker and get a 404. Named URLs retain
native import cycles. Failed source builds retain unfinished cycle reservations;
recorded dependency edges repair them when retrying the root or a cached child,
without discarding successful reentrant imports. The Node host keeps its existing
named module loader. `web/tests/browser-worker-modules.ts` repeats atomic transfer rollback twenty
times per browser and also starts children outside the module scope.

The inspected upstream implementation is `src/js/node/worker_threads.ts` at Bun
revision `9510e74152073d850a18758ca41114d8f214ffa6`. Its module initialization needs
`Worker.cpp` native bindings and the native web-worker constructor, so it cannot
run through the builtin loader with the hooks currently available.
[Worker threads](worker-threads.md) records supported operations and host limits.

`web/scripts/node-process.ts` is an original adapter that installs Waffle's `ProcessABI`
under the `runtime_proc` namespace for browser-native, embedded QuickJS and JSC guests.
Its descriptor table bridges pipe/terminal fd calls alongside Node WASI's filesystem fds;
`node-spawn.ts` owns the shared supervisor and worker/pipe brokers. The TypeScript
`node-host.ts` runs the root guest in a worker as well as its children, keeping that
supervisor responsive while guest code makes synchronous process calls. The existing
`node-host.mjs` is only a TypeScript-entry shim. CLI fetch uses the networking import
dispatcher; signal handling uses `runtime_proc.signal`, sharing the process wake signal. The slot installer
loads Waffle's exported memory helper, whose source and generated Node modules are
fingerprinted with every local host module by the upstream-suite resume gate.

The original atomic-transfer native checks the complete buffer list before
detachment. QuickJS uses its public detach operation plus the inspection helper
above. The JSC adapter adds original `JSArrayBuffer` inspection and detach hooks
in `crates/bunwasm-jsc/cpp/helpers.cpp`, against the same pinned WebKit headers as
the existing helpers. The browser adapter in `web/src/buffer-transfer.ts` captures the host's structured
clone operation and tracks native WebAssembly memory buffers through their
buffer getter. It rejects the whole list before Chromium can partially detach
it. WebKit and Node already preserve earlier buffers in this case. Copied
WebAssembly memory buffers are tracked by the original runtime adapter and
rejected as transfers.
No Bun vendor patch is needed for these adapters.

The PR #31 close fixes are retained in the routed adapter. A pending peer-close
sequence preserves an unstarted peer's queue until it drains, without polling.
Local closure suppresses future delivery while selected messages finish, with
promise continuations between messages. BroadcastChannel receive returns
`undefined` without consuming its messages, matching native Bun 1.4.2.

## WHATWG reader lock errors

The generated `crates/bunwasm-runtime/src/js/streams_polyfill.js` is a **Port** of
`web-streams-polyfill@4.2.0`, upstream `dist/ponyfill.mjs`, with SHA-256
`5c36bb87ddfddc29a25420608770e9f26b54bb9233f5b59d56771854bb1bbcf8`.
The relevant source algorithms are
`src/lib/readable-stream/default-reader.ts` and
`src/lib/readable-stream/byob-reader.ts` at that package revision.

`scripts/stream-polyfill-node-hooks.ts` is an **original adapter**, class
**Host feature**. It keeps the existing Node completion hooks and
`ERR_INVALID_STATE` code, and changes the two exclusive-reader lock messages to
`ReadableStream is locked`, matching Bun. The input hash, six completion-hook
sites and two message sites are checked before output is written. Its compiler
API is the declared `typescript-api` alias pinned to TypeScript 6.0.2, not Bun
checkout dependencies. TypeScript 7 remains the typechecker and does not expose
this compiler API. This changes error text, not reader locking, option validation
or read scheduling.
`scripts/vendor-streams.py` regenerates the bundled artifact and retains the
upstream MIT license under `third_party/streams/`.

## HTTP framing

Class **Host feature**, **original adapters** in `src/js/net.js`,
`src/js/http_common.ts`, `src/js/http_body.ts`, `src/js/http_agent.ts`,
`src/js/http_response.ts`, `src/js/fetch_body.ts`,
`src/js/body_streams.ts`,
byte-stream metadata in `src/js/web.js`, socket-close
completion in `src/js/node_net.js`, and the `node:http` registry
in `src/js/builtins.js`. No upstream implementation is copied or patched.
Bun's `src/js/node/http.ts` depends on native HTTP bindings, so this change keeps
the existing portable adapter over the socket ABI.

The Node v26.7.0 control and Bun's Node test files at
`9510e74152073d850a18758ca41114d8f214ffa6` supply behavioral references.
Header commitment is distinct from flushing bytes. Response framing preserves
explicit length and transfer encoding, streams chunked bodies, omits bodies
for HEAD and bodyless status codes, and writes trailers. HTTP clients use the
same socket transport for ordinary and upgraded responses to preserve raw
header names and trailers. A typed incremental body decoder handles fixed,
chunked, and EOF framing. Header, method, path and status validation occurs
before protocol bytes are written. A 100 Continue response can precede the
request body. Server upgrades expose the parsed request body and its EOF before
handing later bytes to the upgraded socket.

The PR #35 revision checks header coercion and path/method/header validation order
against native Node. Response parsing rejects duplicate lengths, invalid lengths
and transfer-encoding/length conflicts in wire order. Only a final `chunked`
transfer coding selects chunk decoding. Lengths must fit a safe JavaScript integer.
The Agent pool retains framed keep-alive responses after consumption, removes
request parser listeners, unreferences idle sockets, guards unsolicited idle data,
and closes sockets on timeout, remote close or Agent destruction. Requests without
an Agent advertise close. GET, HEAD, DELETE, OPTIONS, TRACE and CONNECT do not get
automatic body framing, including when headers flush before `end()`.

Round 2 uses Node's `test/parallel/test-http-extra-response.js` at the same
upstream revision as a behavioral reference. The decoder returns consumed output
and unconsumed remainder separately. A remainder retires the connection before
pool release, preserves the first response body/end, and reports invalid prefixes
with `HPE_INVALID_CONSTANT`. Bytes after a nonpersistent response produce
`HPE_CLOSED_CONNECTION`. A completed response enters a draining state so incoming
data cannot disappear between parser removal and stream consumption. Empty or
whitespace-only transfer-encoding fields produce `HPE_INVALID_TRANSFER_ENCODING`
before informational, upgrade or bodyless-response dispatch.

The Streams main integration keeps HTTP transport work in Writable lifecycle
hooks. The original TCP adapter defers socket-destroy completion to the check
phase so the completed request stream closes before its socket, as in Node.
`net-http-close-order` compares this order unchanged on Node and all engines.

The 2026-10-18 server refinement uses original typed adapters for Bun response
streaming and fetch-body abort cleanup. Bun Response streams send headers and
body chunks without waiting for EOF. Each socket write finishes before another
chunk is read. Fixed byte bodies retain their existing Content-Length path.
These adapters use Bun's unchanged tests at
`5e0baa66516f3af00b008cdf1521c681317741e8` as behavioral references.
The review refinement uses native Bun 1.4.2 as a behavioral reference. Unknown-
length Bun response streams ignore a supplied Content-Length and use chunked
framing. The response reader owns its EOF and close callbacks, which cancel it
with native Bun's undefined disconnect reason and leave externally locked
streams alone. The connection records peer EOF before notifying its reader.
When an awaited handler returns after EOF or close, the response writer destroys
the transport and starts cancellation of the unused source before acquiring a
reader or writing headers. It does not await asynchronous producer cleanup,
which may itself wait for the peer to observe EOF. Cancellation still runs once
with an undefined reason. The existing ownership guard leaves externally locked
streams alone. The deferred-cleanup regression uses native Bun 1.4.2 as its
behavioral reference. Node sockets retain
their separate half-close policy. Fetch-body waiter steps and rejection handling
stay outside the promise executor, within three nesting levels. Fetch body and
header waits preserve the exact AbortSignal reason, including null and other
falsy values. These are original adapter corrections; no native Bun or Node
source is copied. The shared body-stream helper owns clone validation and tee
metadata for Request and Response. The
strictly typed stream generator produces byte-identical output for its pinned
input.
Node request dispatch retains its existing complete-upload behavior.

HTTPS requests continue to use the host's TLS fetch transport. The raw socket
ABI has no TLS capability, so HTTPS upgrades without a caller-supplied connection
fail with `ERR_TLS_NOT_SUPPORTED` instead of opening a plaintext connection.
The caller-supplied connection path retains caller ownership of TLS setup.

[The HTTP compatibility report](http-compatibility.md) records the controls and measurements.

### Round-5 native stream reflection and abort cleanup

Class **Host feature**, original bridge refinement. `web/src/native-stream-state.ts` now rewrites each wrapped native stream prototype's `constructor` descriptor to the wrapper, preserving `instance.constructor === GlobalConstructor` and subclassing while retaining native prototypes and brands. Guest abort signals passed to native `pipeTo` are mirrored through a native controller. The guest listener is detached when the native pipe fulfills or rejects and when the native call throws synchronously. The browser fixture counts add/remove operations across repeated successful pipes.

### Cross-platform web tests

Class **Host feature**, **original adapters**; no upstream implementation is copied
or adapted. `web/tests/{subprocess,playground,browser-net}.mjs` and
`tests/install/run.mjs` use the host temporary directory or `BUN_WASM_TEST_TMP`.
`scripts/test-web.sh` honors that override or `TMPDIR`, installs scratch teardown
before allocation, and waits for its fixture server to exit. Its original
`scripts/run-with-timeout.mts` adapter records process identities and kills only
owned descendants on normal exit, deadline and interruption rather than requiring
GNU timeout on macOS. The original `scripts/linux-subreaper.mts` adapter calls
Linux `prctl` through Bun FFI so orphaned descendants retain kernel-enforced
ownership even when polling and environment markers miss their launcher. Node
entry execs through Bun and back to Node at the same PID. No upstream source is
copied. The [deadline contract](browser-deadlines.md) describes the controls.
Browser network teardown uses owned ChildProcess handles, not Linux-only `/proc`
paths. Test assertions are unchanged.
The original `env.sh` host-cache adapter exports `PLAYWRIGHT_BROWSERS_PATH` only
when it is unset and `/work/cache/ms-playwright` exists. It never downloads
browsers; hosts without that directory retain Playwright's native cache lookup,
and explicit overrides (including `0` and empty) are preserved. The isolated
`web/tests/toolchain-env.test.ts` probes cover the default and those overrides.

### Native browser stream completion

Class **Host feature**, original bun-wasm completion bridge with a WHATWG
iterable-conversion adapter. No upstream implementation source was copied into
`web/src/native-stream-state.ts`. Chromium and WebKit lack
Node's private closed-promise and controller-error symbols. The host installs
those hooks before the runtime bootstrap; Node-host execution retains Node's
existing hooks and embedded engines retain the reference ponyfill hooks. Detection
checks both the prototype and a closed native stream instance: Node 24/25 assign
own symbol properties in their constructors, while Node 26 exposes prototype
getters. Native instance hooks receive writable prototype capability slots for
the guest bindings' startup check; constructor assignments still create the real
own properties. Installing a getter-only bridge over the former would break
subsequent native construction. The isolated native-stream probes cover both representations
and a host without hooks, even when the test runner itself uses Node 26.

Construction proxies delegate to the browser's native ReadableStream,
WritableStream and TransformStream constructors and capture their controllers.
Native prototypes, instance brands, byte/BYOB queues and algorithms stay native.
The global constructor references change. Frozen underlying dictionaries are
wrapped without mutation, and callbacks retain their original receiver.

The host bridge also provides `ReadableStream.from` through its tracked native
constructor on every browser host, without native-method or version detection.
This is an original adapter of the WHATWG Streams
[`ReadableStreamFromIterable`](https://streams.spec.whatwg.org/#readable-stream-from-iterable)
algorithm and WebIDL async-sequence opening, next-value and closing algorithms,
read October 20, 2026. It uses high-water mark zero, async-first iterator
acquisition, and ECMAScript async-from-sync conversion. Current WebIDL promise
reactions resolve yielded values after async-from-sync has resolved sync values.
These are separate steps: a second-access then-getter failure rejects the read
without invoking IteratorClose. The static operation is enumerable under WebIDL
§3.7.7. The real-browser controls cover changing then getters, rejection identity
and return-call counts. Cancellation calls the iterator's return with the original
reason, while late next results never enqueue or close an
already-cancelled native stream. Native brands, reader ownership and completion
registration stay with the construction bridge. The real Chromium/WebKit
interop gate includes conversion, malformed results, error identities and
pending-next cancellation controls. The HTTP disconnect iterator fixture is
unchanged.

Completion comes from actual native reader/writer `closed` promises. Temporary
probes release locks immediately without reading or writing. Releasing a pending
closed promise rejects it in place; releasing a terminal promise replaces it.
That identity change distinguishes terminal observation from release errors.
Notifications from controllers and underlying callbacks trigger another probe.
Pending sink abort promises delay completion. Internally acquired native locks,
such as async iterators and pipeTo, use weak polling with host timers. Session
exit stops the timers. No private stream state or promise status is invented.

Streams created outside the construction bridge, including saved original
constructors and opaque native factory outputs, support completion observation.
Their controllers are unavailable through browser APIs, so the error hook cannot
provide Node-style error injection for those opaque readables. The bridge raises
an explicit error rather than treating cancellation as an errored stream.

`scripts/test-native-stream-interop.mjs` executes the exact runtime stream modules
and this host bridge in Chromium and WebKit. Its minimal process/async-context
boundary is a direct-module test, not a wasm-build claim. The same fixture also
runs through the actual built browser engine in `web/tests/browser-engine.mjs`.
CI runs the direct native-browser proof so Node-host symbols cannot mask a gap.

The copied Node stream licenses retain their text with whitespace-only normalization
of blank EOF lines and one mixed space/tab indent.


### TCP streams after the portable-core merge

Class **Host feature**, original adapters. `node_net.js` retains the TCP transport,
lookup, address, timeout and server behavior from main PR14. Socket now uses the
portable Duplex's actual readable/writable states and `_read`, `_write`, `_final`
and `_destroy` hooks. Its old public write/end/destroy, byte queues and synthetic
state records are removed. Connection callbacks drive stream callbacks and
`push`; the native read waiter pauses when `push` reaches the high-water mark.
This is original API glue, not copied upstream stream logic.

`net.js` retains PR14's Connection shutdown/ref/write callbacks and complete HTTP
upgrade handling. The Streams byte-body producer and HTTP request hooks are
applied to that implementation. Socket and upgrade cleanup run from the real
ClientRequest `_destroy` hook. The host engine releases both native stream
observers and directory cursors at exit. The suite runner retains explicit plain
script selection and opt-in Node assertion scripts without counting registered
Node tests as assertion scripts. The merged TCP fixture exercises successful
Readable.toWeb reads and cancellation of a connected socket.

The original Node-host TCP adapter in `web/scripts/node-net.mjs` now limits each
write to the remaining one-MiB host queue capacity and returns the short byte
count. Checking the queue only before accepting an entire large write allowed
the first write to bypass the limit. The bounded host test fails with that
implementation and passes with capacity-aware writes, including full-queue,
zero-length and owned-copy cases. No upstream implementation is copied.

## Lint and format commands

Class **Port**. Bun revision `9510e74152073d850a18758ca41114d8f214ffa6`.

`crates/bunwasm-tools/src/lint_command.rs` calls `src/lint/driver` for both commands.
Bun's native rule registry, parsers, semantic analysis, formatter, file discovery,
configuration resolution, fix application, and report formats use the vendored
implementations, with the WASI layout and docs-embedding adjustments listed below.
The adapter follows `src/runtime/cli/{lint_command,format_command}.rs` and
retains their help wording from `src/runtime/cli/mod.rs`. It parses
CLI options, loading `[lint]` and `[fmt]` defaults through the driver's bunfig
reader, applying flags over those defaults, then printing the driver's `Outcome`.
Parallel regions stay on the calling thread because WASI preview 1 has no threads.
`src/runtime/cli/typescript_libs.rs` is compiled directly from the pinned tree,
including its `typescript_libs.bin`, without copying or changing either file.

The command adapter also follows `src/runtime/cli/lint_command.rs::run_and_exit`
for the two directory changes: top-level `--cwd` first, then the tool's `--cwd`.
Its bunfig search adapts `src/bunfig/arguments.rs::Above` and
`load_config_above_for_tool`. Missing required sections keep the search needed,
a local lint section makes an unused formatter search optional, and either the
local rules or CLI can require `bun/format`. An unusable optional ancestor ends
the search. Named and required configs retain their diagnostics.

`crates/bunwasm-lint-native/build.rs` extracts the `RegularExpression` struct and
compile/execute/deinit bindings from `src/jsc/bindings/RegularExpression.cpp`.
It omits the BunString entry points and replaces the runtime headers with JSC's
headers. It also compiles `src/jsc/bindings/NumberConversions.cpp`, replacing
`root.h` with `config.h` and removing the Bun-specific export annotation, to
retain Bun's fixed, precision, and exponential number formatting. The original
initialization shim initializes WTF and the options read by Yarr's bytecode
interpreter, without starting the VM. The build reads those option names from
WebKit's Yarr sources and their default values from `runtime/OptionsList.h`.
Calling the full options initializer also retains the VM through its validation
and notification code, so this interpreter-only entry point avoids it.
Only `dist/bun-tools.wasm` links these bindings against the prebuilt WebKit
WTF/ICU archives. The tools build compiles WebKit's Yarr sources and its generated
Unicode canonicalization table as separate objects, using the prebuilt engine's
compiler flags and headers. It does not link `libJavaScriptCore.a`. Pulling Yarr
from that unified archive also retained unrelated VM code and ICU data. This
change removes that archive dependency without changing Yarr's source.
WebKit revision is `3d3257150c40a1aabdc5f8b48d5b33d0413674cb`. Direct sources are
`Source/JavaScriptCore/yarr/{YarrPattern,YarrInterpreter,YarrCanonicalizeUCS2,YarrUnicodeProperties,YarrErrorCode,YarrFlags}.cpp`.
`YarrCanonicalizeUnicode.cpp` comes from the same build's generated sources.
Default engines do not link the tools or their native dependencies. This keeps
Bun's Yarr regex semantics for native lint rules. The build flag selection follows `crates/bunwasm-jsc/build.rs`. `zstd-sys` supplies the zstd
symbols used to read Bun's bundled TypeScript libraries and rule data.

JavaScript lint plugins require `src/jsc/bindings/Lint*.cpp`, whose node, token,
scope, and rule-report objects depend on Bun's JSC runtime. They currently produce
an explicit unsupported-binding error. Native rules remain Bun's own code.
Git-based file selection requires an external git executable, which the guest's
subprocess ABI does not provide. Canary-only conformance command flags are not
part of the release CLI adapter.

The host selects the tools artifact before instantiating a lint or format command.
`crates/bunwasm-cli/src/tool_args.rs` retains the CLI command-prefix parser for
both the native host and tools entry point. `web/src/tool-command.ts` mirrors that
small selection rule for browser and Node hosts. Eval source, script arguments,
and build/test arguments cannot select a tool. The tools process uses the same
pid, streams, cwd, signal state, filesystem identity and child admission as the
command it replaces. This is an original host adapter. It adds no forwarding
child or separate process-capacity limit.

The single tools artifact has no JavaScript engine. Config evaluation self-spawns
through the generic `runtime_proc` ABI into the selected engine executable. Browser hosts download and
compile tools on the first tool command, reuse the compiled module within the
page, and use the fingerprinted engine cache across page loads. The cached
response header is the single publication state, without a separate localStorage
marker. The site ships a
gzip artifact and build hash in both sandbox and playground. The Bun service
worker forwards tools requests. The runner verifies their manifest fingerprint
before compilation and publishes only verified bytes to its startup cache.

## Lint process environment

Class **Host feature**, **original adapters** in
`crates/bunwasm-tools/src/lint_command.rs`,
`crates/bunwasm-tools/src/configuration_process.rs` (with the original test host
`configuration_process_test_host.rs`), and `crates/bunwasm-host/src/process/`.
These adapters implement Waffle's generic `runtime_proc` contract; no upstream
process implementation is copied.

The driver supplies Bun's existing config-evaluation programs as source parts.
The adapter runs them in a fresh instance of the selected engine executable,
passing the requested cwd and filtered process environment. It uses ordinary
`runtime_proc` spawn, pipe, read, poll, wait and signal operations. The child's
job is the caller's `job_of(0)`; a missing job fails instead of choosing a fallback.
The selected engine's leading PATH entry determines its canonical executable
path. It drains both output pipes while waiting and closes owned descriptors on
every return path. It invokes no host executable or model provider.

Bun serializes these evaluations with the guard in its pinned
`src/runtime/cli/lint_command.rs::run_and_exit` and starts an isolated process
with `--no-orphans`. The WASI callback is synchronous, but each evaluation is an
ordinary child occupying the same process directory as other children. The
`purpose: "configuration"` metadata is descriptive only: there is no separate
Bun-only admission pool or helper reservation. Completed children retain their
process-directory slot until consuming wait, which releases it.

Pinned Bun does not impose a time or output limit here. The wasm adapter adds
a five-second elapsed-time limit and an eight-MiB combined stdout/stderr budget
for the memory-limited host. It kills, reaps, and closes the child and its pipes
on either refusal, returning the error through the driver's existing config
diagnostic path. Host spawn errors retain their code and message, including
EAGAIN, instead of being reported as missing subprocess support.


The original `src/js/bun_plugin.ts` adapter implements synchronous runtime
`Bun.plugin` setup and the `build.module(name, factory)` object loader used by
Bun's config programs. Resolver aliases point to unique builtin-module keys,
so ESM and CommonJS share the same lazily created exports object on every
engine. Clearing registrations removes future resolution without reusing keys.
No upstream plugin implementation is copied. Other runtime plugin hooks and
async setup are not implemented.


## 0011 lint layout assertions

Class **Port**. Upstream `src/sema/types.rs` at Bun revision
`9510e74152073d850a18758ca41114d8f214ffa6` asserts that `TypeArguments` is
16 bytes. The enum occupies two pointer-sized words, so it is 8 bytes on
wasm32. The patch retains the size guard as `2 * size_of::<usize>()`.
It changes no representation or type-checking behavior. Compiling the unchanged
semantic checker for wasm32 reproduced the original constant-evaluation failure;
its dependent linter crates compile after the assertion is made portable.


The same patch updates the size assertion for `src/lint/rule.rs::Message`.
Its two strings occupy four pointer-sized words, followed by eight bytes for the
flag, key, and padding. That is 40 bytes on 64-bit targets and 24 on wasm32,
rather than five words on every target. The original assertion failed during
the wasm32 linter check; all native rule crates, formatter, and driver pass
`cargo check` after both size guards are made portable.


## 0012 WASI lint rule docs

Class **Port**. Upstream `src/lint/driver/{Cargo.toml,explain.rs}` at Bun
revision `9510e74152073d850a18758ca41114d8f214ffa6`, with an original WASI
build adapter in `src/lint/driver/build.rs`.

Bun's ordinary debug embedding mode reads `lint-rule-pages.txt` from a path
on the build machine. `bun lint --rules` reproduced a panic when that path was
not preopened in WASI. For the WASI target, the adapter runs Bun's unchanged
`src/codegen/generate-lint-docs.ts` and `compress-embed.ts` over its existing
`docs/lint/rules` pages. It writes both outputs into Cargo's owned `OUT_DIR`.
The WASI arm in `explain.rs` embeds the compressed output and inflates it with
Bun's existing `bun_zstd::inflate_embedded`, like its normal release build.
Native Bun's code generation and embedding behavior is unchanged.
## Public transpiler adapter

Class **Port**. `crates/bunwasm-transpiler/src/lib.rs` adapts the parse/print,
configuration and scan portions of Bun's `src/runtime/api/JSTranspiler.rs` at
`9510e74152073d850a18758ca41114d8f214ffa6`, with the exported WASI patches at
`cd95fa7a13b3f13be73e512b38ec111c1c228084`. Parsing, TypeScript lowering,
JSX, tsconfig parsing, import kinds and export names come from Bun's Rust crates.
The adapter removes JSC arguments, JS values, async task ownership and macro
contexts. Each public request owns its parser configuration and arena.

`src/js/bun_transpiler.ts`, the `Transpiler` trait method, CLI implementation
and native registration are original bun-wasm adapters. They validate JS input
and pass bytes and JSON options to the real parser. Public output is printed
without the module loader's source-preserving and async-context rewrites.
The async adapter snapshots the selected input bytes before deferring work.
Minification follows `Config::from_js` boolean/object normalization, and unused
import trimming explicitly defaults to the public API's tree-shaking setting.
This does not implement Bun's macro callbacks or worker-pool scheduling.

## Bun wrap helpers

Class **Host feature**. `scripts/generate-bun-wrap.ts` and the embedding hook
wrap `vendor/bun/src/runtime.js` from the same Bun revision in a factory.
The generated body removes `export var` and returns those exported bindings.
The helper implementations are unmodified Bun source, including decorator
metadata, initializer order, accessors and private fields. No generated
JavaScript is checked in. The builtin registry loads this factory as `bun:wrap`.
The generator and registry wiring are original bun-wasm adapters.

## Partial strict comparison

Class **Port**. `src/js/partial_assert.ts` adapts the `PartialDeepEqual` rules
in Bun's `src/jsc/modules/NodeUtilTypesModule.cpp` at the revision above.
It retains ordered subsequence comparison, partial object and Map/Set contents,
identity-key reservations and branch-local cycle tracking. TypeScript replaces
JSC cell roots, property slots and typed-array storage access with engine-neutral
objects, iterators and reflection. The existing assertion module supplies
`AssertionError`, argument checks and diff rendering.
Object prototypes are ignored, and boxed primitive slots use `Object.is`.
URL comparisons read the intrinsic href; KeyObjects use the existing private
brand and the public equals method, followed by own-property subset checks.
Typed-array storage and brands come from intrinsics, independently of an own
iterator or toStringTag. DataView and ArrayBuffer numeric own properties remain
part of object comparison. Map identity entries are consumed only after their
values match; a mismatch can fall back to an unconsumed partial key/value match.

Bun's `src/js/node/assert.ts` calls a native JSC function for this comparison,
so loading that module alone cannot supply an engine-independent implementation.
The existing assertion adapter gains the `partialDeepStrictEqual` diff header
from `src/js/internal/assert/assertion_error.ts` at the same revision.

## Small public runtime adapters

Class **Host feature**. `src/js/test_matchers.ts`, `web_brand.ts` and
`resolve_message.ts` are original bun-wasm implementations of public contracts.
The test adapter handles returned promises and tracks assertions through test
completion. An async `toThrow` returns a thenable; the runner waits for
unawaited checks before completing the invocation. Returned values use the
existing native promise brand and the engine reaction hook. QuickJS calls its
embedding `JS_PromiseThen` API. `crates/bunwasm-jsc/cpp/helpers.cpp` calls
`JSPromise::performPromiseThenExported` from WebKit's
`Source/JavaScriptCore/runtime/JSPromise.cpp` at the pinned revision above,
with a fresh intrinsic result promise,
matching Bun's direct reaction registration without inspecting public `then`,
`constructor` or species. These are original adapters to upstream embedding APIs,
not copies of their implementations.

The original browser adapter in `web/src/promise-reactions.ts` captures the
intrinsics at startup. It temporarily shadows a modifiable constructor with a
private data-only species object that returns the intrinsic Promise constructor,
attaches the original native reaction and restores the exact descriptor in
`finally`. No wrapper promise or extra reaction job is introduced. A private
species object also bypasses a patched intrinsic Promise species getter.
Ordinary frozen promises use the original operation after descriptor checks
prove their constructor and species are safe. Non-configurable writable data
constructors and existing configurable properties on non-extensible promises
remain modifiable and supported. The public `then` method retains ordinary
species behavior and async-context propagation. Native promise classification
also uses a captured intrinsic has-instance operation, bypassing a replaced
global Promise and patched public has-instance getters.

Immutable throwing constructor accessors, immutable unsafe constructor/species
combinations, and non-extensible promises with unsafe inherited constructors
cannot register safe reactions. They receive an explicit browser observation
error without executing the accessor. A fresh wrapper still resolves through
the original promise's public `then`; that method fails at the same immutable
constructor before marking the original rejection handled. Consequently an
already rejected original can still be unhandled in these documented cases.
The host's JavaScript promise brand also cannot recognize native promises whose
prototype chain no longer includes Promise.prototype. The fixture retains these
cases as browser-only TODO tests; QuickJS and JSC continue to execute them.
The pending observer retains the original native promise. It reads the existing
native promise state across engine checkpoints and uses native rejection events
to distinguish unhandled errors from caught rejections. Native engine and browser
host adapters preserve the original promise in the process rejection event.
The pending observer keeps original promises and never re-assimilates fulfilled
accessor values.
Web interface prototypes receive their standard `toStringTag`.
`Bun.version_with_sha` uses the existing embedded version and revision.

The resolver's module/package distinction follows `ResolveMessage::fmt` in
Bun's `src/jsc/ResolveMessage.rs` at the revision above. This small adapted
formatting rule distinguishes bare package names from specifiers containing a
slash. Structured error properties and package JSON notes are original adapters
around the local resolver and serde JSON parser. They retain diagnostic context
without changing upstream tests or snapshots. Package JSON EOF notes use Bun's
public wording; other JSON failures keep serde's diagnostic text.
## Cross-worker descriptor ownership

`waffle/proc/{worker-client,worker-broker,filesystem-codec}.ts` and
`waffle/core/open-file.ts` are original bun-wasm adapters, not copied Bun, Node or WASI host
implementations. They extend the descriptor and filesystem services present at bun-wasm
`52576274` with cloneable process bindings and shared file-description state. The browser
worker installs those bindings into the same table used by preview1 calls.

A spawn reserves independent filesystem capabilities before returning; closing or killing the
parent cannot invalidate an admitted child's open file. Duplicate child bindings share one
open description, including a shared file cursor. Cursor operations participate in filesystem
host sections so revocation and reaping cannot strand a lock. Stream descriptions may create
a fresh process-owned endpoint during inheritance, and termination freezes all capabilities
before making the child waitable. No upstream patch is added by these adapters.

## Process-owned pipe adapters

`waffle/proc/pipes.ts` adapts the bounded ring wrap/copy and notification scheme from this
project's `web/src/subprocess.ts` (`SharedPipe`, bun-wasm revision `52576274`). That source is an
original bun-wasm host adapter, not a copied upstream implementation. The process-owned layer
adds independent producer rings, atomic committed-position/revocation cursors, a host-only
process publication registry, reference-counted endpoints, reader merging and supervisor relay.
These changes prevent a terminated worker's delayed publication from altering the live stream.
EOF also validates the pipe's atomic admission generation around its monotonic closed-ring scan:
a concurrent child reservation in an earlier slot cannot be missed while the parent closes a
later slot. An overlapping scan reports not-EOF and publishes a wake, keeping registry revocation
as the authority for freezing committed output rather than adding a second writer-lifetime count.

`waffle/proc/worker-pipes.ts` is a separate original adapter for cloneable endpoint capabilities,
filesystem-codec composition and supervisor relay ownership. Spawn retains a process endpoint
synchronously; worker and controller imports release that same lifetime idempotently. Stable pipe
identities survive structured cloning without using SharedArrayBuffer wrapper identity. No Bun,
Node, WebKit or third-party pipe implementation is copied or patched by these modules.

## Guest process ABI

`waffle/proc/abi.ts` is an original adapter implementing the process ABI specified in
`plans/browser-runtime.md`, over this project's process, descriptor and filesystem services.
It is not copied from Bun, Node, WebKit, SLICC or another WASI host. Its packed subscription,
event and wait records are the project's own interface; the errno values follow WASI.
Spawn metadata copies the checked guest span into fixed-owned bytes before native UTF-8
decoding: TextDecoder's WebIDL input permits shared buffers, not resizable backing. This is
representation normalization, with no engine/version detection or retry.
`waffle/core/{descriptors,wasi}.ts` adds signed-success descriptor bounds, explicit immediate
terminal methods and notification-aware preview1 polling without replacing the existing
blocking preview1 I/O contract.

`waffle/fs/{client,shared}.ts` extends the original bun-wasm shared filesystem at revision
`9d072068` with nonblocking lock admission and asynchronous preparation for cold reads and
file growth. Preparing an operation never consumes input or commits a write behind EAGAIN.
The browser runner, worker and subprocess broker compose these original adapters lazily,
share one fd table with preview1; Bun's separate child-process slots have been removed.
`web/src/runtime-terminals.ts` is an original callback-destination codec: it preserves stdout
versus stderr across dup and remapped inherited fds, forwards generic child output to the run's
hooks, and represents this runner's default EOF stdin explicitly. After selecting the immutable
winning outcome, the process supervisor waits for the final ordered host acknowledgment before
confirming an ordinary exit and terminating its worker, so queued terminal output drains first;
fatal outcomes and explicit disposal still
complete without waiting for that acknowledgment. A late kill cannot bypass the drain after an
ordinary outcome has already won. Unknown callback terminals are rejected rather than pretending
their input can be shared. No new upstream patch, copied
implementation or compatibility branch is introduced.

The original executable lookup adapters in `js/spawn.ts`, `host.rs` and `natives.rs` share
`runtime_proc.access_start/access_take/access_cancel` between Bun.which and spawn. Lookup reads
live host metadata, searches inherited PATH in order, treats an empty entry as cwd, and never
rewrites slash-containing commands. PATH candidates are joined without resolving `.` or `..`,
so live admission still rejects missing or non-directory intermediate components before trying
the next entry. `scripts/spawn-path.test.ts` covers absolute and relative PATH components,
continued search, and the same errors for explicit commands. `src/executable-paths.ts` defines the persistent browser,
QuickJS and JSC bun/node paths used by the public installer and demo. Preview1 roots use their
explicit modules; recursive fixtures register their own absolute files. The public installer
now connects its reviewed file ownership/rollback implementation to `web/src/bun-launcher.ts`,
replacing the temporary process-unavailable boundary without copying upstream implementation.
Package-script/bunx argument normalization remains ahead of executable lookup.

The Bun guest's child-process adapter is original code over that ABI.
`crates/bunwasm-runtime/src/host.rs` declares the `runtime_proc` imports and `natives.rs` exposes
them as `procSpawn`, `procPipe`, `procRead`, `procWrite`, `procWait`, `procWaitJob`, `procKill`,
`procKillJob` and `procPoll`. `js/spawn.ts` (converted from the earlier `spawn.js` adapter) keeps
the Bun JSON and pipe metadata surface (`Bun.spawn`, `Bun.spawnSync`, `node:child_process`
wrappers, readable stream helpers, `maxBuffer`, `timeout`, `killSignal`) and now builds every
child from descriptor bindings and classifies outcomes only from typed `wait` results.
Caller-controlled stdin conversion and streaming validation run before descriptors or children
are allocated. A synchronous child that closes stdin early discards further input on EPIPE,
while stdout/stderr and the actual typed result continue to drain; Node Writable destruction
closes the underlying process writer so children observe EOF. These input/lifetime rules and
their fake-host and real-guest regressions are original adapters, not copied Bun/Node stream code.
Ordinary children join the caller's job from `job_of(0)`; lookup failure is a spawn error,
not a fallback to a separate job. Detached children request their own job, which the parent
can reap with `wait_job` or stop with `kill_job`. Before allocating any descriptor or child,
the original `checkCwd` adapter stats the resolved directory and reports missing or
non-directory paths as `ENOENT` or `ENOTDIR` with syscall `spawn`, rather than an asynchronous
child exit. `js/worker_channel.ts` and `js/worker_threads.ts` carry worker
control frames over two ordinary bound pipes. This replaces the Bun-only spawn, child wait, child
pipe and child kill slots without any compatibility path. Bun's `spawn` option names and result
shapes are the behavior being preserved; no Bun source is copied. The original
`web/src/engine-host.js` adapter overrides only the 14 named networking capability flags;
the mandatory `runtime_proc` process and signal capabilities remain owned by the guest,
without an optional-slot probe or process-native substitution.

The original idle adapter in `crates/bunwasm-runtime/src/host.rs` requests
`runtime_proc.poll` with zero subscriptions for timer-only waits, rather than the
networking poll slot. This uses the process ABI's signal/interrupt wake contract
when there are no open network handles. The timer-only branch of the event loop
in `crates/bunwasm-runtime/src/lib.rs` waits at most 25 ms before re-entering the
signal checkpoint. The original `natives.rs` adapter routes `Bun.sleepSync`
through `State::sleep` and `host::sleep_with`, also using zero-subscription process
polls in slices of at most 25 ms. Before each slice, it dequeues handled signals
from the service and parks them in guest state, preventing pending service signals
from turning the sleep into a busy loop. JavaScript handlers wait until the next
guest checkpoint, which dequeues parked signals before service signals; ignoring
or restoring the default disposition also withdraws parked deliveries. Fatal
selection can unwind from the service dequeue while sleep is still in progress.
Off-wasm host unit tests use the unsupported process-ABI stub and fall back to
`std::thread::sleep`. Original unit fixtures cover idle delays, parked-signal
coalescing and withdrawal, bounded sleep waits, and unwind propagation. These
are original guest control-flow adapters with no ABI change, not copied Bun,
libc or host code.

## Portable installer and package commands

Class **Host feature**. Original adapters in `crates/bunwasm-runtime/src/install/`,
`src/js/package_scripts.ts`, and `crates/bunwasm-cli/src/main.rs`. No upstream
source is copied or changed by these adapters. They use Bun's `src/glob/` walker,
`src/semver/` parser, and the existing transpiler data parser from revision
`9510e74152073d850a18758ca41114d8f214ffa6`.

The installer checks `Group::has_skipped()` from Bun's
`src/semver/SemverQuery.rs` before matching a registry range. The parser reports
allocation errors through its result and records unrecognised tokens separately.
A dist tag such as `latest` must reach tag resolution instead of matching a locked
version as a wildcard.

The manifest Accept value follows Bun's registry request contract, also checked
by `test/cli/install/dummy.registry.ts` at that revision. Cache refresh uses the
Cache-Control header, so it does not change content negotiation.

Workspace discovery reads declared member manifests, resolves local dependencies
relative to their declaring package, and creates filesystem links. The native
installer retains its hoisted graph and tarball validation. Foreign lockfile
migration is kept in a separate follow-up PR using this workspace graph.

`bun update` resolves selected dependencies again, within their declared ranges
unless `--latest` is supplied. Selected member updates clear their nested
resolution pins before resolving the workspace graph. `bun x` prefers a local binary and otherwise
installs into an atomically published cache directory. Concurrent cold installs
have separate staging directories. Download cache writes also use unique temporary
files and publish complete bytes through an atomic rename. Installed binaries use relative links so a
published cache directory remains movable. Only ENOTSUP and EPERM from bin-link
creation degrade to a warning; preparation failures and other errno values
remain fatal. Required workspace links retain their original failure behavior.
When a bin link is absent, the command adapters select the real installed entry
through its package manifest, including scoped packages. These are original
adapter changes, with no additional upstream source or patch. The playground
shell dispatches its `bunx` alias through the same `bun x` command path.

Default bunx bin-map selection follows Bun's first-valid-entry behavior in
`src/runtime/cli/bunx_command.rs`, `get_bin_name_from_subpath`, at the Bun pin.
Explicit bin names require an exact match. The host-engine import-meta hook
reads the resolved main path after script expansion, matching the embedded engines. The local adapter preserves published
cache use under `--no-install`. Member updates invalidate only the member's
selected lock entries, leaving unrelated root pins intact.

The TypeScript package-script dispatcher runs JavaScript and TypeScript binaries
inside the selected engine. It handles quoted arguments and environment
assignments. Runtime entries preserve source-file precedence. Bare executables
expanded from package scripts use installed bins and PATH; explicit relative
paths address the file directly. Manifest bin fallback applies the installer's
target validation and silently skips malformed entries before continuing to
other packages. Host native Bun controls and rebuilt engine/page regressions
cover command collisions and malformed declarations. These are original adapter
changes rather than a copied shell implementation.
Shell pipelines, redirections, command substitution, and native
executables remain outside this adapter. Install lifecycle scripts and security
scanner execution retain their existing limitations.

`tests/fixtures/installer-gaps/` uses an in-process fixture registry and synthetic
tarballs. It checks the header, workspace imports, a frozen reinstall, binary
links, script argument forwarding, update ranges and `bun x`
without public-registry access.

The original `node-misc` fixture checks current process-provider failure paths.
It requires a structured `ENOENT` or `ERR_NOT_SUPPORTED_IN_WASM` error when
admission fails, or status 127 with the missing-program diagnostic when the host
completes an unregistered program. Both asynchronous completion and synchronous
failure are checked. Its source is TypeScript. The spawn-facade unit harness loads
the real TypeScript command dispatcher with an explicitly empty filesystem.

## Native executable admission

Class **Host feature**, **original adapter** in
`crates/bunwasm-host/src/process/executables.rs`; no upstream implementation is
copied. It adapts Waffle's `proc/registry.ts`, `proc/access.ts` and
`proc/worker-client.ts` contracts at the consuming package's pinned revision.
The native host creates real guest-visible executable files for `/bin/bun` and
`/bin/node`. Explicit `--engine quickjs=PATH` and `--engine jsc=PATH` registrations
own `/opt/bun/<engine>/bin/{bun,node}` and their exact modules; no root-ancestry
rewrite chooses an engine. Access queries observe the live filesystem, retain a
process-owned request until take/cancel, and spawn independently rechecks
admission. Native process admission matches Waffle b1f2b7dd's default 1024-slot
process directory, including the root and completed children until consuming
wait; exhaustion returns EAGAIN. Executable aliases resolve component by component in the
guest namespace: absolute symlink targets begin at guest `/`, relative targets begin at the
link's parent, and missing/non-directory components before `..` remain errors. Resolution
is bounded to 40 links. After that original-component walk succeeds, the resolved guest
path must equal the lexical registration key: aliases that change that key are rejected
with EACCES, matching pinned Waffle `0a9fe12b` and the Node host. Waffle's browser filesystem
does not implement symlinks. Admission returns the absolute canonical guest path, never a host
canonical path. Marker directories and access threads are owned and cleaned by the native
runtime. These traversal rules are an original Rust adapter, not copied filesystem code.

## Native process descriptor bridge

Class **Host feature**, **original adapters** in `crates/bunwasm-host/src/process/{mod,descriptors,wasi}.rs`
and the `runtime_proc` linker in `crates/bunwasm-host/src/slots.rs`. They implement the same
spawn request and packed wait/poll records as Waffle's `proc/{types,abi}.ts`, whose exact
revision is pinned by the consuming package. The Rust supervisor owns process/job ancestry,
typed outcomes and child threads; shared open descriptions preserve inherited and duplicate
pipe endpoint lifetimes. Weak Wasmtime stdio wrappers do not retain an endpoint after the
last process descriptor closes, so EOF/EPIPE is published by descriptor ownership rather
than by eventual `WasiCtx` destruction. After guest descriptor/context teardown, the native
supervisor publishes completion and removes safely finished orphan records whose direct
parent has already completed or been collected. Running descendants retain their shutdown
owner and ancestor signal authority; job leader outcomes remain independently consumable.
This original safe-completion fence matches Waffle's lifecycle contract without copying its
supervisor implementation.

The preview1 bridge intercepts process-owned `fd_read`, `fd_write`, `fd_close`, `fd_renumber`,
`fd_fdstat_get` and `fd_filestat_get`. It keeps preview1's blocking I/O and positive errno
contract while `runtime_proc` operations remain immediate and return negative errnos.
Filesystem descriptors remain owned by Wasmtime and are not transferable through this
spawn adapter. A virtual external-to-private descriptor map isolates them from arbitrary
process bindings, including preopen discovery, all fd-bearing filesystem/path operations,
and cross-kind renumbering. Closing process stdio never revives a hidden preview1 stream.
File handles reserve the same monotonic allocation space as process handles. Direct
`runtime_proc.read`/`write` share local filesystem handles and offsets with preview1,
including filesystem-backed stdio; synchronous native files/directories are immediately
ready in process polls. File I/O uses independently cached private-memory delegates, so
alternating the two ABIs never overwrites guest iovecs or changes a delegate's memory.
Adapter imports accept zero-page memories because descriptor initialization needs no bytes.
The bridge validates guest iovecs before observable I/O and delegates translated filesystem operations
to the existing Wasmtime functions. Delegation re-enters a small,
original generated Wasm wrapper that imports the guest's existing memory and the retained
preview1 function, then exports that memory and a forwarding call. A direct host-to-host
`Func::call` has no caller memory export for preview1 to inspect; the wrapper supplies that
Wasm caller context without copying the guest's linear memory. Each forwarded function is
instantiated lazily and cached per store. `poll_oneoff` merges non-consuming process readiness
with nonblocking filesystem/clock scans in a separate private scratch memory, preserving
guest subscriptions and checking pending signals between scans. Start-section imports can
find the guest's exported memory before instantiation returns. The original resource-limit
adapter in `crates/bunwasm-host/src/main.rs` bounds the guest and delegation instances to 40,
while retaining the guest's linear-memory limit. Shared input retries concurrent-reader
races instead of reporting false EOF; output flushes non-newline writes without replaying
accepted bytes. These are host-composition adapters, not
Wasmtime patches or copied Wasm modules. WASI record layouts and constants are interface
definitions, not copied wasi-libc code. No Bun, wasi-libc or
Wasmtime implementation is copied or patched by these new modules; the previously documented
Wasmtime `proc_exit` behavior and upstream revision remain in [Browser process service](#browser-process-service).

## Module preparation benchmark host

Class **Host feature**, **original adapter** in `scripts/bench-module-preparation.ts` (the
existing `.mjs` command is a TypeScript-entry shim). It uses the same `NodeProcessBroker`
and `createNodeProcess` adapters as the headless host: the controller remains responsive
on the main thread while the measured guest runs in a worker with real `runtime_proc`
imports and preview1 descriptor routing. The benchmark loads `wasmCaller` from the existing
`web/src/engine-host.js` through the original source wrapper, resolving its local imports
to file URLs. It keeps the plain-JS, await and TypeScript fixtures, fresh-path and cached-call
measurements; success, errors, interruption and a bounded deadline all stop the owned worker
and remove its fixtures. No Bun, Node, wasi-libc or third-party implementation is copied.

## Compression and archive adapters

Class **Port**, `crates/bunwasm-runtime/src/js/zlib.ts`. node:zlib follows Node's
`lib/zlib.js` (Node v26.7.0; Bun's `src/js/node/zlib.ts` at upstream
`9510e74152073d850a18758ca41114d8f214ffa6` is the same code over `$rust` handles):
`ZlibBase`, `processChunk`, `processCallback`, `processChunkSync`, the flush
buffers and `maxFlush`, `params`, the option validators and the Brotli and Zstd
parameter tables. Local changes: TypeScript classes instead of prototype
functions, a JavaScript `Handle` object in place of the C++ binding that calls
the native context once per write (`setImmediate` stands in for the thread
pool), and the sync convenience functions call the same loop in Rust
(`zlibConvert`) instead of building a stream, unless `info` asks for the engine.
The Brotli and Zstd constants are Bun's `ProcessBindingConstants.cpp` values.

Class **Port**, `crates/bunwasm-runtime/src/compression.rs`. `Handle` ports the
per-write logic of Bun's `src/runtime/node/zlib/Native{Zlib,Brotli,Zstd}.rs`
(Node's `node_zlib.cc`) at the same revision: one codec call per write into a
caller-sized buffer, gzip member and UNZIP detection, dictionary loading, and
Node's error messages, codes and errnos. Local change: Node's `unexpected end of
file` (`Z_BUF_ERROR`) for an unfinished Zstd frame at `ZSTD_e_end`, which Bun
omits (it returns empty output). `WebCoder` ports
`src/runtime/webcore/CompressionStreamCoder.rs`: steps bounded by
`max(highWaterMark, chunk length)`, trailing-junk and Zstd frame checks, and the
error mapping. Its off-thread path and native sink delivery are not ported. The
contexts call Bun's unchanged FFI declarations in `vendor/bun/src/zstd/lib.rs` and
`vendor/bun/src/brotli_sys/`, and zlib through the original declarations in
`src/zlib_ffi.rs`. Output bytes therefore match Bun's; Node's Chromium zlib differs
from both on larger inputs and after full flushes, while headers, flush markers and
small-input bytes match all three (tests/fixtures/compression-review).

Class **Port**, `third_party/zlib-ng/`: zlib-ng 2.3.3 (`ZLIBNG_VERSION`), the
release Bun pins in `scripts/build/deps/zlib.ts` (tag commit
`12731092979c6d07f42da27da673a9f6c7b13586`), copied from the copy bundled in the
`libz-sys` 1.1.25 crate. Only the portable C
sources, `arch/generic/`, the header templates and `LICENSE.md` are kept; gzip file
I/O, the one-shot `compress`/`uncompress` files (bunwasm-glue already exports a
`compress2`), CMake files and the SIMD kernels are omitted, and no file is modified. The
original `build.rs` adapter writes `zlib.h` and `zconf.h` from their templates with
Bun's substitutions and compiles them with Bun's defines plus `WITH_ALL_FALLBACKS`
(the portable kernels), since wasm has no SIMD dispatch.

Class **Port**, `third_party/brotli/c/` and `LICENSE`: Google Brotli 1.2.0 at
`028fb5a23661f123017c060daa546b55cf4bde29`, the revision in Bun's
`scripts/build/deps/brotli.ts`, unchanged except that `c/tools/` (the command-line
tool) is omitted. The original `build.rs` adapter compiles `common`, `dec` and `enc`
with `BROTLI_BUILD_PORTABLE`. The Rust `brotli` crate, the runtime's `miniz_oxide`
helpers and the crates.io `zstd` encoder are no longer runtime codecs.

Class **Host feature**, original adapters: `src/js/compression_streams.ts` drives
`WebCoder` the way Bun's `JSCompressionStreamShared.cpp` does (readable
high-water mark 1, a write settles once its expansion is read, cancel and abort
settle a parked step, an abort during close keeps the flush) and parses Bun's
`level` and queuing-strategy options; the `Bun.gzipSync` family and
`Bun.zstd*` wrappers in `bun.js`, `zlib.ts` and `natives.rs` call the same
contexts and Bun's own `bun_zstd::compress_append`/`decompress_alloc`;
`src/streams.rs` keeps the handle registry. `src/js/archive.ts` and
`src/archive.rs` are original: gzip tar input is decoded as the tar parser reads
it, `files()` reads each entry in 64 KiB fallible steps like Bun's
`Archive.rs`, and extraction streams entries to disk with the tar crate's
`Entry::unpack_in`. Expansion is bounded by Node's `maxOutputLength` for the
convenience functions, by read demand for streams, and by available memory
(a catchable out-of-memory error) for Bun's functions and `files()`, as in Bun.

Native fetch decodes Zstd HTTP bodies with the same `zstd-sys` library. The Node
host forwards raw Zstd bodies through the fetch head's `bodyEncoding` field to the
guest's DecompressionStream, because Node 26.7.0's decoders stop after the first
concatenated frame. A head without the field (browser HTTP, which uses its own
content decoder, and the runtime's virtual loopback) is exposed as-is.
Archives reuse `tar` 0.4.46 with default features disabled and the
[WASI extraction port](#tar-wasi-extraction). Other libarchive formats are not added.

## Tar WASI extraction

Class **Port**. `third_party/tar/` copies the published `tar` 0.4.46 package,
upstream `composefs/tar-rs` revision `fc459c149f83bf4daceaa52e17d351989002e1a9`.
Its MIT and Apache licenses are retained. Cargo resolves both runtime and installer
tar consumers through this local crate. Registry cache marker files are omitted.

`src/lib.rs`, `src/entry.rs` and the Cargo manifests change. The library enables
Rust's WASI filesystem extensions on WASI. Extraction creates symlinks with
`std::os::wasi::fs::symlink_path`. An original adapter sets symlink timestamps
through `wasi` 0.11's `path_filestat_set_times`, with no-follow lookup flags and
checked nanosecond conversion. `filetime` has no wasm implementation of that
operation. Permission application succeeds without changing mode bits because
WASI Preview 1 exposes no chmod operation. Upstream rejects these filesystem
operations on every wasm target, causing otherwise valid extraction to fail.
Other targets keep their original filesystem behavior. Header parsing,
destination checks, link checks and archive writing remain upstream code.

`src/entry.rs` and `src/archive.rs` also bound extension metadata: GNU long-name
and long-link records and PAX extension bodies are held in memory before their
member is parsed, so a body over 1 MiB is drained in 8 KiB copies and ignored, as
libarchive (Bun's tar reader) does; up to 1 MiB the record applies unchanged.
Upstream reads the declared body whole.

`src/pax_sparse.rs` is an original adapter for GNU PAX sparse 1.0 members, matching
the format produced by GNU tar and Bun's pinned `test/js/bun/archive.test.ts`.
The parser validates decimal map values, block order, logical size and stored
payload length, then builds the upstream `EntryIo::Pad` and `EntryIo::Data` list.
`src/archive.rs` dispatches PAX members to it. Existing GNU sparse parsing and the
upstream extraction and seeking paths remain intact. Other GNU PAX sparse
versions report an unsupported-format error.

## HTMLRewriter

Class **Host feature**, **original adapters** in `crates/bunwasm-runtime/src/html_rewriter.rs`,
`src/js/html_rewriter.ts`, the native table and global registry.
The runtime links the unchanged `vendor/bun/vendor/lolhtml` Rust crate at Bun revision
`cd95fa7a13b3f13be73e512b38ec111c1c228084`. The vendored crate is lol-html 2.7.2,
including Bun's token suspension support. No vendor file changes.

Each transform owns a parser session. Content handlers suspend the parser and return a
plain-data event. TypeScript invokes the registered handler, waits for its promise for a
Response input, then resumes the parser. String and buffer inputs remain synchronous and
reject handlers that need asynchronous work. Response inputs consume the source reader
incrementally, keep the native-consumer reader lock after completion, forward cancellation
and preserve handler rejection values. Tokens and
attribute iterators detach when their handler ends. The wrapper is original bun-wasm code.
Bun's corresponding implementation, `src/runtime/api/html_rewriter.rs`, depends on Bun's
JSC-specific generated classes and stream sinks and cannot run through the builtin loader.

`third_party/licenses/lol-html-LICENSE` is copied unchanged from that vendored crate.

## X509Certificate

Class **Host feature**, **original adapters** in `crates/bunwasm-crypto-sys/src/x509.rs`,
`crates/bunwasm-runtime/src/x509.rs` except the adapted portions below,
`src/js/x509.ts`, the native table and the Node crypto registry.

BoringSSL remains pinned by `scripts/sync-crypto.sh` to
`41bf9b59c2ebf277a7aa427e1ecad5cc80dd4d4f`. The Rust declarations call its existing
certificate, name, extension, key and signature functions declared in `include/openssl/`
`{x509,asn1,evp,bio,obj,stack,mem,err}.h`. These declarations contain no
copied implementation. Certificates retain owned DER bytes. Checks parse those bytes and
release their native allocations on every return. Public keys use the existing Node
KeyObject implementation via a SPKI export. No new host slot is used.

Bun's `src/js/node/crypto.ts` exports its native X509Certificate binding. That binding lives
in `src/jsc/bindings/JSX509Certificate*.cpp`, so it cannot be loaded as an engine-independent
JavaScript wrapper. The new TypeScript wrapper implements the same public certificate
contract using the shared native table.

## X.509 alternative name formatting

Class **Port**, **adapted implementation** in `crates/bunwasm-runtime/src/x509.rs`,
`alternative_name`, `general_name`, `ip_name`, and extension-list formatting.
The upstream source is Bun `src/jsc/bindings/ncrypto.cpp`, `IsSafeAltName`, `PrintAltName`,
`PrintGeneralName`, `SafeX509SubjectAltNamePrint`, and `SafeX509InfoAccessPrint` at
`cd95fa7a13b3f13be73e512b38ec111c1c228084`, inherited from Node's ncrypto.

The Rust translation uses BoringSSL accessors and owned strings instead of C++ BIO
writers and JSC strings. It retains JSON-compatible quoting for names containing commas,
quotes, controls or non-ASCII IA5 bytes. Distinguished names keep UTF-8. This prevents one
certificate name from looking like multiple alternative names. BoringSSL's unsupported
otherName, X400 and EDI names retain the upstream unsupported descriptions.

`third_party/licenses/node-X509-LICENSE` retains the Node and Joyent MIT notices.
The two license sections are copied unchanged from Node v26.7.0 `LICENSE`; no Node
implementation is taken from that version.

## Certificate regression fixtures

Class **Port**, **copied upstream fixture data** in `tests/fixtures/crypto-x509/`.
The sources are Bun `test/js/node/test/fixtures/keys/{agent1-cert.pem,agent1-key.pem,
ca1-cert.pem,ca2-cert.pem}` and `test/js/node/test/fixtures/x509-escaping/{alt-0-cert.pem,info-2-cert.pem}`
at `cd95fa7a13b3f13be73e512b38ec111c1c228084`.

The PEM bytes are unchanged. `alt-0-cert.pem` is named `escaped-san.pem`, and
`info-2-cert.pem` is named `unknown-access.pem` locally.
They are public test data, including a test private key. The standalone TypeScript fixture
is original and checks the real wasm parser, certificate names, fingerprints, signatures,
KeyObjects, issuer checks and legacy fields on every engine.

### Certificate check-option regression fixtures

`tests/fixtures/crypto-x509-options/{names,email-only}.pem` are original self-signed
P-256 certificates generated with OpenSSL for PR #41 review. They contain a
fallback common name and either DNS/email SANs or an email-only SAN. No upstream
source or production certificate is copied. The generation key is disposable;
only the public certificates are retained. The fixture runs unchanged on Bun and
Node and covers the five hostname options and standalone issuer metadata.

## X.509 hostname option matcher

Class **Port**, **adapted implementation** in
`crates/bunwasm-runtime/src/x509_hostname.rs` and `x509.rs::check_host`.
The upstream is Bun `src/boringssl/lib.rs`, `match_hostname`,
`openssl_valid_pattern`, `match_dot_subdomain`, and `Bun__X509__checkHost`, at
`cd95fa7a13b3f13be73e512b38ec111c1c228084`.

BoringSSL's pinned headers define ALWAYS_CHECK_SUBJECT, NO_PARTIAL_WILDCARDS,
MULTI_LABEL_WILDCARDS and SINGLE_LABEL_SUBDOMAINS as zero compatibility macros.
Passing OpenSSL's bits to X509_check_host cannot implement these options. Bun
uses a Rust matcher for the same reason. The adaptation retains its OpenSSL
matching path and numeric flags, removes the TLS-only mode and BunString output,
and uses our existing BoringSSL accessors and owned UTF-8 names. SAN parsing
errors suppress subject fallback; an email-only SAN does not suppress a CN
hostname match. The BoringSSL source remains unchanged.

## Missing executable errors

Class **Host feature**, original adapters. `crates/bunwasm-runtime/src/js/spawn.ts`
consumes generic negative WASI errno from `runtime_proc` admission. Bun spawn and
spawnSync throw; Node emits error then close without spawn or exit, preserves requested
piped streams, and adds syscall/path/spawnargs. Node spawnSync returns null status
and no output array for failed admission. Arbitrary abort reasons, including null,
remain unchanged. The synchronous rejection tests use the same generic fake service
as the rest of the spawn facade tests.

The former Bun-only `SubprocessHost`, startup supervisor and startup-probe helper
are removed. Waffle owns process launch and worker lifecycle. Both `wait` and `wait_job` consume an eight-byte kind/value result from Waffle
`a0a0f8794cde02410a11be38771b31cdbd3af89a` (`proc/{types,abi,outcome}.ts` and
`proc/worker-{client,abi}.ts`), shared by the root, web and sandbox consumers. START_FAILED
is kind 2 with a positive WASI errno: ENOENT, EACCES, ENOTDIR, ENOEXEC, ENOMEM, EAGAIN
or EIO. Original Rust guest/native bridges and `spawn.ts` preserve this distinction;
real exits 126/127 remain ordinary exits. Native setup failures release their descriptor
snapshot before publishing this result, and invalid output memory never consumes a wait.
The configuration adapter also surfaces typed setup errors instead of empty diagnostics.

Bun asynchronous startup rejects `exited` and calls `onExit` with the error; Bun synchronous
startup throws only after descriptor cleanup. Node reports error/close with code, errno,
path, syscall and spawnargs. Original tests cover all seven failures plus ordinary126/127.
Node's spawn event uses non-consuming generic `start_status` and CHILD_START (poll
kind 6), not child output or terminal completion. A successful observation fires spawn
once and drops the startup subscription; all seven failure-ordering tests are enabled.
A live-child test writes stdin in its spawn listener before any output or completion.
Native entry and terminal selection share one lock, so a canceled launch cannot enter
`_start`. Node WASI validates exports and completes host setup before marking entry.
The Node host imports Waffle's shared `startFailure` normalizer through the public
`waffle/proc` export; the package owns errno normalization rather than a copied local mapping.
These guest, native and Node bridges are original adapters; no upstream implementation
is copied here.

Behavior references at Bun revision `5e0baa66516f3af00b008cdf1521c681317741e8`
are `src/runtime/api/bun/js_bun_spawn_bindings.rs::throw_command_not_found`,
`src/js/node/child_process.ts`, `test/js/node/test/parallel/test-child-process-spawn-error.js`,
`test/js/node/test/parallel/test-child-process-spawnsync.js` and the spawn-failure
close-event tests in `test/js/node/child_process/child_process.test.ts`.

<a id="web-worker-adapter"></a>

## Global Web Worker adapter

Class **Host feature**, original adapters. `crates/bunwasm-runtime/src/js/web_worker.ts`
implements the global `Worker` constructor and the worker-global message API.
Its Web boundary converts transfer sequences before validating transferable objects,
duplicates, detached buffers, marked objects and WebAssembly memory. Callable
iterables and callable options bags participate in WebIDL object conversion. Rejections
match host Bun 1.4.2 error classes and messages before serialization or detachment.
The host engine exposes the existing memory-buffer classifier from the original
TypeScript adapter in `web/src/buffer-transfer.ts` for this boundary check.
It wraps the separate-guest execution, clone, port, reference and termination
contracts in `worker_threads.ts`. Port packets retain transferred ports for
web events while Node listeners and synchronous receives still return the data. `web.js` installs the constructor and blob URL
entry points. `web/src/worker.ts` captures the physical browser worker sender
before the guest installs its own `postMessage`. After the Waffle layout split,
the Bun worker passes captured host messaging and event methods into the generic
bootstrap, so guest globals cannot replace the physical worker transport. The original `workerSource`
data native calls Bun's Rust transpiler for blob entries, including TypeScript
File names. The shared worker initializer installs worker globals and sets `Bun.isMainThread` to false. Web entries import preloads before the requested module.

The original adapter in `crates/bunwasm-runtime/src/modules.rs` marks entry-body
startup through an import-meta hook.
The TypeScript worker initializer opens its incoming port at the next microtask,
after synchronous entry code installs handlers. Eval entries mark startup after
their generated preloads. This prevents delivery during asynchronous module
loading and still permits message handling during top-level await.

The reference contracts are Bun's `src/js/node/worker_threads.ts` and
`src/jsc/bindings/webcore/Worker.cpp` at the pinned revision in this ledger's opening
paragraph. Their implementation depends on JavaScriptCore native bindings and
cannot run through our portable builtin loader. This adapter copies no upstream
implementation. It adds no host ABI slots and leaves browser module serving
unchanged.

`tests/fixtures/web-worker` exercises URL entry points, options, transfer lists,
worker-global events, preload, errors, natural close, termination and nested
workers. `web/tests/browser-web-workers.ts` runs the same fixture in Chromium and
WebKit on every engine. Cross-guest shared memory remains unsupported by the
existing transport. Object URLs are local to their creating guest and their
contents are captured when constructing a worker.

## Foreign lockfile migration

Class **Host feature**. Original adapters in `crates/bunwasm-runtime/src/install/migration.rs`
and the shared writer in `install/mod.rs`. They use the existing Bun data parser,
workspace discovery and resolver. The adapters remain original host code. Registry
comparison, removal of URL authentication, external-transport integrity checks and
Berry optional-edge classification adapt the corresponding rules from Bun at
`5e0baa66516f3af00b008cdf1521c681317741e8`:

- `src/install/migration.rs` and `src/install/migration/npm_lock.rs` supply schema and source validation rules.
- `src/install/yarn_berry.rs` supplies registry precedence, registry identity checks and `dependenciesMeta` classification.
- `src/install/pnpm.rs` supplies importer and link-target validation rules.
- `src/install/lockfile/Tree.rs` supplies ancestor visibility and finite placement semantics.
- `src/install/integrity.rs` supplies the supported hash algorithms, strongest-digest selection and SRI padding used by the portable verifier.
- `src/install/npm.rs` and `src/install/NetworkTask.rs` supply configured Bearer/Basic authorization and registry-origin selection rules, checked against native Bun 1.4.2 for archives outside the metadata path.

The local implementation uses serde values and the portable filesystem rather than
Bun's package-manager graph. Unsupported selection rules fail before publication.
No vendor source or patch changes. The original request adapter now owns URL
normalization for migration and ordinary installation. It drops URL userinfo,
rejects transport queries, and keeps configured authorization out of URLs and lock
records. Host error text and optional warnings use the credential-aware redactor.
The lock writer checks decoded strings for embedded npm authentication and
configured secrets before publication. The original cache adapter uses the same
check before persistence or reuse. Native and TypeScript host redirect adapters
validate package destinations and remove sensitive headers on full-origin changes.
Host tracing prints metadata sizes rather than header values or payload text.
These redirect, trace and decoded-metadata guards are original adapters. The
portable verifier implements SHA-512, SHA-384, SHA-256 and SHA-1 and compares decoded
digests, including Bun's serialized padding for SHA-256 and SHA-384. Malformed
nonempty integrity rejects rather than weakening the input to an absent checksum.
The text format follows Bun's `src/install/lockfile/bun.lock.rs`; selected references
and bin representations are checked against native Bun rather than inferred from
pretty JSON. Registry metadata can fill omitted bin, platform and script fields,
while the original lock's checksum takes priority.

`tests/install/migration.ts` reads public fixtures and recorded metadata under
`vendor/bun/test/cli/install/migration/` at the Bun pin. It uses unchanged npm,
classic Yarn, Berry and pnpm fixtures, plus documented reductions and two small
snapshot-reference regressions. Files are copied only into owned test scratch.
No copied fixture or third-party implementation is checked into this change.
The replay combines the existing app-matrix cache and Bun's recorded
`registry/packages` and `yarn/npm-metadata.json`; its namespace has no external network route.

Logical install names stay separate from resolved package identities. pnpm's
full snapshot reference selects its edges before the peer context is removed
from serialized dependency values. Workspace roots and members seed traversal.
Git and direct tarball dependency protocols fail before any converted lock is
published. A valid classic Yarn resolved SHA-1 fragment becomes an SRI value.
The [validation notes](lockfile-migration.md) distinguish exact native matches,
intentional fixes to older native behavior, and the pinned native canary used for strict Berry goldens.


## Migration archive fixtures

Class **Host feature**. `tests/install/archives/abbrev-{1.0.4,1.1.0,1.1.1}.tgz`
are unchanged npm release archives from
`https://registry.npmjs.org/abbrev/-/abbrev-<version>.tgz`. Each is pinned by the
integrity recorded in Bun's
`test/cli/install/migration/npm-arborist/workspaces-conflicting-versions-virtual/package-lock.json`
at `5e0baa66516f3af00b008cdf1521c681317741e8`. The archives retain their upstream
license files. There are no local changes. Keeping these 6,434 bytes lets the
workspace conflict regression extract and import all three recorded packages
without contacting a public registry.

## Caller-owned Bun package adapters

`src/{index,bun-adapter,assets,guest-asset.generated,worker-entry}.ts`, `build.ts`,
`prepare.ts`, and `scripts/{guest-artifact,publish-guest}.ts` are original bun-wasm
adapters and tooling, not copied or adapted upstream implementations. They register
Bun names and executable markers on the caller-owned Waffle runtime, export the existing worker without demo
code, verify decompressed guest size and SHA-256 before compilation, and publish
content-addressed guest objects without replacing differing content. Process launching
uses the generic `runtime_proc` bridge. The default descriptor points to the
browser-engine guest built from implementation merge
`06e089070491d0e0222b131425167ef08ec786c3`; its 15,174,690 decompressed bytes hash to
`2a7dafbf3396f8472adffcf7e906266fa9df7dc5e185108102e2706a28a08cfc`.
Publication verified raw gzip metadata, immutable cache directives, wildcard
cross-origin access, decompressed size and SHA-256 before descriptor generation.
The external-runtime gate has an explicit published-default mode that supplies
only the worker URL, asserts exactly one public guest request without a local
fallback, and executes the real Bun process scenarios. QuickJS/JSC remain
explicit module/asset opt-ins; neither was published by this follow-up.

Waffle is consumed unchanged as a pinned Git peer/development dependency; the package
does not embed its implementation or create a second runtime. Existing worker and net
imports use explicit extensions for strict module resolution. No upstream patch or
copied implementation was introduced by this packaging work.

## Quality fixes in adapted source

The quality pass keeps Bun at `9510e74152073d850a18758ca41114d8f214ffa6`
and preserves the revisions already recorded above for Node and other ports.
It formats authored Rust under `crates/`, including the adapted bundler/dev-server
facades, compression, X.509 and installer code. Clippy fixes replace needless
borrows, explicit closures and manual loops with equivalent standard operations.
The Node zlib port and other mixed runtime factories lose unused bindings and
get explicit names for intentionally unused ABI arguments. No upstream patch or
generated bundle changes. These are maintenance changes to the existing ports,
not newly copied implementations or upstream bug claims.

The unchanged Bun incremental graph, packed map and serialized failure modules
remain upstream-owned even though authored facades include them by path. Local
attributes document that boundary instead of silencing all Rust. Host-only
unused ABI fields are identified separately from WASI callback code.

## Quality checks and original adapters

The quality runner, failure probes, lint/unused/clone configurations, TypeScript
projects and CI wiring are original bun-wasm tooling. Existing original package,
filesystem, subprocess, shell, native-stream, crypto and browser test adapters
get typed test doubles, checked entrypoints and named control-flow helpers.
The preview WebSocket declaration describes our bundler's export of the existing
classic-script factory; it does not import another WebSocket implementation.
The JSC Rust adapter retains its raw engine-value API, with a specific documented
Clippy exception for those engine-owned handles. The source ledger's prior
classifications and upstream paths still apply to each mixed file.

Host builds now link the existing native glue and bundler hooks too, so workspace
examples and tests resolve the same ABI symbols as WASI builds. Machete exceptions
name dependencies referenced only by unchanged path-included Bun modules. Browser
fixtures keep consumer-local build inputs but leave Playwright profiles under the
short host temporary root, avoiding Chromium Unix-socket path limits.

## Native-host XML and optional hooks

`crates/bunwasm-glue/src/native_host.rs` is an original scalar adapter for the
native XML kernel ABI. Its indexing rules follow
`src/parsers/xml_index.rs` and `src/jsc/bindings/highway_xml.cpp`, and its buffer
contract follows `src/highway/lib.rs`, all at Bun revision
`9510e74152073d850a18758ca41114d8f214ffa6`. It retains tag state, encoded
noncharacters and UTF-16 surrogate state across chunks without linking Highway's
C++ SIMD implementation. Tests cover both byte and UTF-16 chunk boundaries.
WASI still selects Bun's existing scalar producer and does not link this module.

The same host-only module returns unsupported from Bun's optional Linux tracing
hooks. The original macro hook in `crates/bunwasm-glue/src/extra.rs` returns
`MacroFailed`, matching the declaration in Bun's `src/js_parser/lib.rs` at that
revision. It does not claim to evaluate JavaScript macros. These hooks make
workspace examples and test binaries link rather than excluding them from the
quality gate. They do not add an upstream patch.

The quality gate runs strict target Clippy for the supported QuickJS and
browser-engine CLI builds for `wasm32-wasip1` with WASI SDK 34.0. It explicitly
selects every authored production dependency and denies warnings without the
build environment's cap. A temporary Clippy-only violation in the actual WASI
POSIX library must fail before its original bytes are restored. This original
wiring does not claim that JSC/tools can build without their generated
WebKit/Yarr prerequisites. The same change removes two unused original graph
facade methods, the now-stable C variadic feature attribute, and two needless
borrows in the browser-engine paths. Shared tool parsing returns its existing
three results as a tuple, so detecting a subcommand does not require retaining
an unread named payload type or a dead-code exemption.

## JSC prebuild inputs

Class **Host feature**, original build adapters in `jsc/common.sh` and
`scripts/jsc-inputs.test.ts`; no upstream source is copied or changed. WebKit stays
at `3d3257150c40a1aabdc5f8b48d5b33d0413674cb`. The prebuild stamp fingerprints
effective compiler, SDK and include/link environment inputs rather than all of
`env.sh`, whose unrelated workstation scratch settings cannot change the engine.
Existing script, configuration, shim and tool-version fingerprints remain.
Staging compares configuration bytes before copying, preserving an unchanged
injected header's timestamp instead of recompiling every dependent C++ object.
Regression controls prove scratch-policy edits leave the stamp unchanged,
compiler/header changes invalidate it, and identical staged files keep their
timestamps. Stamp refresh still runs the normal incremental build; no check is
bypassed.

## Vendor source synchronization

Class **Host feature**, original `scripts/sync-bun.sh` orchestration and
`scripts/sync-bun.test.ts` fixtures; no upstream implementation is copied. The
pinned Bun revision and checked-in patch series remain authoritative. Existing
clones and linked worktrees (whose `.git` is a file) must be clean before sync.
An isolated Git index derives the desired tree from every checked-in patch;
matching shared `wasm` history can be reused, while a stale ref is reconstructed
in an owned disposable worktree without resetting another checkout's branch.
That temporary worktree and index are removed on both success and failure.
`--source-only` verifies source without downloading dependencies or running
codegen, and `--bun-dir` supports an explicit source checkout. Regression tests
cover an old detached worktree, a stale shared ref, repeat sync, cleanup, and
refusal to overwrite tracked or untracked work.


## Process startup and executable identity

Class **Host feature**, original guest, browser, native and Node adapters; no
upstream implementation is copied. Async spawn observes nonconsuming startup
status before every consuming wait, including kill probes, and keeps a pending
startup record alive until entry or startup failure is decided. Regression
coverage exercises a fast exit followed immediately by Node `kill(0)`. A synchronous
probe caches entry but does not emit Node's `spawn` event; asynchronous polling emits
it before `exit`, including for listeners attached later in the probe's turn.

Hosts publish the absolute admitted executable through host-owned
`BUNWASM_EXEC_PATH`, independently of the caller's preview1 argv[0]. The guest
captures that as `process.execPath`; `process.argv0` retains the caller argument.
Worker, fork and self-spawn therefore cannot switch engines or fail merely
because a custom environment removes Bun from PATH. Native, Node and browser
fixtures exercise missing and opposite-engine PATHs. Hosts canonicalize relative and
`..` executable names only after original-component admission succeeds, preserving
missing/non-directory errors before `..`. Relative-launched children change directory
and then self-spawn and create Workers using the same admitted engine. The generic
browser process harness also creates real absolute marker files, enrolls child pipe
identities, uses nonconsuming signal/job observations, and asserts typed startup
failures; the generic ABI harness separately tests consuming waits.
Node children select the
same tool module as root lint/format commands. A failed browser worker cannot
be adopted as a running root after asynchronous executable-marker preparation.

Rust CI runs all workspace library and binary unit-test targets with the default
QuickJS host engine. The transpiler's example is a WASI executable rather than a
host test; the POSIX crate is cfg(wasi). Environment defaults remain workstation
paths but honor CI-provided toolchain and scratch locations.

The external-runtime browser gate uses the broker's own root filesystem fence,
not a redundant callback through the guarded public filesystem after disposal
starts. All inherited-fd3 libc controls still execute as explicit expected
failures, with exact ENOENT/EBADF diagnostics and verified teardown, until the
patched wasi-libc follow-up lands.

The Waffle core budget is 7,680 B gzip, matching its upstream budget; this pin
measures 7,516 B. Tagged process directory/control and startup value primitives
remain included in the startup byte totals. Supervisor, registry, table, worker
service, pipes and interrupt rewriting still cannot load before first use.

## Filesystem vectored reads

Class **Host feature**. `crates/bunwasm-runtime/src/js/node_fs.js` adds original
`readvSync`, callback `readv`, and `FileHandle.readv` adapters over the existing
Rust `read` native. No Bun or Node implementation is copied or adapted. Public
behaviour is measured against Bun 1.4.2 (`744846f84`) and Node 26.7.0. Positively
identified regular files read one view at a time, stopping at the first short
read or EOF; subsequent explicit positions advance only by committed bytes.
Errors after progress return the committed prefix. No allocation or native read
request uses the vector's combined capacity: 1024 aliases of one 4 MiB view over
an eight-byte file stop after the first view-sized request.

Non-regular descriptors (pipes, terminals and sockets), and descriptors whose
metadata is unavailable, perform exactly one read capped at 64 KiB, then scatter
its possibly short result in vector order. This avoids blocking on a second read
after filling an earlier view. It also bounds the sequential process-stdin
waiter's staging allocation to 64 KiB; stdin keeps EAGAIN, saved async context,
EOF and errno handling without waiting for more input after progress. The JSC
C API explicitly does not guarantee `JSObjectGetTypedArrayBytesPtr` pointers
across subsequent API calls (`JSTypedArray.h`, WebKit
`3d3257150c40a1aabdc5f8b48d5b33d0413674cb`), so this adapter does not collect
unpinned engine pointers for a zero-copy native iovec call.

At most 1024 views participate, while every supplied view is validated. Writes
stay within each borrowed view and leave bytes after EOF unchanged. Positioned
reads retain the shared open-file cursor. Only nonnegative safe integer positions
select a positioned read, matching Bun's observed coercion. Callbacks deliver the
original array on a later turn. Explicitly positioned stdin keeps the native
positional-read path rather than silently discarding its position.

Bun returns zero for an empty vector `[]`, including a closed positive fd,
without issuing a native read. Node returns EINVAL instead; this known difference
is excluded from the shared Bun/Node parity cases. Both validate fd argument
shape, and a nonempty vector containing only empty views still validates the
actual descriptor. A closed FileHandle rejects even `readv([])`. Counted native
fixtures exercise short reads, overlapping and offset DataViews, EOF, argument
ordering, 1024 large aliases, bounded native requests and callback identity.
A production-factory subprocess fixture uses real kernel pipes with the writer
held open: both a short first view and a completely filled first view must return
without another read. The parent enforces a deadline and owns writer closure,
child termination and reaping. Separate native-reference fixtures keep the
shared behaviour and Bun-only empty-vector contract apart; those fixtures own
and remove their temporary input files. Browser acceptance adds real inherited-file
positioned/sequential cursor checks and process-stdin short-read/EOF scattering,
including mixed offset views and callback identity. The external root retains
its final cursor check and owns all opened descriptors.

## Patched sysroot and native descriptor bridge

Class **Port**, with an original local build wrapper and native runtime adapter. The libc input is
not copied into this repository: Waffle 0.0.53 at `f6017d12f59c81dae75eece5a6cb62c0470d166e`
builds wasi-libc revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` from the installed
`waffle/scripts/build-wasi-libc.sh`. Its `preopen-scan.patch` skips occupied inherited descriptors
only when `fd_fdstat_get` succeeds and stops on the first real BADF. `scripts/build-wasi-sysroot.ts`
keys reuse on the actual builder and patch content, SDK VERSION, compiler/archive-tool binaries and
versions, host build tools, effective compiler environment and SDK overlay targets, with an integrity
hash of the built libc. Waffle package revisions remain provenance rather than cache inputs: an
unrelated process-only revision reuses the identical receipt, as the package regression proves. A
nonmatching receipt is rejected outright, without upgrades or compatibility handling. The wrapper
claims an atomic output lock, stages next to the destination for same-filesystem atomic publication,
and refuses stale or caller-owned outputs. Reuse verifies the SDK overlay targets against the selected SDK, even
when two SDK directories have identical VERSION files. It symlinks only
unchanged SDK C++ headers and noeh libraries; CRT, libc and emulation archives come from the
patched sysroot. Every guest and native C/C++ consumer receives that sysroot explicitly, while
Rust self-contained libc remains disabled. The JSC/ICU side uses the same receipt boundary:
`jsc/build-icu.sh` fingerprints the ICU source, wasi-sdk VERSION, patched sysroot receipt, compiler
versions, effective host compiler commands and paths, compiler/include/linker environment, and build
script before accepting an existing cache; a failed compiler probe or missing or mismatched receipt on a
nonempty cache is an error rather than a silent reuse of older libc inputs. `jsc/common.sh` extends
the JSC prebuild fingerprint with that receipt and the effective toolchain, and `scripts/build-bun-jsc.sh`
requires the matching stamp before linking a guest. Each guest build also checks that the clean
imported Bun tree matches the checked-in patch series before compilation. Its final optimized Wasm
gets the shared [guest build receipt](guest-build-receipts.md), recording the vendor commit/tree,
patched-sysroot receipt hash and exact artifact hash/size. The build refuses a source or input-receipt
change before writing that sidecar; browser acceptance and publication can consume the same format.

`crates/bunwasm-runtime/src/natives.rs` is original bun-wasm code, not a copied wasi-libc or Node
implementation. Its open-file table stores real descriptors, allowing inherited fd3/fd4 resources
to use the same read/write/fstat/ftruncate namespace and preserving shared open-file cursors. Empty
reads and writes validate descriptors, negative closes return EBADF, interrupted writes retry, and later failures return committed partial
progress. Direct writes flush both output streams first because inherited descriptors can alias
stdout or stderr. Native inherited fstat preserves the libc mode, including pipes and devices.
On WASI, preview1 has no FIFO tag. After the ordinary fstat capability check, the original
adapter consults `runtime_proc.fd_kind` and restores FIFO bits only for an explicit pipe kind.
UNKNOWN remains unknown rather than becoming a pipe. Device, socket and filesystem modes
and metadata capability errors remain intact. Waffle #34 grants FD_FILESTAT_GET to both pipe endpoints; inherited
descriptors keep those exact rights, so the real pipe-fstat controls succeed without bypassing
metadata capability checks. No upstream implementation or new binding dependency is copied.
The original `src/js/node_fs.js` Stats predicates test those type bits rather than hard-coding false.
Its public readSync and callback read validate buffer/offset/length arguments, then return zero before
invoking the native for a zero-byte request, as native Node and Bun do even on a closed descriptor.
A zero-byte request allows an offset beyond the buffer, and follows Bun in ignoring its position.
Direct native empty reads still validate the descriptor.
FileHandle.read checks the handle's closed state first, so closing a handle cannot be hidden by that
public short-circuit. A parity table distinguishes these reads from empty writes, which still fail
with EBADF. These are original adapters, not copied Node or Bun implementations.
The browser process controls create a real filesystem file and inherited pipe, verify shared open-file
cursors and pipe/device metadata, reject empty writes to closed descriptors, and preserve buffered
output ordering across direct fd aliases in Chromium, Firefox and WebKit. The package installer uses exclusive marker creation and rolls back only paths
it created. A borrowed public FilesystemClient observes each mutation's own completion, including
exclusive-create EEXIST, and is disposed after success or failure. The page-side resolvePath ordering
primitive makes earlier undrained writes visible without consuming the caller-owned sticky failure.
A matching concurrent marker is shared; unrelated page failures remain available to the caller's
explicit drain in either request ordering. The formerly expected-failing libc controls are now
strict successes: all 18 scenarios pass
without retries in each of Chromium, Firefox and WebKit for browser, QuickJS and JSC artifacts.
This supersedes the historical expected-failure notes for earlier pins below and above.

Waffle #31 in this pin captures host intrinsics and validates shared-view identities. The measured
core closure is 24,744 B minified / 8,073 B gzip; the core gate is now a tight 8,192 B gzip.
The captured-intrinsics module is classified with eager reservation/control primitives, not the
lazy process supervisor. Test-only wait, notify and outcome instrumentation uses module injection
or a pre-import fixture observer; no production mutable hook or export was added.

## CMake toolchain cache preflight

Class **Port**, implemented in the original build boundary. `scripts/check-cmake-cache.cmake` is a
read-only, fail-closed validator for existing Ninja CMake build directories. Before BoringSSL or
JavaScriptCore configure/build, it resolves the recorded C and C++ compiler paths, toolchain file,
CMake system and processor, compiler target flags in `rules.ninja`, and effective compile/link
sysroots, including `CMAKE_SYSROOT_COMPILE` and `CMAKE_SYSROOT_LINK` overrides. Native builds reject
an unexpected toolchain or sysroot; WASI builds require the requested paths to match and exist. A missing or malformed cache is rejected with a fresh-directory diagnostic; a fresh
directory is allowed to configure normally. The validator never edits or removes the caller's cache.
`crates/bunwasm-crypto-sys/build.rs` checks before configure and build; the original shared shell
adapter `scripts/check-wasi-cmake-cache.sh` covers `jsc/configure.sh`, `jsc/build.sh`, and
`scripts/real-runtime-network-tls.sh` before shim, configure or Ninja work. Regression fixtures use
actual C/C++ Ninja caches, cover matching reuse and compiler/toolchain/target/system/processor/
sysroot mismatches, deleted toolchain files, incomplete metadata, and byte-for-byte preservation.
Build-command sentinels verify the real shell entry points refuse mismatches without launching
compilers, Ninja or services. Real configure probes use the existing descendant-safe command
wrapper with a 15-second deadline inside a 30-second integration-test budget, accommodating
cold or contended compiler discovery without unbounded waits.
This is build safety for the wasm port, not a copied CMake implementation.

## Node startup diagnostic drain

Class **Host feature**. `web/scripts/node-spawn.ts` is an original Node broker
adapter consuming Waffle's public `waffle/browser/diagnostic` export at
`0a9fe12bf73cce81047999d0499543dfe0d9e513` (0.0.46, MIT), implemented upstream in
`browser/diagnostic.ts`. The former local adaptation of that file from
`a0a0f8794cde02410a11be38771b31cdbd3af89a` is deleted; no diagnostic implementation
is copied or adapted locally. Positive writes reset the five-second no-progress
bound, EAGAIN yields instead of blocking, and errors identify the unwritten span.
Thrown writer exceptions normalize to WASI EIO; negative write results retain
their errno. The Node broker returns the shared drain to the supervisor's
exactly-once startup sink and honors its active predicate, so disposal cancels
delivery before descriptor release. Native stdio `tryWrite` performs one
immediate write rather than calling the blocking preview1 helper. Tests cover
partial writes, delayed progress, competing error/exit notices, disposal during a
blocked diagnostic, writer exceptions and the exported stall deadline. Waffle
#24's post-entry browser diagnostic delivery is included in this pin.

This pin includes Waffle #23's transactional inherited-binding rollback, which is
now enabled in the shared unit/browser control, and #27's exactly-once startup
sink ownership and cancellation. The core allowance changed from 7,168 to
7,680 B gzip without removing code. The cbb138b5 core measured 7,454 B; a0a0f87
measures 7,516 B (23,106 B minified). The deliberate upstream additions are #19
(inherited fd3 support), #22 (startup observation), and #23 (transactional
rollback); these primitives remain measured. #27's diagnostic service remains
lazy. The 0.0.44 follow-up consumes the shared public drain and removes the Node
adaptation; historical measurements above identify their original pins.

At `b7dded1e` the core remains 23,106 B minified / 7,516 B gzip, below the
unchanged 7,680 B gate. The web split graph is 1,146,609 B minified / 353,616 B
gzip; its light initial graph is 1,272,421 B / 390,095 B. Sandbox totals are
1,198,366 B / 374,690 B, with initial graph 1,324,156 B / 411,160 B. These
same-source gzip-level-9 measurements include all tagged process/startup
primitives and the upstream post-entry diagnostic additions; no budget was
raised and the process supervisor remains lazy.

The 0.0.46 consumer follow-up pins every Waffle dependency and lockfile to its
#33 merge, `0a9fe12bf73cce81047999d0499543dfe0d9e513`. That upstream change fixes
job-completion collection racing with tagged-cell retirement, including the
sealed-but-not-retired losing-waiter interval. Tagged retired capabilities still
report ESRCH; an already collected wait reports ECHILD. Bun's failure-only Wasm
fixture keeps recording the exact wait return and untouched result bytes, but
the temporary Firefox nested-child exception is removed: this failure is fatal
in every browser, with no retry. The real inherited-fd libc controls remain
explicit expected failures until the separate patched-sysroot follow-up. Waffle
#32's intrinsic and source-quality changes are also included; no upstream source
is copied into this consumer.


## 0013 strict WASI lint boundaries

Class **Port**. Upstream remains Bun
`9510e74152073d850a18758ca41114d8f214ffa6`; this patch changes only the WASI port.

- `src/bun_core/util.rs` restores Unix-only reload/spawn blocks. WASI keeps its
  explicit unsupported-reload arm and the existing unsupported-spawn result,
  without entering an unreachable native wait path.
- `src/bun_core/Global.rs` explicitly consumes the unused WASI thread name and
  declares `quick_exit` only on its native callers' targets.
  `src/bun_core/debug.rs` limits the frame offset alias to its x86_64/aarch64 users.
- `src/errno/wasi_errno.rs` drops an unused trait import. `src/sys/copy_file.rs`
  and `src/sys/lib.rs` match native-only imports, directory-entry decoding and
  extended-attribute helpers to their consumers' cfgs.
- `src/threading/ThreadPool.rs` matches `force_spawn` to its threaded caller's
  cfg. `src/threading/Futex.rs` limits the single-thread wake helper's visibility
  to its parent, matching the other platform implementations.
- `src/crash_handler/lib.rs` excludes a native-only import and explicitly
  consumes the report URL on WASI, where automatic crash reporting is disabled.
- `src/io/lib.rs` and `src/io/posix_event_loop.rs` exclude unused native imports.
  Their specific native poller logger, descriptor accessor, packed pollables,
  dispatch helpers and unused WASI waker accessor receive WASI-only `dead_code`
  allowances. `src/watcher/Watcher.rs` and `WatcherTrace.rs` do the same only for
  native filesystem-event buffers, callback, trace and merge/dispatch helpers.
  These declarations remain type-checked. No whole module, authored crate or
  warning category is capped globally, and no Clippy lint is disabled.


## Descriptor kinds and storage modes

Class **Host feature**. These are original adapters, not copied or translated upstream code.
The matching contract is Waffle main `f6017d12f59c81dae75eece5a6cb62c0470d166e`, specifically
`proc/abi.ts`, `core/descriptors.ts`, `fs/vfs.ts` and `browser/shared-fs.ts`. The root package,
web page and sandbox pin that exact revision together, including their lockfiles.

`crates/bunwasm-runtime/src/host.rs` imports `runtime_proc.fd_kind`. The original descriptor
metadata adapter in `natives.rs` retains libc fstat and its rights checks before restoring the
missing FIFO type for kind 1 only. The native Wasmtime adapters in
`crates/bunwasm-host/src/process/{descriptors,mod,wasi}.rs` inspect the effective descriptor
namespace without reading a payload or moving a file cursor. Closed descriptors return BADF;
files, directories, terminals and runtime pipes remain distinct through duplication and remapping.

`web/src/main.ts` and `sandbox/src/main.ts` use the public `fast|safe|memory` mode contract.
Their outer startup handlers share `web/src/startup.ts` to expose typed failures even when
construction fails before a filesystem exists. Both pages retain the existing workspace
names and never switch stores on failure. The original editor-gate fixture in
`web/tests/fixtures/startup-filesystem.ts` selects Waffle's supported `whenBusy: "wait"`
policy for an explicit fast-mode control. It does not expose a product backend selector or
alter default takeover behavior; the real page and filesystem worker still own waiting,
recovery and persistence.
The old physical-store selector is removed from product pages. Conformance fixtures alone use
Waffle's internal implementation override to retain IndexedDB and OPFS backend tests. Runtime-child startup-refusal tests also follow Waffle's current host-only diagnostics contract,
leaving inherited stderr untouched while the parent consumes the typed START_FAILED result. No old
request shapes, version detection or compatibility fallback are added. See
[storage modes](storage-modes.md) and [the process ABI](host-abi.md#process-imports).

## Child process JSON IPC

Class **Host feature**, original adapter. No upstream source is copied or adapted.
`crates/bunwasm-runtime/src/js/child_ipc.ts`, `spawn.ts` and `bootstrap.js`
implement the documented Node child-process JSON messaging contract over the
existing Waffle descriptor ABI, pinned at `f6017d12f59c81dae75eece5a6cb62c0470d166e`.
Two explicit pipe bindings carry newline-delimited UTF-8 JSON in each direction.
The child learns its read/write descriptors from a consumed environment entry.
There is no new host broker, Bun-specific transport or implicit descriptor inheritance.

`fork()` adds its default IPC channel. Node `spawn()` accepts one `ipc` stdio
entry after stdin/stdout/stderr, and Bun `spawn()` accepts an `ipc` callback.
Both sides expose send/disconnect and connected state; Node endpoints emit
message/disconnect events. Writes retain partial offsets and ordered asynchronous
callbacks. Disconnect rejects new sends, drains accepted writes and releases both
ends. Live input reads stop after 32 records per event-loop turn. Once child exit
is published, completion drains its finite buffered input through EOF without that
fairness limit, then closes endpoints once. Terminal events follow those frames.
Child message/disconnect listeners and queued writes hold the event loop alive;
without those listeners the channel alone does not hold the child open.

Only JSON serialization is supported. Advanced serialization, handle transfer,
synchronous IPC and placing IPC in stdin/stdout/stderr are explicitly unsupported.
This is the channel required for Next's ready/options exchange, not proof that
Next dev/build/start or its compiler and networking paths work.

Focused unit tests are `scripts/child-process-ipc.test.ts`. For literal-browser
acceptance, build the modified Browser guest and web assets, then run
`bun web/tests/browser-child-process-ipc.ts` through the host's browser queue.
The gate forks two children simultaneously, exchanges dynamic queued JSON and
callbacks, checks disconnect/error and ordinary-exit cleanup, drains 257 separately
written messages from an exited child while its parent was occupied, and reads the
result through the real Waffle service-worker HTTP preview. It never executes
guest source on the host JavaScript engine.

## Runtime-owned network consumer

`web/src/net/helper.ts`, `bun-launcher.ts`, `subprocess-broker.ts`, `runner.ts`,
`net/host.ts`, `bun-executor.ts`, the page entries and `src/bun-adapter.ts` are
original TypeScript adapters, not copied upstream implementations. They consume
Waffle's reviewed `fc58a532f0d7a617e631ea4b7580a190915d4ed6` contract. The caller's
Runtime owns one namespace. Each Bun process borrows a distinct ring and helper;
only physical worker cleanup releases that session and its module cache. Parent
exit and adapter uninstall leave admitted children alive. The existing installer
fetch cache remains the default policy; injected network fetch stays separate from
asset-download fetch. Preview1 receives no network session.

## CommonJS source compilation adapter

`crates/bunwasm-runtime/src/js/bootstrap.js` implements `Module.prototype._compile` as an original adapter, not copied upstream source. Its reference contract is Node's `lib/internal/modules/cjs/loader.js`, observed with released Node26.7.0. It evaluates the supplied JavaScript rather than reading or transpiling a file, passes the five CommonJS arguments with `this === exports`, returns the wrapper result, and propagates errors. It leaves module metadata, loaded state and cache insertion to the caller. Leading BOM and hashbang handling preserve script parsing, including CR, LF, U+2028 and U+2029 line terminators.

The adapter reuses the existing module require hook and wrapper invocation. In the Browser engine, Bun's existing semantic Function import scanner identifies dynamic-import keywords, then the adapter routes only those keywords through the existing Function-prototype import helper. A function literal avoids capturing a caller's shadowed `globalThis` binding, without adding a sixth wrapper argument. Strings, templates and comments are not rewritten. Other engines use the evaluator's supplied source filename. No Next source or compiler package is changed.

`tests/fixtures/module-compile` exercises the production method, relative and package requires, prototype interception, file-relative imports after a Unicode character, wrapper arguments and return value, exports replacement, directives, source prefixes and error propagation. Its expected output follows the Node contract. Native Bun1.4.2 differs in wrapper `this` and loaded-state behavior, so native Bun is not used to regenerate this fixture.

## Builtin resolution spelling adapter

`crates/bunwasm-runtime/src/js/bootstrap.js` and `src/js/builtins.js` use an original adapter for the Node builtin resolution contract. Native Node26.7.0 and Bun1.4.2 both return `process` for `require.resolve("process")` and `node:process` for the explicitly prefixed request. `Module._resolveFilename` preserves the same spelling. The runtime previously returned the canonical loader identity `node:process` for both.

The shared `resolveFilename` adapter first uses the existing resolver and argument validation. It returns the request spelling only for validated builtins. Files and packages retain their resolved paths. Internal `require` loading still uses canonical identities, so this change does not create another builtin instance. The production `module-compile` fixture checks both resolution APIs for bare and prefixed process, buffer, fs and path. Next's unchanged webpack ProvidePlugin can therefore use its normal bare-process client fallback instead of treating `node:process` as an unsupported URL scheme. No Next or webpack implementation is copied or patched.

## Filesystem stream constructors

`crates/bunwasm-runtime/src/js/node_fs.js` implements original callable `ReadStream` and `WriteStream` constructors. No upstream filesystem implementation is copied. The public reference is Node26.7.0 `node:fs`, including prototype inheritance and constructor initialization through `.apply`. The adapters inherit the existing shipped `node:stream` Readable and Writable implementations. Lazy constructor setup keeps filesystem-only module initialization independent of stream loading. The factories construct those same types, with the standard FileReadStream and FileWriteStream aliases.

The existing descriptor operations supply deferred open, bounded chunked reads, partial-write completion, byte counters, and close-on-destroy. The Node stream implementation supplies buffering, backpressure, encoding, pipe, async iteration, and finish/error/close lifecycle behavior. This replaces the prior whole-file EventEmitter facsimiles rather than adding a second stream implementation.

Read failures propagate through the shipped Readable error lifecycle, so `autoClose: false` leaves a borrowed descriptor open after an error until explicit destruction. ReadStream close callbacks use the shipped `finished` observer, including premature-close errors after destruction. Explicit WriteStream close drains pending writes and destroys the stream even when automatic closing is off. Already-closed writer callbacks run on the next tick. The writer forces byte decoding before `_write`, preserving positions and partial writes even if a caller supplies `decodeStrings: false`. These contracts were checked against Node v26.7.0 `lib/internal/fs/streams.js` and the shipped stream core.

`tests/fixtures/fs-stream-constructors` follows the Node oracle for constructors, `.apply` wrappers, inheritance, binary and encoded streaming, ranges, append, backpressure, open/write errors, and descriptor cleanup. `scripts/node-fs-streams.test.ts` runs that same contract against the production fs factory with real native descriptors and deliberately short writes. Next15.5.6's unchanged bundled graceful-fs provides the package-backed browser diagnostic. It captures both missing-constructor stacks before this correction; this alone does not establish why dev navigation timed out. No Next package, cache configuration, Waffle source, or runtime network policy changes.

## Standard output cursor adapter

Class **Host feature**. The cursor methods in `crates/bunwasm-runtime/src/js/process.js` are original bun-wasm adapters for the public Node TTY contract, not a copied upstream fork. Behavior was compared with Node v26.7.0 `lib/tty.js` and `lib/internal/readline/callbacks.js` on real PTYs. `clearLine`, `clearScreenDown`, `cursorTo`, and `moveCursor` delegate ANSI bytes and the exact callback to the receiver's existing `write` method, and return its boolean. Empty positioning and zero movement defer successful callbacks without writing.

The adapter leaves writer flushing, fd binding, TTY detection, ordinary pipe writes, and EPIPE batching unchanged. `tests/fixtures/stdio-cursor` checks both stdout and stderr bytes, callback identity, deferred callback order, and write return values. The lightweight production-source probe also checks both TTY states, validation, EPIPE identity, error delivery order, and pipe recovery. The native guest gate and Chromium gate compare both expected byte streams. The Chromium check captures output before xterm consumes its ANSI sequences.

The manual fixture retains the Node oracle. Native Bun v1.4.2 omits cursor methods on pipes and invokes terminal-write callbacks synchronously. Neither difference replaces the expected Node contract. No Next typecheck, cache, or timeout control changes.

## VM context-global adapter

Class **Host feature**. The `node:vm` factory in `crates/bunwasm-runtime/src/js/builtins.js` is an original adapter, not copied Node source. Its context-global reference is the public Node26.7.0 `lib/vm.js` contract. A cached proxy supplies the default `globalThis` binding and top-level `this` for `runInNewContext`, `runInContext`, and the corresponding Script methods. Property writes and deletes reach the caller's context, without adding a `globalThis` property to it. Explicit context-provided `globalThis` values are retained, including undefined. Context accessors keep the original context as their receiver. Repeated evaluation reuses the context-global view; separate contexts remain separate.

This corrects context-global binding in the existing `with`/direct-eval implementation. It does not create a separate realm or a security boundary. Missing bindings still fall back to the ambient realm, and full Node declaration/contextification semantics, isolated intrinsics, execution timeouts, and sandbox security are not supplied. `runInThisContext`, `compileFunction`, context creation, and ordinary evaluation results/errors are unchanged.

`tests/fixtures/vm-context` shares one contract between standard Node, the production factory test in `scripts/node-vm-context.test.ts`, and the real Chromium guest preflight. It checks strict and ordinary `this` identity, property writes/deletes, default and supplied globalThis, accessors, repeated contexts, Script methods, results/errors, and caller-global marker cleanup. The native fixture gate also retains the Node expected output. Next15.5.6's generated client-reference manifests exposed the defect by writing through globalThis before its unchanged loader read the empty context; no Next-specific name, package patch, or manifest shortcut is present in the correction.


## HTTP response header preparation

Class **Host feature**. The `ServerResponse` in `crates/bunwasm-runtime/src/js/net.js` is an original adapter. Its public reference is Node26.7.0 `node:http` and the observable `_header`, `_implicitHeader`, and `writeHead` contract. No upstream implementation is copied. `_header` starts as null and becomes the serialized Latin-1 header string. `_implicitHeader` delegates through the current `writeHead`, so middleware can change status and headers before serialization.

Explicit header preparation still sends no socket bytes. Automatic write, end, and flush paths prepare through the same hook, then use the existing serializer, body framing, socket writes, and completion ownership. Temporary framing arguments preserve known-length end and streaming behavior, and clear even if a hook throws. Repeated flush and end do not generate another header. Existing status, header validation, and headers-already-sent errors remain in force.

`tests/fixtures/net-http-implicit-headers` shares its Node oracle with the production factory test and the Chromium preflight. It covers direct middleware preparation without internal framing state, status and content-encoding hooks, explicit and implicit headers, real body completion, retries after hook failure, and repeated completion. The source test also checks exact wire framing and the absence of writes during preparation. The defect was reproduced with unchanged Next15.5.6 compression, whose normal write and end wrappers call `_implicitHeader`. No package patch, compression bypass, cache change, or timeout increase is part of this adapter. Corrected-guest application acceptance remains pending.


## Request async-body adapter

Class **Host feature**. The Request-specific conversion in `crates/bunwasm-runtime/src/js/web.js` is an original adapter for the Node26.7.0 Request BodyInit extension, not copied Undici or Node source. It converts Node Readable and other asynchronous iterable bodies through the existing shipped `ReadableStream.from`. String chunks become UTF-8 bytes; Uint8Array chunks retain byte order and view bounds. Unsupported chunks and iterator failures reject consumption. The adapter acquires the source iterator once during Request construction without pulling, so acquisition errors throw synchronously and cancellation before any read calls the original iterator return exactly once. Node Readable retains Node's own lifecycle: cancelling an unstarted iterator does not destroy the stream, while cancelling after reading tears it down. The existing body reader supplies single consumption and cloning.

For the host-engine stream selection, Request captures the platform Request constructor before global installation. A private WeakMap retains an unfetched native Request for each body stream solely to observe its intrinsic bodyUsed state. Observation neither reads nor replaces the stream. Construction, lazy byte-body creation and clone branch replacement register their current streams. Locking alone remains unused; reading or cancellation remains disturbed after releasing the reader. The portable selection keeps its existing disturbance flag. This state adapter changes Request only, not Response or the general stream implementation.

Existing Web ReadableStream bodies keep their identity and native prototype. Strings, byte arrays and ordinary object fallback remain unchanged. These adapters are Request-only. They do not change Response, Blob, fetch dispatch, request methods or payloads. Next15.5.6 exposed the missing conversion by forwarding its real Node IncomingMessage to NextRequest, where the old generic fallback converted the stream object to the literal text `[object Object]`.

`tests/fixtures/request-body-streams` shares one standard-Node oracle with source tests that evaluate both actual streams.js selections and the registered guest preflight. The source tests previously injected only the portable stream factory and missed native-stream disturbance. Actual Chromium r12 on the32182055 guest exposed that gap after draining and releasing a body reader. Source success alone does not count as corrected-guest acceptance. It covers split UTF-8 bytes, mixed string/byte chunks, empty streams, exact JSON POST data, real IncomingMessage delivery, stream bytes, clone consumption, iterator errors, unread and post-read cancellation, synchronous acquisition errors, Node Readable cleanup, lock versus disturbance, first-read and drained-reader state, stream identity/prototypes, lazy byte bodies, independent clone branches, and repeated consumption. A host-source control replaces the installed Request/fetch globals after factory initialization to verify captured observation without fetch. No Next package patch, post-data rewrite or application gate change is part of this adapter. Corrected-guest application acceptance remains pending.


## Stack constructor-column query

Class **Host feature**. The constructor-column query in `bootstrap.js`, `natives.rs`, `modules.rs` and `stack_position.rs` is an original bun-wasm adapter, not copied V8, Node or Bun source. Its reference is the existing JavaScript `/^new\s+/` match at `sourceLine.slice(column - 1)`. The native `sourceNewOffset(file, line, column)` returns only the numeric UTF-16 match length. Bootstrap still maps positions first, skips already-mapped callsites, adds the match length and keeps the original column when source lookup throws or does not match. Non-host formatting is unchanged.

The query borrows the current original source when present, otherwise the current evaluated source, using the same precedence as `getSourceLine`. It adds no filename cache. Positive positions scan preceding lines, the requested UTF-16 prefix and the matched token/whitespace plus lookahead, not the remainder of a minified line. Negative slice positions need the line length first. Astral prefixes count two UTF-16 units. The whitespace set follows ECMAScript, including FEFF and excluding0085. `getSourceLine` and inspect's full-line excerpt/callee consumers remain unchanged. The previous original-source clone was an Rc clone; the avoided allocation and transfer were the returned line String, not a full original-source clone.

The focused regression first reproduced32 complete1MiB-line transfers through the unchanged production formatter. The corrected path uses numeric results and zero complete-line calls. Standard-Node regex controls, actual Rust helper tests, extracted production State/native functions and the identical registered native test check whitespace, invalid positions, original/evaluated source precedence, current-source replacement, maps/wrapper offsets, missing source/errors and full-line output. The std-only probe uses minimal host types and does not replace a full Cargo or guest run. The registered native and Chromium fixture also checks actual loaded CJS/TypeScript errors and huge source lines. No measured application speedup, stack disabling, excerpt truncation, generic codec change, package patch or application timeout change is claimed. Corrected-guest replay remains parent-owned and pending.

## 0014 run-time await hooks

File `0014-wasm-record-await-spans-for-run-time-AsyncLocalStora.patch`. Class **Host feature**. Upstream remains Bun `9510e74152073d850a18758ca41114d8f214ffa6`. Upstream paths are `src/js_parser/lexer.rs`, `src/js_parser/lib.rs`, `src/js_parser/parse/{mod,parse_prefix,parse_stmt}.rs` and `src/js_printer/lib.rs`.

- The lexer keeps where the previous token ended (`prev_token_end`), saved and restored with the rest of its backtracking state.
- A scoped thread-local collector, built like 0010's, records each `await` expression's keyword start and operand end. For each `for await` loop it records the start (its outermost label, if any) and the body's span. For a call whose target is the bare identifier `eval`, with no optional chain, it records the span between the parentheses. That is the same call the visit pass marks as a direct eval. Parsing is otherwise unchanged.
- 0010's collector and this one share one module-level guard that restores the previous collector on return or unwind.
- With 0008's `BUNWASM_AWAIT_HOOKS` on, the printer prints a direct `eval(x)` as `eval(__bunwasm_evalSource(x))`. The callee is still `eval`, so the call is still a direct eval.

The original adapters are `eval_await_edits` and `function_await_edits` in `crates/bunwasm-transpiler/src/lib.rs`, the `awaitHookEdits` native (`crates/bunwasm-cli/src/main.rs`, `crates/bunwasm-runtime/src/{transpiler,natives}.rs`), and the callers in `web/src/engine-host.js` and `crates/bunwasm-runtime/src/js/{function,builtins}.js`. They splice 0008's hook text, and `__bunwasm_evalSource(…)` around nested direct-eval arguments, into source the browser engine compiles at run time: direct eval, `vm` scripts, `Module#_compile` and the four `Function` constructors. The native returns UTF-16 offsets and the host splices its own string, so lone surrogates survive. Only the inserted text is new. Line numbers, comments and `//# sourceURL` stay, so webpack's inline source maps still match their lines. Text inserted where a statement could begin starts with an identifier or `{`, which can't continue the previous expression, so automatic semicolons don't move. Files that contain `eval` followed by `(` now take the printing path, like files with `await`. Indirect eval keeps the host's own `eval`: replacing that global would make every direct eval indirect.

Without it, `AsyncLocalStorage` lost its store after the first `await` in such code on the browser engine. Next.js's development server evaluates every server module through webpack's `eval-source-map` devtool, so `next dev` answered HTTP 500 with Next's E696 invariant (`workUnitAsyncStorage` had no store). This is a bun-wasm host requirement, not an upstream Bun bug.

