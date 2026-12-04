# bun.wasm host ABI (`bun_wasm`, version 2)

WASI preview1 has no sockets. Hosts that want to give bun.wasm networking
(`fetch`, `Bun.serve`, `node:http`, `node:net`) provide the extra functions described here.
Hosts that don't need to do nothing for them: network APIs reject or throw "not supported".
Child processes are different: they use the `runtime_proc` import namespace
([Process imports](#process-imports)), which every host instantiating bun.wasm provides.

## Why not plain imports

A core wasm module cannot have optional imports: an unknown import makes
`wasmtime run` (and `WebAssembly.instantiate`) fail. So bun.wasm does **not
import** these functions. Instead the host *installs* them after
instantiation and before calling `_start`:

1. bun.wasm exports its function table as `__indirect_function_table`
   (growable) and a function `bun_wasm_host_slots() -> i32`.
2. `bun_wasm_host_slots()` returns a pointer `p` (in linear memory) to:

   | offset   | type  | meaning                                          |
   |----------|-------|--------------------------------------------------|
   | `p+0`    | `u32` | ABI version the guest speaks (`2`)               |
   | `p+4`    | `u32` | number of slots `N`                              |
   | `p+8+4i` | `u32` | slot `i`: table index of the host function, or 0 |

3. For every slot it implements, the host appends its function to the table
   (`table.grow(1, func)`) and stores the new index in the slot. Slots left
   at 0 mean "not provided"; the guest checks each slot before calling.
   A host may provide any subset (e.g. the browser has no `connect`).

Calling `bun_wasm_host_slots` before `_start` is safe (it only returns the
address of a static). Browsers cannot put a JS function into a table
directly; wrap it by instantiating a tiny module that imports the JS
functions and re-exports them (the exports are wasm functions and can be
stored in the table).

### Calling through an import

Some engines may reject a cross-module function in the guest's table: a call_indirect to it traps
with "signature does not match" (iOS Safari does this for functions of another module). For those, a host can
instead write `0xFFFFFFFF` into a slot. The guest then calls that slot through WASI's `sock_send`,
which every preview1 host already provides:

```
sock_send(fd = 0x7FFFB0B0, si_data = ptr to [slot, a, b, c, d] (5 × i32), si_data_len = 5,
          si_flags = 0, so_datalen = ptr to the i32 result) -> errno
```

The host answers with errno 0 and writes the slot's result. Unused arguments are 0. Any other errno
reads as `UNSUPPORTED`. The playground and sandbox use this by default (`web/src/net/trampoline.ts`,
`installHostSlotsViaImport`); `?slots=table` selects the table path for comparison.
`scripts/run.ts` uses it with `SLOTS=imports`.

## Conventions

- All parameters and results are `i32` (wasm32 pointers and lengths are
  `i32`). Every function has the exact signature listed; the guest calls them
  with `call_indirect`, so a mismatch traps.
- Buffers are `(ptr, len)` pairs in the guest's linear memory.
- Handles are positive `i32`s chosen by the host, unique per process and
  never reused while open. `0` is never a valid handle.
- Results `>= 0` are success. Negative results are errors:

  | code | name          | meaning                                                  |
  |------|---------------|----------------------------------------------------------|
  | `-1` | `ERROR`       | failed; `error(handle, …)` describes why                 |
  | `-2` | `AGAIN`       | would block; try again after `poll`                      |
  | `-3` | `BADF`        | unknown or closed handle                                 |
  | `-4` | `UNSUPPORTED` | the host doesn't do this (e.g. `connect` in a browser)   |

- **Nothing blocks except `poll`.** The guest's event loop calls the
  non-blocking functions; when everything returns `AGAIN` and no JS timer is
  due, it calls `poll(timeout)` to sleep until the host has news.
- Text is UTF-8. Structured data is UTF-8 JSON.

## Slots

| slot | name         | signature                                                        |
|------|--------------|------------------------------------------------------------------|
| 0    | `poll`       | `(timeout_ms) -> i32`                                            |
| 1    | `fetch`      | `(meta_ptr, meta_len, body_ptr, body_len) -> handle`             |
| 2    | `fetch_head` | `(handle, buf_ptr, buf_cap) -> len`                              |
| 3    | `read`       | `(handle, buf_ptr, buf_cap) -> n`                                |
| 4    | `write`      | `(handle, buf_ptr, len) -> n`                                    |
| 5    | `close`      | `(handle) -> i32`                                                |
| 6    | `listen`     | `(host_ptr, host_len, port) -> handle`                           |
| 7    | `local_port` | `(handle) -> port`                                               |
| 8    | `accept`     | `(listener) -> handle`                                           |
| 9    | `connect`    | `(host_ptr, host_len, port) -> handle`                           |
| 10   | `error`      | `(handle, buf_ptr, buf_cap) -> len`                              |
| 11   | `peer_addr`  | `(handle, buf_ptr, buf_cap) -> len`                              |
| 12   | `shutdown`   | `(connection) -> i32`                                            |
| 13   | `local_addr` | `(handle, buf_ptr, buf_cap) -> len`                              |
| 14   | `lookup_start` | `(host_ptr, host_len, family, hints) -> handle`                |
| 15   | `lookup_head` | `(handle, buf_ptr, buf_cap) -> len`                              |
| 16   | `listen_path` | `(path_ptr, path_len, flags) -> handle`                         |
| 17   | `connect_path` | `(path_ptr, path_len) -> handle`                              |
| 18   | `fetch_stream` | `(meta_ptr, meta_len) -> handle`                              |

Version 2 has 19 slots. Slots 0 through 13 are unchanged. Hosts that do not
provide lookup leave slots 14 and 15 at 0; the runtime then keeps its existing
unsupported-capability rejection. Hosts that do not provide `fetch_stream`
leave slot 18 at 0; the runtime then reads a stream request body to its end and
sends it with `fetch`. There is no version-skew bridge.
The Bun-specific child slots (`spawn`, `child_wait`, `child_pipe`,
`child_kill`) and the signal slot no longer exist; slots after `peer_addr` were renumbered when
they went away. Child processes and signals use the `runtime_proc` imports.

### `poll(timeout_ms) -> i32`

Block until some handle may have changed state (a response head or body
bytes arrived, a connection is ready to accept, bytes are readable, a peer
closed, a write can proceed, an error happened) or `timeout_ms` elapsed.
`timeout_ms < 0` waits forever; `0` returns at once. Returns `1` if it woke
for an event, `0` on timeout. Spurious wake-ups are allowed: the guest
re-checks its handles either way. The host must not report the same
already-consumed event forever (`poll` may return 1 only when something new
happened since the previous `poll` returned).

### `fetch(meta_ptr, meta_len, body_ptr, body_len) -> handle`

Start an HTTP request. `meta` is JSON:

```json
{ "method": "POST", "url": "https://example.com/x",
  "headers": [["content-type", "text/plain"], ["x-a", "1"]],
  "redirect": "follow" }
```

`body` is the raw request body (`body_len` may be 0; ignored for GET/HEAD).
`redirect` is `"follow"` (default), `"manual"` or `"error"`. Returns a handle
at once; the request proceeds in the background. Errors that are known
immediately (malformed URL, unsupported scheme) may be returned as `-1` with
`error(0, …)` describing them.

Installer requests set `credentialPolicy` to `"package"`. Each redirect destination
must use HTTP or HTTPS without userinfo, a query or embedded npm auth options.
Redirects drop sensitive headers whenever the scheme, host or effective port changes.
Host traces report request, response and error sizes without printing payloads or headers.

### `fetch_stream(meta_ptr, meta_len) -> handle`

Start an HTTP request like `fetch`, with the same `meta`, whose body the guest
sends while the request runs: `write(handle, …)` queues body bytes and
`shutdown(handle)` ends the body. The runtime uses it for a `ReadableStream`
body with no bytes in memory behind it, as Bun streams those. Without a
`content-length` header in `meta` the body goes out with chunked framing, one
chunk per write; empty writes send nothing. With one, the bytes go out raw.

`write` returns `AGAIN` while the host already holds about 256 KiB of unsent
body, and `ERROR` once the request takes no more body: it failed, finished,
was aborted, or followed a 303 redirect. Only a 303 is followed: any other
redirect the request would follow fails with Bun's `TypeError` ("Request body
is a ReadableStream and cannot be replayed for this redirect"), because the
stream cannot be sent again.

### `fetch_head(handle, buf_ptr, buf_cap) -> len`

`AGAIN` until the response head is available. Then writes JSON:

```json
{ "status": 200, "statusText": "OK", "url": "https://example.com/x",
  "redirected": false, "headers": [["content-type", "text/html"]] }
```

and returns its length. If the JSON is longer than `buf_cap`, nothing is
written and the needed length is returned (the guest retries with a bigger
buffer). Network failures (DNS, refused, TLS, CORS in browsers) return `-1`;
`error(handle, …)` then gives the reason. Headers keep their order; names are
lower-case; repeated headers appear as separate pairs.

Optional `bodyEncoding`: a host that forwards compressed bytes names the
compression, and the guest decodes them before exposing the fetch body. Absent or
null means the bytes are exposed as-is. The Node host uses it for Zstd. The original content-encoding and content-length headers remain visible.

### `read(handle, buf_ptr, buf_cap) -> n`

For a fetch handle: the response body (after `fetch_head` succeeded),
already decoded from `content-encoding` (gzip/br/deflate) by the host, like
browsers do. For a connection handle: bytes from the peer. Returns `n > 0`
bytes, `0` at end of stream, `AGAIN`, or `ERROR`.

Handle `0` reads the current guest's stdin without blocking. It uses the same
return values. A host that does not expose stdin through this interface returns
`UNSUPPORTED`; ordinary WASI stdin remains available. The native launcher polls
its stdin stream, and browser and Node workers expose their shared subprocess
stdin pipe. Host-engine workers keep a watcher active while stdin is pending.
Callback `fs.read(0, ...)` registers an I/O waiter for these reads.
Synchronous reads use the WASI descriptor without Rust stdin prefetching.
The native WASI adapter and host interface share one read-ahead buffer, so
synchronous and callback reads keep one position.

### `write(handle, buf_ptr, len) -> n`

Connection handles, and `fetch_stream` handles for their request body.
Queues up to `len` bytes; returns how many were accepted (`0 < n <= len`) or
`AGAIN` when the host's buffer is full. Hosts should accept at least 64 KiB per
call when idle.

### `close(handle) -> i32`

Close any handle (fetch: abort the request; listener: stop listening;
connection: flush queued writes, then close). Returns 0 or `BADF`.

### `listen(host_ptr, host_len, port) -> handle`

Listen for TCP connections on `host:port` (`host` like `"0.0.0.0"`,
`"127.0.0.1"`, `"localhost"` or `"::"`; `port` 0 picks a free port).
Returns a listener handle or `ERROR` (e.g. `EADDRINUSE`, see `error`).

### `local_port(handle) -> port`

The port a listener (or connection) is bound to.

### `accept(listener) -> handle`

A new connection handle, or `AGAIN` when none is pending.

### `connect(host_ptr, host_len, port) -> handle`

Open a TCP connection (for `node:net` clients). Returns a handle at once;
`write` returns `AGAIN` until connected, `read`/`write` return `ERROR` if
the connection failed.

### `lookup_start(host_ptr, host_len, family, hints) -> handle`

Start a side-effect-free asynchronous hostname lookup. The host copies the
length-delimited UTF-8 hostname before returning and retains no guest pointer,
store or engine reference. `family` is `0`, `4` or `6`; `hints` is the Bun/Node
resolver bitmask (`AI_V4MAPPED` 8, `AI_ALL` 16 and `AI_ADDRCONFIG` 32), not a
platform libc value. Invalid arguments fail immediately with `ERROR` and are
described by `error(0, ...)`. A successful start returns a positive handle;
`close` may cancel it logically without waiting for the resolver worker.

The native implementation performs `getaddrinfo` on a detached host worker,
walks the returned list in resolver order, and publishes either one owned JSON
result or one structured resolver error. It does not connect, listen, fetch,
inspect `/etc/hosts`, or substitute a local hostname table. A cancelled worker
may finish later, but its result is discarded and it never retains guest state.

### Unix path calls

`listen_path` and `connect_path` take absolute UTF-8 paths or Linux abstract
names. Bun classifies the name before anything else: a leading NUL selects
Waffle's abstract namespace and passes unchanged, with no cwd join. Bun joins
other relative Node paths to the current cwd without lexical normalization.
Invalid UTF-8 and reserved listen flags report ERROR with EINVAL through
`error(0)`. Listen flag bit 0 requests unlink on close. Other NULs report EINVAL.

The calls delegate to Waffle's `listenPath` and `connectPath`. All subsequent
accept, read, write, shutdown, close, error and sized address calls reuse the
same handles. Unix addresses are JSON `{ "family": "Unix", "path": string | null }`.
The native Wasmtime host leaves these two slots unset. The shared Waffle NET
provider is required for real filesystem sockets.

### `lookup_head(handle, buf_ptr, buf_cap) -> len`

Returns `AGAIN` while the resolver is pending. On success it returns repeatable
sized JSON until `close`:

```json
{ "addresses": [{ "address": "127.0.0.1", "family": 4 }] }
```

The host preserves resolver order and returns the full required length without
writing when `buf_cap` is too small. A resolver failure returns `ERROR`; read
`error(handle, ...)` immediately for JSON containing `code`, `syscall` set to
`"getaddrinfo"`, and the copied `hostname` (for example `ENOTFOUND`). After
`close`, `lookup_head`, `error` and a second `close` return `BADF`.

### `error(handle, buf_ptr, buf_cap) -> len`

JSON describing the last error on `handle` (or the last handle-less error
for handle `0`), same length protocol as `fetch_head`:

```json
{ "name": "TypeError", "message": "Failed to fetch", "code": "ECONNREFUSED" }
```

`code` is optional (a POSIX-style code such as `ECONNREFUSED`,
`EADDRINUSE`, `ENOTFOUND`, `ETIMEDOUT`).

### `peer_addr(handle, buf_ptr, buf_cap) -> len`

JSON `{ "address": "127.0.0.1", "port": 51234, "family": "IPv4" }` for a
connection, same length protocol as `fetch_head`.

## Signal dispositions

`runtime_proc.signal(sig, mode)` connects Node/Bun signal listeners to the process host; preview1
programs use the same import. Bun imports it like the other process calls, and there is no
signal slot.

- Modes 0, 1 and 2 synchronously set default, ignored and handled dispositions, respectively.
  Signal numbers are 1–64; SIGKILL (9) cannot be registered or ignored.
- Mode 3 raises a signal against this process's current disposition, including SIGKILL. It does
  not force the default action when a handler is registered.
- `(0, 0)` dequeues one pending handled signal, lowest signal number first; 0 means none.
  `runtime_proc.interrupted()` consumes that same queue, not a second copy. If signal death has
  already been selected, entering this checkpoint instead unwinds through that typed default
  action; an empty handled queue cannot hide a selected fatal outcome.
- `(0, 4)` polls selected fatal cancellation without consuming or changing handled pending
  signals. A live process returns 0. Engine callbacks use this operation and never call guest JS.
  Mode 4 with a nonzero signal is invalid.
- Set/raise/poll returns 0 on success; invalid arguments return -22. A selected default action may
  instead unwind the current execution through the host's typed signal termination path.

This layer supports SIGINT (2), SIGKILL (9), SIGPIPE (13) and SIGTERM (15). For a default
SIGINT/SIGTERM/SIGPIPE disposition, the supervisor immediately selects the signaled outcome,
revokes capabilities and requests termination. Ignored signals do nothing. Handled signals queue
without cancellation, so their handler can clean up and retain the guest's own exit code. SIGKILL
always selects 137 and cannot be caught or ignored. Registration and removal publish synchronously
with listener mutation, before user `removeListener` observers run. Removing a pending handler to
default immediately selects its default action; setting ignored clears the pending signal.

Browser/Node processes share 65 Int32 cells, indexed by signal number. The low two bits encode
the disposition and bit `0x4` records pending delivery. Atomic updates couple disposition and
pending state; distinct pending signals cannot overwrite one another, while repeats of one
standard signal may coalesce. Dequeue clears pending before a once-listener removes itself.
The existing interrupt word is only a wake hint. Cooperative dequeue clears that hint before
reading pending state, then re-arms it if another handled signal remains; mode 4 changes neither.
Page-delivered `kill` and `killJob` notify the process budget used by Bun host polling, and
generic process polling also receives a directory-wake notification. Preview1 waits observe
the same root or child interrupt channel. Native stores use the same disposition and pending
rules under their process-state synchronization. Polling/listener registration alone
does not keep an otherwise idle guest alive. Like Node, handled signal callbacks run only on
ordinary guest event-loop turns, never in the middle of synchronous JavaScript. QuickJS/JSC
engine checkpoints make one nonblocking `signal(0, 4)` call: live processes resume, leaving all
handled pending signals in the authoritative host set. This also preserves immediate default
and ignored transitions if a handler is removed before delivery. A selected fatal outcome
unwinds through the host's typed default action, outside guest catch/finally blocks, including
when a handled callback is itself CPU-bound. An infinite loop with a handled signal does not
run that handler without yielding; a default signal or SIGKILL can still stop it. Idle event-loop
waits wake for handled signals. This adds one mode to `signal`, not a slot, import, retry, or
timeout. Unhandled default actions remain immediate supervisor decisions; the engine hooks stop
physical execution even when the browser cannot terminate busy Wasm.

An EPIPE remains an error through guest stream callbacks/listeners or try/catch. Plain preview1
programs retain the default SIGPIPE action, so a SIGPIPE request selects 141. The Node/Bun JS
runtime is different: it initializes SIGPIPE as ignored, lets an explicit `SIGPIPE` listener opt
into handled delivery, and restores default after the last SIGPIPE listener is removed. An escaping EPIPE keeps the
ordinary uncaught-error path and exits 1 with the error printed, even with a SIGPIPE listener; a
handled EPIPE keeps the guest's own status. Error handling never synthesizes SIGPIPE or consumes
unrelated pending signals. An explicit parent SIGPIPE request uses the target disposition immediately,
just like SIGINT or SIGTERM.

## Process imports

Bun's `Bun.spawn`, `node:child_process` and `worker_threads` run on the generic `runtime_proc`
process ABI, the same imports preview1 programs use, so Bun children are ordinary members of the
runtime's process directory. Unlike the network slots they are real wasm imports: the guest
imports exactly these functions, all `i32` parameters and an `i32` result, with Waffle's
`ProcessABI` semantics (`proc/abi.ts` in the Waffle repository):

| import | signature |
|---|---|
| `runtime_proc.getpid` | `() -> execution`, the calling execution/member's runtime directory handle |
| `runtime_proc.process_id` | `() -> pid`, the admitted logical process ID |
| `runtime_proc.parent_process_id` | `() -> parent_pid`, the immutable logical creation-parent ID |
| `runtime_proc.access_start` | `(path_ptr, path_len, cwd_ptr, cwd_len, mode) -> request` |
| `runtime_proc.access_take` | `(request) -> 0` or negative WASI errno (`-6` while pending) |
| `runtime_proc.access_cancel` | `(request) -> 0` |
| `runtime_proc.spawn` | `(desc_ptr, desc_len) -> pid` |
| `runtime_proc.job_of` | `(pid) -> job`; `job_of(0)` is the caller's own job |
| `runtime_proc.pipe` | `(out_ptr) -> 0` (two `u32`: read end, write end) |
| `runtime_proc.fd_kind` | `(fd) -> kind` or negative WASI errno |
| `runtime_proc.read` | `(fd, buf, len) -> n` |
| `runtime_proc.write` | `(fd, buf, len) -> n` |
| `runtime_proc.start_status` | `(pid) -> status`, non-consuming entry observation described below |
| `runtime_proc.spawn_error` | `(pid, buf, capacity) -> copied/required UTF-8 byte count or negative errno`, non-consuming diagnostic query |
| `runtime_proc.wait` | `(pid, out_ptr) -> 0` (`u32 kind`, `i32 code`) |
| `runtime_proc.wait_job` | `(job, flags, status_ptr) -> errno` |
| `runtime_proc.kill` | `(pid, sig) -> 0` |
| `runtime_proc.kill_job` | `(job, sig) -> 0` |
| `runtime_proc.probe_process` | `(pid) -> 0`, `-63` (`EPERM`), or `-71` (`ESRCH`), read-only logical-PID existence/permission probe |
| `runtime_proc.poll` | `(subs_ptr, n, timeout_ms, out_ptr) -> n_ready` |
| `runtime_proc.signal` | `(sig, mode) -> result`, see [Signal dispositions](#signal-dispositions) |
| `wasi_snapshot_preview1.fd_close` | `(fd) -> errno`, the only way to close a pipe end |

The logical queries are zero-argument `i32` functions over admitted immutable metadata. PID is
positive; parent PID is nonnegative, different from PID, and zero only for a root. They do not
access guest memory, wait, allocate, make a service call or look up a collected parent. The common
`processIdentity` data native reads the pair once for `process.pid` and `process.ppid`; invalid
metadata is a bridge error. Host constructors require the provider's `processIdentity` alongside
their distinct execution handle. A missing admitted transport cannot supply a default pair.

Ordinary children receive a fresh PID equal to their subprocess handle and a parent PID equal
to the caller's logical PID. Threads and nested threads share their caller's entire pair; an
ordinary child created inside a thread names that shared process as its parent. Parent or leader
exit does not reparent survivors. Each admitted member stores its own pair, so collection of
another execution does not invalidate it. Native root execution 0 explicitly reserves logical
PID 1 in the existing allocator before children; its first child or member execution is 2.

Waits, raw signals, jobs, descriptors, memory routes and worker termination keep using execution
handles. Sharing a PID grants no additional authority. Public `process.kill(process.pid)` keeps
its existing current-member signal binding, including inside a thread, rather than looking the
logical PID up as an execution or signaling a whole process group. Native exec stays unsupported.

`fd_kind` is a non-consuming query of the effective descriptor binding. Its kinds are 0 for
other or unknown, 1 for a pipe, 2 for a terminal, 3 for a regular file and 4 for a directory.
Closed or absent bindings return `-8` BADF. The query neither reads bytes nor moves a cursor,
and duplication or renumbering preserves the resource kind. Kind 0 must never imply a pipe.
The guest still performs ordinary fstat first, preserving its capability checks, and uses kind 1
only to restore FIFO mode bits missing from preview1's file-type enumeration. The host and
guest must both implement this import; no legacy-host fallback exists.

Executable access requests observe live filesystem metadata and executable registry admission.
The guest asks for executable mode `1`, consumes each completion once, and cancels outstanding
requests if waiting fails. Query results use negative WASI errno, not native libc errno numbers.

The guest does not import `dup`, `interrupted` or `default_signal` (`signal(0, 0)` dequeues like
`interrupted`; a selected default action unwinds inside the host). A host that instantiates bun.wasm must provide the namespace; a plain `wasmtime run` of
bun.wasm no longer links. Results are `>= 0` or a negative WASI errno (`EAGAIN` is `-6`, `EPIPE`
`-64`); they are not the network slots' `-2 AGAIN`.

The guest never chooses descriptor numbers for itself. `spawn` takes UTF-8 JSON:

```json
{"executable":"/bin/bun","argv":["bun","run","/app.ts"],"cwd":"/","env":{"HOME":"/"},"job":0,"processKind":"process",
 "fds":[{"child":0,"parent":7},{"child":1,"parent":8},{"child":2,"parent":2}]}
```

- The guest resolves `executable` through the live access-query ABI before allocating pipes.
  Names containing `/` bypass PATH; otherwise entries are tried in order, including empty entries
  as cwd. ENOENT and ENOTDIR candidates are skipped; EACCES is remembered while later executable
  candidates remain eligible. Bun.which uses the same lookup. Absolute paths are never rewritten.
  Program files and engine PATH defaults are documented in the [package guide](browser-package.md#installation-and-ownership).
  The worker supplies the resolved executable as guest argv[0], making process.execPath a real
  executable path; spawn error metadata still names the caller's original command.
- `env` replaces the child environment; the host sets `PWD` to `cwd`.
- `processKind` is `process` or `thread`; omission selects `process`, while explicit null or
  malformed values return `EINVAL`. Only the internal worker helper requests `thread`; public
  spawn options cannot select membership. Opaque `worker` payload and environment fields do not
  select identity. The provider derives and authenticates the pair at admission. Its exec request
  rejects `processKind`; a thread or a process with another admitted member cannot exec until the
  existing cleanup owner proves no consumer was acquired or full cleanup including native return.
- `job` is the caller's own job, from `job_of(0)`, so job-wide signals and waits from the owner
  reach grandchildren; the guest never waits for or signals that job as a whole. If `job_of(0)`
  fails the spawn throws that error (no new-job fallback). A `detached` child instead requests
  `job: 0`, a new foreground job owned by its parent; the guest then reaps it with
  `wait_job(job, NOHANG)` after observing the exit and signals it with `kill_job` on abort.
- `fds` binds child descriptors to parent descriptors. Stdio `pipe` creates a fresh pipe whose
  child end is bound to fd 0, 1 or 2 and whose other end the parent keeps. `inherit` binds
  `{child: n, parent: n}`, the parent's own stream, including a pipe when the parent is itself a
  child. `ignore` has no `/dev/null`: stdin is a pipe whose only writer closed, and output is a
  pipe the parent reads and discards. `spawn` takes its references before it returns, so the
  guest closes the child ends at once; nothing else is inherited.
- A `worker_threads` child additionally carries `"worker": {"resourceLimits": ..., "memoryLimitMb": ...}`
  (hosts may ignore it) and two extra bindings, one pipe in each direction. Each child number is
  the parent's own descriptor number for that end, and the child learns both from
  `BUNWASM_WORKER_CONTROL={"input":N,"output":M}` (it reads `N` and writes `M`, then deletes the
  variable). These are ordinary bindings: no reserved numbers, and a grandchild inherits them only
  if its own request lists them.

`wait` reports `-6` while the child is not safely complete, then writes `kind` 0 (exited,
`code` the byte-sized exit status), 1 (signaled, `code` the signal number), or 2 (startup failed,
`code` a positive WASI errno; see [job completion](#generic-runtime-job-completion)). A successful
wait consumes the child exactly once. That is the only way a signal death is classified:
`process.exit(143)` is `exitCode: 143, signalCode: null`, a selected SIGTERM is `exitCode: null,
signalCode: "SIGTERM"`, and requests or timeout flags never relabel an outcome. Real exits
126/127 remain ordinary exits. `kill` examines the target's disposition as described under
[Signal dispositions](#signal-dispositions); the runtime supports SIGINT, SIGTERM, SIGKILL
and SIGPIPE. Closing the parent's end of an output pipe makes child writes fail with `EPIPE`;
closing stdin sends EOF.

`start_status(pid)` observes entry without consuming the child or waiting for descriptor
cleanup: 0 means entry committed, `-6` means pending, a positive value is one of the seven
startup WASI errnos, `-11` means an exit or signal won before entry, and `-12` means an unknown,
wrong-parent or collected child. Entry commits only after host setup and before invoking
`_start`; entry and terminal selection arbitrate atomically. Poll CHILD_START (kind 6) is
level-triggered after any nonpending observation until collection. Node observes startup
before consuming an exit, emits spawn only for status 0, and removes kind 6 after that first
observation. This permits a spawn listener to feed a live child's stdin without waiting for
child output or exit.

While children are running the event loop sleeps in `poll` on exactly what its waiters watch
(readable output pipes, a blocked stdin pipe as writable, child exit kind 2, job-empty kind 4,
and child startup kind 6 while pending) instead of the network `poll(timeout)` slot, so child
output and lifecycle observations wake it directly.
`spawn_error(0)` returns this caller's latest synchronous spawn failure. Each spawn attempt
clears it. A positive PID reads an authorized direct child's startup detail, which expires
when `wait` or `wait_job` collects the child. The text is at most 4096 UTF-8 bytes, has no NUL
terminator, and is diagnostic text rather than an error schema. A short or zero-capacity
buffer writes nothing and returns the required count; an invalid supplied span returns
`-EFAULT`. Pending diagnostic publication returns `-EAGAIN`; unknown or collected children
return `-ECHILD`. Waffle's `docs/host-abi.md` defines the full contract.

The guest copies PID 0 synchronously before cleanup. Every child wait, including synchronous
spawn, kill probes and teardown, first observes final startup and copies any failure detail.
A pending startup or diagnostic defers collection, so a failure published between status
and wait cannot lose its text. The guest caches the copy on the child and appends it to
`Bun.spawn`, `Bun.spawnSync` and `node:child_process` error messages. Error codes, errno,
syscall and path keep their existing meanings. Hosts keep their original full diagnostics;
only the guest copy is bounded. The native Wasmtime launcher supplies the same import and
retains native startup error chains until collection.

`Bun.spawnSync` polls the same way until completion. Pipe capacity, the number of concurrent
children and per-process memory belong to the process service, not to this guest contract.

Fork launches a Bun child with two explicitly bound `runtime_proc` pipes for JSON IPC.
The child consumes its `{ input, output }` descriptor pair from `BUNWASM_IPC_CHANNEL`
during bootstrap. Newline-delimited JSON, queued writes, EOF/disconnect and endpoint
cleanup are guest policy. No new host import or broker is involved. Native handle
passing and advanced serialization remain unsupported.
Shell execution accepts a single quoted bun command, without shell operators or expansion. `$`
remains unsupported.

## Native process resource limits

The native `bun-wasm` launcher admits at most four active children across the root and all
its descendants. Each instance defaults to the guest memory maximum (`crates/bunwasm-cli/max-memory.txt`) of linear memory; a worker's
`memoryLimitMb` extension can select its own memory limit. Each native guest thread reserves
a 16 MiB Wasm stack plus 8 MiB of host-call headroom. `BUN_WASM_HOST_STACK_KIB` changes the
Wasm portion for the root and children; `BUN_WASM_MEMORY_INIT_COW=0|1` controls Wasmtime's
copy-on-write memory initialization (use `0` for file-size-limit fixtures).

Children run the launcher's same compiled guest module under the Bun/Node aliases listed
above, never a native executable. They share the root's filesystem preopens, and their
absolute `cwd` must map into a preopen without parent-directory traversal. Process stream and regular-file bindings support arbitrary nonnegative child descriptors:
they share their open description (file offset and status flags) across spawn and
duplication while keeping per-descriptor rights independent. Directory descriptors remain
private to the instance and cannot be transferred through `fds`; the launcher rejects that
request with `-8` (`EBADF`) rather than silently replacing or dropping it. Process descriptors
support ordinary WASI read, write, close, renumber and `poll_oneoff` operations as well as
the direct process imports. Filesystem handles are translated through a private descriptor
map, so inherited streams cannot expose or revive a preopen with the same underlying number.
Renumbering replaces files and streams in either direction. Local filesystem-backed
descriptors, including replaced stdin/stdout, share their offsets across WASI and direct
`runtime_proc.read`/`write`; their synchronous I/O is immediately ready in process polls.
Mixed filesystem, clock and stream polls preserve guest subscriptions; handled signals
interrupt a blocked poll without consuming the signal.

## Shared memory imports (`runtime_shm`)

The native shared-memory host binds these imports to the caller's memory group.
They return 0 on success or a negative WASI errno. A host without an admitted
shared-memory member returns `-ENOTSUP` (`-58`). Requests require the current
launched member incarnation; reserved, retained, released or replaced callers
return `-ESRCH` (`-71`) without changing ownership.

`shm_route_group(pin: u32) -> i32` atomically converts a pin owned by the caller
to a pin owned by its containing group. An unknown pin, another member's pin,
or an already group-owned pin returns `-EBADF` (`-8`) without mutation. Conversion
allocates no ID and changes no pin quota, region reference count or member hold.

Any launched member of that same group may release a group pin through
`shm_unpin(pin: u32) -> i32`. Competing or repeated unpins have one success and
then `-EBADF`, with one reference removed. IDs are scoped to the caller's group.
Ordinary `shm_route(pin: u32, pid: u32) -> i32` and
`shm_accept(pin: u32, out: u32) -> i32` reject group pins with `-EBADF` before
changing routing or holds. Their existing member-pin behavior is unchanged.
Publication ownership and withdrawal are unchanged.

Group pins count against the existing total pin limit and survive individual
member release, including release of the first member. A region remains live
while any hold, pin or publication names it. When the last member is released,
including an aborted last reservation, the native host removes outstanding pins
through the normal region refcount path before retiring the publication directory,
under the state lock. Retired entries are destroyed outside that lock. Regions
and pins are then empty; the backing budget returns only after its actual leases
have dropped. A retained member prevents this final cleanup.

Native pin IDs and region handles are nonzero u32 values that never repeat during
the group's life. Exhaustion returns `-EAGAIN` (`-6`) without mutation, even if
earlier IDs have been freed. Region exhaustion is checked before reserving a
chunk or charging backing growth.

## Canonical paths (`runtime_fs.path_realpath`)

`fs.realpathSync`, `fs.realpath` and `fs.promises.realpath` call
`runtime_fs.path_realpath(dirfd, path_ptr, path_len, buf_ptr, buf_len, used_ptr) -> errno`
once per path (Waffle's `docs/host-abi.md`, "Canonical path query"). Preview 1 has no realpath,
and libc's costs one `path_readlink` round trip per path component. The guest finds the preopen
for its absolute path with `__wasilibc_find_abspath` and passes the rest relative to it. The
import follows every link and answers with the absolute guest path, or, for a preopen outside the
guest's root namespace, a path the guest joins below that preopen. A result longer than
`buf_len` returns `ENOBUFS` (42) with the needed length at `used_ptr`, and the guest retries with
a buffer that size, up to four times. Errors are positive WASI errnos, which the runtime reports
as Node's `realpath` errors: `ENOENT` (44, including a dangling link), `ENOTDIR` (54, including a
file followed by `/` or `/.`, directly or through a link target), `ELOOP` (32), `EACCES` (2),
`EPERM` (63) for an absolute pathname, and `EINVAL` (28) for a NUL or overlapping result and
length spans.

The pathname, every link target and the result are exact bytes, which need not be UTF-8. The
`realpath` native returns the result's bytes, and the fs layer decodes them only for a string
encoding (UTF-8 by default), so the `"buffer"` encoding keeps a raw `0xff` distinct from a literal
U+FFFD. A module whose canonical path is not UTF-8 is not found, since a module path is a string
and decoding the bytes would name a different file. Bun decodes them and loads that file.

Browser hosts get the import from Waffle. The native launcher implements it in
`crates/bunwasm-host/src/process/wasi/links.rs` with the byte walk it uses for
`runtime_fs.path_permissions_get`: an absolute link target restarts at guest `/`, and `..` stops
there. The Node host resolves it in `web/scripts/node-links.ts`, which keeps guest paths and link
targets as bytes throughout its walk.

## Filesystem watch descriptor natives

Every JS engine's native table (`crates/bunwasm-runtime/src/natives.rs`) installs the
following descriptor-scoped watch primitives together alongside `fsWatchReady`,
`fsWatchRead`, and `fsWatchClose`:

- `fsWatchResolve(path: string) -> [fd: number, identity: string] | number`:
  Opens `path` once (following a final symlink) and derives the opened descriptor's
  full-width 64-bit `(dev, ino)` identity string (`"<dev>:<ino>"`, or `""` when `ino == 0`
  or unavailable). Returns a negative WASI errno on open failure. On success, **ownership of
  `fd` transfers to the JS caller**, which must close it via `fsWatchDropFd(fd)` inside a
  `try/finally` entered immediately after reading `resolved[0]` by index.
- `fsWatchOpenFd(fd: number, recursive: boolean) -> number`:
  Registers a watch on the already-opened descriptor `fd` via `runtime_fs.watch_open(fd, flags, out_id_ptr)`.
  Returns a positive watch id or a negative WASI errno. Does not close `fd`.
- `fsWatchDropFd(fd: number) -> void`:
  Closes the temporary descriptor returned by `fsWatchResolve` (`fd_close`).
- `fsWatchRead(id: number, maxBytes?: number) -> Uint8Array | number`:
  Reads whole encoded watch records (or `0` at end of stream, or a negative WASI errno).
  Without `maxBytes`, grows the read buffer on `ENOBUFS` (`-42`); with `maxBytes`, caps the
  underlying `runtime_fs.watch_read` buffer to `maxBytes` and returns `-42` (`ENOBUFS`)
  without consuming records if the next record exceeds that cap.
- `fsWatchNext() -> [id: number, Uint8Array | number] | number`:
  One `runtime_fs.watch_next`: the next ready watch's id with its whole records, `0` at its end
  of stream, or its negative watch-scoped WASI errno. A bare negative errno has no watch scope:
  `-6` (`EAGAIN`) when no watch is ready. A first record larger than the reused buffer grows it
  and retries. The watch hub drains through this call; `fsWatchRead` serves only the capped
  capture when a subscriber joins a shared watch.

How hosts implement the underlying WASI calls:

- On `wasm32-wasip1`, `crates/bunwasm-runtime/src/host.rs` opens the file with
  `std::fs::File::open(path)` (WASI `path_open`), reads `dev()` and `ino()` directly from
  that descriptor through `std::os::wasi::fs::MetadataExt` (WASI `fd_filestat_get`), calls
  `runtime_fs.watch_open` with the raw descriptor, and drops `File::from_raw_fd(fd)`
  (WASI `fd_close`).
- The native Wasmtime launcher (`crates/bunwasm-host/src/fs_watch.rs` and
  `crates/bunwasm-host/src/process/wasi.rs`) serves `path_open`, `fd_filestat_get`,
  `fd_close`, and `runtime_fs.watch_open` against the host filesystem using the same
  descriptor identity (`dev`, `ino`).
- The browser host (`web/`) serves `path_open`, `fd_filestat_get`, `fd_close`, and
  `runtime_fs.watch_open` through Waffle's WASI preview1 and `GuestWatchTable` layer, with
  `fsWatchWord` and `fsWatchReady` wired directly to the session's shared watch cell and
  table readiness.

## Module resolution path probe

The module resolver (`crates/bunwasm-runtime/src/resolve.rs`) checks its candidate lists
through Waffle's `runtime_fs.path_probe(dirfd, paths_ptr, paths_len, kind, found_ptr)`
(Waffle `docs/host-abi.md`, "Path probe"): a file and its extensions in Bun's order, `main`
then `main/index.*`, `dir/index.*`, and `node_modules/<name>` in every ancestor directory. One
call takes up to 64 NUL-terminated pathnames and returns the index of the first that names a
regular file (`kind` 1) or a directory (`kind` 2), every link followed, or `0xffffffff`. The
answer is the one a following stat per path would give; the resolver only saves round trips.
`host::probe` sends absolute paths below one preopen as one batch and stats any other path one
at a time.

- The browser host serves it through Waffle's WASI layer, in one filesystem request.
- The native launcher walks each pathname in the guest namespace
  (`crates/bunwasm-host/src/process/wasi/links.rs`, `Roots::names`).
- The Node test host (`web/scripts/node-probe.ts`) calls its own `path_filestat_get` with the
  follow flag once per pathname.

## Hosts

- `crates/bunwasm-host` (`bun-wasm` binary): native launcher on wasmtime,
  implements every slot and the `runtime_proc` namespace.
- `web/`: the browser playground implements `poll`, `fetch`, `fetch_head`,
  `read`, `close`, `error`, and for `Bun.serve` previews `listen`,
  `local_port`, `accept`, `write` and `peer_addr` on virtual connections fed
  by a service worker (`/__preview/<port>/…`). `connect` works only to the
  guest's own listeners (an in-worker pipe); anything else is `UNSUPPORTED`.
  Requests are relayed through a SharedArrayBuffer ring (web/src/net/), so
  the page must be cross-origin isolated; without isolation no slots are
  installed. `scripts/run.ts` offers the same slots when running the shim
  in Bun.
- `wasmtime run`: cannot instantiate bun.wasm, which imports `runtime_proc`. A host without
  networking provides the namespace and leaves every network slot unset; network APIs then report
  "not supported".


## TCP half-close and local addresses

`shutdown(connection)` flushes bytes already accepted by `write`, then sends FIN
on that connection's write direction. The handle remains open for reads. A
second shutdown succeeds without sending another FIN. `close` releases the
handle after both directions are no longer needed.

`local_addr` uses the same JSON and buffer protocol as `peer_addr`. It accepts
listeners and connections and returns `AGAIN` while an outbound connection is
still opening. An empty `write` on a connecting handle returns `AGAIN`, zero
after the connection opens, or `ERROR` on connection failure. It does not send
data. The guest uses this to delay the Socket connect event until success.

All browser engines support raw TCP only between listeners and clients inside
the same guest worker. An absent loopback listener fails with `ECONNREFUSED`.
An outbound internet TCP connection fails with `ENOTSUP`; browsers provide no
raw socket API. HTTP previews and WebSocket relays still use the existing host
bridge. TLS and Unix sockets are outside this adapter.


## Generic runtime job completion

The preview1 `runtime_proc` namespace adds `wait_job(job, flags, status_ptr) -> errno`.
All arguments are i32. Flag `NOHANG = 1` returns `-EAGAIN` (`-6`) while any member is unsafe;
flag 0 blocks. Other flags return `-EINVAL` (`-28`). Success returns 0 and writes the same
**eight-byte little-endian result** as `wait(pid, out)`: `u32 kind` at offset 0 and `i32 value`
at offset 4. Kinds are EXITED=0 (ordinary exit code), SIGNALED=1 (signal number), and
START_FAILED=2 (positive WASI errno). The seven startup errnos are ENOENT=44, EACCES=2,
ENOTDIR=54, ENOEXEC=45, ENOMEM=48, EAGAIN=6 and EIO=29. Actual guest exits 126 and 127
remain EXITED; they never imply startup failure. Request validation, capacity and allocation
failures during admission remain negative returns from `spawn` itself.

A successful job wait reaps the job plus its remaining member process records. `wait(pid,out)`
can only consume a direct child; it does not establish descendant job completion. Both waits
validate all eight output bytes before consuming anything. Bun's asynchronous facade rejects
`exited` on START_FAILED; the synchronous facade throws a spawn error with code and errno.
Node reports error/close instead of spawn/exit for startup failure. Its spawn event follows
successful non-consuming `start_status` observation, independently of output or completion.

Poll subscription **kind 4** means job-empty; its id is the job ID. Subscriptions remain
16 bytes (`u32 kind`, `u32 id`, `u64 userdata`) and events remain 16 bytes (`u64 userdata`,
`u32 kind`, `u32 flags`), all little-endian. Job readiness is level-triggered, non-consuming,
and has flags 0. It can be mixed with readable/writable, child-exit and filesystem subscriptions.
After `wait_job` reaps, both repeated wait and job-empty observation return `-ECHILD` (`-12`),
not another successful completion. An unknown job returns `-ESRCH` (`-71`); a caller outside
the owner's ancestry returns `-EPERM` (`-63`). Owner-chain authority survives intermediate
individual reaping. Blocking wait returns `-EINTR` (`-27`) for a pending handled signal,
without consuming that signal or the job. Invalid memory returns `-EFAULT` (`-21`) before reap.

The first member's status is authoritative even if its direct parent already reaped it, it
exited normally while descendants kept running, or descendants later died from different
signals. Process job identity is immutable: there is no membership-movement operation today.
Spawning into a separate foreground/background job creates an independent lifetime; completed
jobs reject new members, while previously accepted reservations remain counted during admission.
`kill_job` is unchanged and selects only that job's members.

Job-empty follows immutable outcomes, revocation, descriptor release and the quiescence fence
for **every** member. Individual process wait/child-exit confirmation and root `run.done` also
follow their own fence. The supervisor's `quiesce(pid)` hook must finish admitted filesystem
and adapter work (including terminal critical sections); confirmation never waits for physical
worker termination. Shared pending membership includes accepted but not yet admitted spawns;
completion and one-time reaping are atomic with respect to joins and competing host/guest waits. Poll/wait capture their wake sequence before scanning readiness,
so completion racing registration or the scan cannot be lost.
