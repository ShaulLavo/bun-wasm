// Guest processes resolve through the host executable registry, never arbitrary OS commands.
// Children run on the runtime_proc process ABI (docs/host-abi.md, "Process slots"): descriptors
// from `procPipe`, `procSpawn` bindings, nonblocking `procRead`/`procWrite`, `procWait`,
// `procWaitJob`, `procKill`/`procKillJob` and `procPoll`. No Bun-specific child handles remain.
// A child joins the caller's own job; only a `detached` child starts (and owns) a new one.
(function (internal: BunWasm.Internal) {
  "use strict";
  const native = internal.native;
  const { Buffer } = internal.require("buffer");
  const frames = internal.require("resource_frame");
  // WASI errno values from runtime_proc, negated.
  const AGAIN = -6;
  // Subscription kinds of procPoll.
  const READABLE = 0;
  const WRITABLE = 1;
  const CHILD_EXIT = 2;
  const CHILD_START = 6;
  const JOB_EMPTY = 4;
  const signals: Record<string, number> = {
    SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5, SIGABRT: 6, SIGIOT: 6,
    SIGBUS: 7, SIGFPE: 8, SIGKILL: 9, SIGUSR1: 10, SIGSEGV: 11, SIGUSR2: 12,
    SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15, SIGSTKFLT: 16, SIGCHLD: 17, SIGCONT: 18,
    SIGSTOP: 19, SIGTSTP: 20, SIGTTIN: 21, SIGTTOU: 22, SIGURG: 23, SIGXCPU: 24,
    SIGXFSZ: 25, SIGVTALRM: 26, SIGPROF: 27, SIGWINCH: 28, SIGIO: 29, SIGPOLL: 29,
    SIGPWR: 30, SIGSYS: 31,
  };
  const errnoNames: Record<number, string> = {
    1: "E2BIG", 2: "EACCES", 6: "EAGAIN", 8: "EBADF", 12: "ECHILD", 21: "EFAULT", 27: "EINTR", 28: "EINVAL", 29: "EIO",
    33: "EMFILE", 44: "ENOENT", 45: "ENOEXEC", 48: "ENOMEM", 52: "ENOSYS", 54: "ENOTDIR", 58: "ENOTSUP", 63: "EPERM", 64: "EPIPE", 71: "ESRCH", 76: "ENOTCAPABLE",
  };
  const nodeErrnos: Record<string, number> = {
    EPERM: -1, ENOENT: -2, ESRCH: -3, EINTR: -4, EIO: -5, E2BIG: -7, ENOEXEC: -8, EBADF: -9, ECHILD: -10, EAGAIN: -11,
    ENOMEM: -12, EACCES: -13, EFAULT: -14, EINVAL: -22, EMFILE: -24, EPIPE: -32, ENOSYS: -38, ENOTDIR: -20, ENOTSUP: -95,
  };
  const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;

  type StdioMode = "pipe" | "inherit" | "ignore";
  interface Exit { kind: number; code: number }
  interface SpawnOptions {
    cmd?: unknown;
    cwd?: string | URL;
    env?: Record<string, unknown>;
    stdio?: unknown;
    stdin?: unknown;
    stdout?: unknown;
    stderr?: unknown;
    ipc?: unknown;
    signal?: AbortSignal;
    killSignal?: string | number;
    timeout?: number;
    maxBuffer?: number | string;
    onExit?: (child: unknown, exitCode: number | null, signalCode: string | number | null, error: unknown) => void;
    _ipc?: boolean;
    _ipcTarget?: BunWasm.NodeEmitter;
    [key: string]: unknown;
  }
  interface SpawnMeta {
    processKind: "process" | "thread";
    executable: string;
    argv: string[];
    cwd: string;
    env: Record<string, string>;
    stdin: StdioMode;
    stdout: StdioMode;
    stderr: StdioMode;
    worker?: WorkerSpawn;
  }
  /** A guest thread started as a process. Only worker_threads, through spawnWorker, supplies one. */
  type WorkerSpawn = object;
  type SpawnOperation = { kind: "process" } | { kind: "thread"; worker: WorkerSpawn };
  type Input = { data: Uint8Array } | { stream: AsyncIterable<unknown> } | null;
  interface Spec { meta: SpawnMeta; options: SpawnOptions; input: Input }
  interface Started extends Spec {
    pid: number;
    job: number;
    /** wait consumes the host record; every observer shares this one cached outcome. */
    outcome: Exit | null;
    /** null until startup and its diagnostic publication are final. */
    startupDetail: string | null;
    /** Parent ends, -1 when absent. Outputs are stdout then stderr. */
    stdinFd: number;
    outputFds: number[];
    discard: boolean[];
    worker: { input: number; output: number } | null;
    ipc: BunWasm.IpcDescriptors | null;
  }
  type SinkCallback = (error?: unknown) => void;
  interface Sink {
    write(chunk: unknown, callback?: SinkCallback): number;
    flush(): boolean;
    destroy(error?: unknown): void;
    end(chunk?: unknown, callback?: SinkCallback): void;
    watch(): Uint8Array;
    readonly closed: boolean;
    ref(): Sink;
    unref(): Sink;
  }
  interface OutputState {
    fd: number;
    discard: boolean;
    ready(): boolean;
    end(): void;
    error(error: unknown): void;
    consume(chunk: Uint8Array): void;
  }
  type Pipe = ReadableStream<Uint8Array> & { text(): Promise<string>; bytes(): Promise<Uint8Array>; arrayBuffer(): Promise<ArrayBuffer>; json(): Promise<unknown> };
  interface Child {
    pid: number;
    stdin: Sink | null;
    stdout: Pipe | null;
    stderr: Pipe | null;
    exited: Promise<number>;
    exitCode: number | null;
    signalCode: string | number | null;
    killed: boolean;
    exitedDueToTimeout: boolean;
    exitedDueToMaxBuffer: boolean;
    kill(signal?: string | number): void;
    ref(): Child;
    unref(): Child;
    resourceUsage(): undefined;
    [Symbol.asyncDispose](): Promise<void>;
    send?: BunWasm.ChildIpc["send"];
    disconnect?: () => void;
    _finishWorker?: () => void;
    _abortWorker?: () => void;
    _workerChannel?: { input: number; output: number };
  }
  const web = internal.web as unknown as {
    ReadableStream: new(source: UnderlyingDefaultSource<Uint8Array>) => ReadableStream<Uint8Array>;
  };

  function unsupported(message: string) {
    return Object.assign(new Error(`${message} is not supported in bun-wasm`), { code: "ERR_NOT_SUPPORTED_IN_WASM" });
  }

  // A negative runtime_proc result becomes the Node error for its errno.
  function processError(result: number, syscall: string, path?: string, detail = "") {
    const code = errnoNames[-result] || `E${-result}`;
    const error: Error & { code: string; errno?: number; syscall: string; path?: string } = Object.assign(
      new Error((path === undefined ? `${syscall} ${code}` : `${syscall} ${path} ${code}`) + (detail ? `: ${detail}` : "")),
      { code, errno: nodeErrnos[code], syscall });
    if (path !== undefined) error.path = path;
    // WebKit stacks contain only frames; stack-only consumers still need the refusal reason.
    const header = `${error.name}: ${error.message}`;
    const stack = error.stack;
    if (!stack) error.stack = header;
    else if (stack !== header && !stack.startsWith(`${header}\n`)) error.stack = `${header}\n${stack}`;
    return error;
  }

  function signalNumber(signal: string | number = "SIGTERM") {
    const number = typeof signal === "number" ? signal : signals[String(signal).toUpperCase()];
    if (!Number.isInteger(number) || number < 0 || number > 64) throw new TypeError(`Unknown signal: ${signal}`);
    return number;
  }

  function signalName(number: number) {
    return Object.keys(signals).find((name) => signals[name] === number) || number;
  }

  function bytes(value: unknown): Uint8Array {
    if (typeof value === "string") return Buffer.from(value);
    if (value && typeof (value as { _bytes?: unknown })._bytes === "function") return (value as { _bytes(): Uint8Array })._bytes();
    return internal.toUint8(value as ArrayBufferView);
  }

  // 16-byte procPoll subscriptions: u32 kind, u32 id, u64 userdata (unused here).
  function subscription(kind: number, id: number): Uint8Array {
    const bytes = new Uint8Array(16);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, kind, true);
    view.setUint32(4, id >>> 0, true);
    return bytes;
  }

  function watching(list: Uint8Array[]): Uint8Array {
    return list.length ? internal.concatBytes(list) : new Uint8Array(0);
  }

  function stdioMode(value: unknown, fd: number, fallback: StdioMode): StdioMode {
    if (value === undefined) return fallback;
    if (value === null || value === "ignore") return "ignore";
    if (value === fd || value === "inherit") return "inherit";
    if (value === "pipe") return "pipe";
    if (fd === 0 && (typeof value !== "string" || value !== "ipc")) return "pipe";
    throw unsupported(`stdio redirection ${String(value)}`);
  }

  function validateCommandLength(cmd: unknown) {
    const argv = Array.isArray(cmd) ? cmd : cmd && (cmd as { cmd?: unknown[] }).cmd;
    if (Array.isArray(argv) && argv.length > 0xfffffffd) throw new TypeError("cmd array is too large");
  }

  const bunValueFlags = new Set(["--breakpoint-resolve", "--conditions", "--console-depth", "--cpu-prof-dir",
    "--cpu-prof-interval", "--cpu-prof-name", "--cron-period", "--cron-title", "--cwd", "--define",
    "--disable-warning", "--dns-result-order", "--drop", "--elide-lines", "--env-file", "--extension-order",
    "--feature", "--fetch-preconnect", "--filter", "--heap-prof-dir", "--heap-prof-interval", "--heap-prof-name",
    "--import", "--install", "--jsx-factory", "--jsx-fragment", "--jsx-import-source", "--jsx-runtime", "--loader",
    "--main-fields", "--max-http-header-size", "--origin", "--port", "--preload", "--redirect-warnings",
    "--require", "--shell", "--stack-trace-limit", "--title", "--trace-event-categories", "--trace-event-file-pattern",
    "--tsconfig-override", "--unhandled-rejections", "--user-agent", "--watch-kill-signal"]);

  function isAsciiWs(ch: string): boolean {
    return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
  }

  function shortValueLetter(flag: string): { letter: string; needsNext: boolean } | undefined {
    if (flag.length < 2 || flag[0] !== "-" || flag[1] === "-") return undefined;
    for (let i = 1; i < flag.length; i++) {
      const ch = flag[i]!;
      if ("deFlpru".includes(ch)) return { letter: ch, needsNext: i + 1 === flag.length };
      if (!"bhv".includes(ch)) return undefined;
    }
    return undefined;
  }

  function bunFlagNeedsNext(flag: string): boolean {
    return bunValueFlags.has(flag) || Boolean(shortValueLetter(flag)?.needsNext);
  }

  function bunFlagEvaluates(flag: string): boolean {
    const eq = flag.indexOf("=");
    const name = eq < 0 ? flag : flag.slice(0, eq);
    if (name === "--eval" || name === "--print") return true;
    const short = shortValueLetter(flag)?.letter;
    return short === "e" || short === "p";
  }

  function scanQuoted(raw: string, start: number, quote: string): number {
    let at = start;
    while (at < raw.length && raw[at] !== quote) at++;
    return Math.min(at + 1, raw.length);
  }

  function scanLongOption(raw: string, start: number): { end: number; value: string } {
    let at = start;
    while (at < raw.length && !isAsciiWs(raw[at]!) && raw[at] !== "=") at++;
    const flagEnd = at;
    const hasEq = at < raw.length && raw[at] === "=";
    if (hasEq) at++;
    while (!hasEq && at < raw.length && isAsciiWs(raw[at]!)) at++;
    const ch = raw[at];
    if (ch === "'" || ch === "\"") {
      at = scanQuoted(raw, at + 1, ch);
    } else if (hasEq) {
      while (at < raw.length && !isAsciiWs(raw[at]!)) at++;
    } else {
      at = flagEnd;
    }
    return { end: at, value: raw.slice(start, at) };
  }

  function scanPlainOption(raw: string, start: number): { end: number; value: string } {
    let at = start;
    let quote = "";
    let escape = false;
    let value = "";
    while (at < raw.length) {
      const ch = raw[at]!;
      if (!escape && !quote && isAsciiWs(ch)) break;
      at++;
      if (escape) { value += ch; escape = false; continue; }
      if (ch === "\\") { escape = true; continue; }
      if (quote === ch) { quote = ""; continue; }
      if (!quote && (ch === "'" || ch === "\"")) { quote = ch; continue; }
      value += ch;
    }
    return { end: at, value };
  }

  function stripParallelFromBunOptions(raw: string): string | null {
    const kept: string[] = [];
    let at = 0;
    let skipValue = false;
    let stop = false;
    let removed = false;
    while (at < raw.length) {
      if (isAsciiWs(raw[at]!)) { at++; continue; }
      const parsed = raw.startsWith("--", at) ? scanLongOption(raw, at) : scanPlainOption(raw, at);
      const token = raw.slice(at, parsed.end);
      at = parsed.end;
      if (!stop && !skipValue && (parsed.value === "--parallel" || parsed.value.startsWith("--parallel="))) {
        removed = true;
        continue;
      }
      kept.push(token);
      if (stop) continue;
      if (skipValue) { skipValue = false; continue; }
      if (parsed.value === "--" || !parsed.value.startsWith("-")) { stop = true; continue; }
      skipValue = bunFlagNeedsNext(parsed.value);
    }
    return removed ? kept.join(" ") : null;
  }

  function childRunsTest(argv: readonly string[]): boolean {
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === "test") return true;
      if (arg === "--" || arg === "-" || !arg.startsWith("-") || bunFlagEvaluates(arg)) return false;
      if (bunFlagNeedsNext(arg)) i++;
    }
    return false;
  }

  function isBunExecutableName(exe: string): boolean {
    const name = (exe.split("/").pop() ?? exe).replace(/\.wasm$/, "");
    return name === "bun" || name === "bunx";
  }

  function stripInheritedTestParallel(
    argv: readonly string[],
    env: Record<string, string>,
    parentEnv: Readonly<Record<string, string | undefined>>,
    explicitEnv: Record<string, unknown> | undefined,
  ): void {
    if (explicitEnv !== undefined) return;
    const inTestRunner = (typeof native.argv === "function" && native.argv()[1] === "test") || Boolean(internal.fromTestRunner);
    if (!inTestRunner) return;
    const exe = argv[0]!;
    const isExecPath = typeof native.execPath === "function" && exe === native.execPath();
    if (!isExecPath && !isBunExecutableName(exe)) return;
    if (childRunsTest(argv)) return;
    const inherited = parentEnv.BUN_OPTIONS;
    if (!inherited || env.BUN_OPTIONS === undefined) return;
    const cleaned = stripParallelFromBunOptions(env.BUN_OPTIONS);
    if (cleaned === null) return;
    if (cleaned) {
      env.BUN_OPTIONS = cleaned;
      return;
    }
    delete env.BUN_OPTIONS;
  }

  function normalize(cmd: unknown, options: SpawnOptions | undefined, sync: boolean, operation: SpawnOperation): Spec {
    if (!Array.isArray(cmd)) {
      options = (cmd || {}) as SpawnOptions;
      cmd = options.cmd;
    }
    options = options || {};
    if (!Array.isArray(cmd) || !cmd.length) throw new TypeError("cmd must be a non-empty array");
    validateCommandLength(cmd);
    if (options.serialization !== undefined && options.serialization !== "json") throw unsupported("Advanced child process serialization");
    if (options.ipc !== undefined && typeof options.ipc !== "function") throw new TypeError("ipc must be a function");
    if (sync && (options._ipc || options.ipc)) throw unsupported("Synchronous child process IPC");
    const argv = internal.require("package_scripts").spawnArguments(cmd.map(String), options.cwd);
    if (argv.some((arg) => arg.includes("\0"))) throw new TypeError("Command arguments cannot contain null bytes");
    const proc = process as unknown as BunWasm.GuestProcess;
    if (!native.hostCaps.proc_spawn) throw unsupported("Spawning a process without host process support");
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(options.env || proc.env)) if (value !== undefined) env[key] = String(value);
    if (operation.kind !== "thread") stripInheritedTestParallel(argv, env, proc.env, options.env);
    const io = options.stdio;
    const input = Array.isArray(io) ? io[0] : options.stdin;
    const output = Array.isArray(io) ? io[1] : options.stdout;
    const error = Array.isArray(io) ? io[2] : options.stderr;
    const requestedCwd = options.cwd instanceof URL ? decodeURIComponent(options.cwd.pathname) : String(options.cwd || native.cwd());
    const cwd = internal.require("path").resolve(native.cwd(), requestedCwd);
    const meta: SpawnMeta = { executable: argv[0], argv, cwd, env, processKind: operation.kind,
      stdin: stdioMode(input, 0, "ignore"),
      stdout: stdioMode(output, 1, "pipe"),
      stderr: stdioMode(error, 2, sync ? "pipe" : "inherit") };
    if (operation.kind === "thread") meta.worker = operation.worker;
    return { meta, options, input: prepareInput(input, sync) };
  }

  /** execvp lookup: slash-containing names bypass PATH; empty PATH entries mean cwd. */
  function executable(command: string, env: Readonly<Record<string, unknown>>, cwd: string): string | number {
    if (!command) return -44;
    if (command.includes("/")) {
      const result = native.procAccess(command, cwd);
      return result < 0 ? result : command;
    }
    let denied = false;
    for (const directory of String(env.PATH ?? "/bin:/usr/bin").split(":")) {
      // Admission must walk every original component: resolving `..` here could erase
      // a missing directory or turn traversal through an executable into a valid path.
      const base = directory.startsWith("/") ? directory : directory ? `${cwd}/${directory}` : cwd;
      const candidate = `${base}/${command}`;
      const result = native.procAccess(candidate, cwd);
      if (result === 0) return candidate;
      if (result === -2) denied = true;
      else if (result !== -44 && result !== -54) return result;
    }
    return denied ? -2 : -44;
  }

  function which(command: string, options: { PATH?: string; cwd?: string } = {}): string | null {
    if (typeof command !== "string" || command.includes("\0")) throw new TypeError("command must be a string without null bytes");
    const proc = process as unknown as BunWasm.GuestProcess;
    const cwd = internal.require("path").resolve(native.cwd(), options.cwd ?? native.cwd());
    const result = executable(command, { PATH: options.PATH ?? proc.env.PATH }, cwd);
    return typeof result === "string" ? internal.require("path").resolve(cwd, result) : null;
  }

  // The process service starts children asynchronously, so a bad cwd would only show up as an exit
  // status. Like POSIX spawn, report it as the spawn error, before any descriptor or child exists.
  function checkCwd({ executable, cwd }: SpawnMeta) {
    let code = "";
    try {
      if ((native.stat(cwd, false).mode & 0o170000) !== 0o040000) code = "ENOTDIR";
    } catch (error) {
      code = (error as { code?: string }).code || "EIO";
    }
    if (!code) return;
    throw Object.assign(new Error(`spawn ${executable} ${code}`), { code, errno: nodeErrnos[code], syscall: "spawn", path: executable });
  }

  // Every descriptor the call creates is released again if the spawn fails. Child ends are
  // closed here once procSpawn has taken its own references, so the child sees EOF or EPIPE
  // as soon as the last parent copy goes.
  function start(cmd: unknown, options: SpawnOptions | undefined, sync: boolean, operation: SpawnOperation = { kind: "process" }): Started {
    const spec = normalize(cmd, options, sync, operation);
    if (spec.options.signal && spec.options.signal.aborted) throw spec.options.signal.reason;
    if (spec.options.killSignal !== undefined) signalNumber(spec.options.killSignal);
    checkCwd(spec.meta);
    const selected = executable(spec.meta.executable, spec.meta.env, spec.meta.cwd);
    if (typeof selected === "number") throw processError(selected, "spawn", spec.meta.executable);
    spec.meta.executable = selected;
    const held = new Set<number>();
    const release = (fd: number) => { if (held.delete(fd)) native.procClose(fd); };
    const pipe = (): [number, number] => {
      const ends = native.procPipe();
      if (typeof ends === "number") throw processError(ends, "pipe");
      held.add(ends[0]);
      held.add(ends[1]);
      return ends;
    };
    const bindings: { child: number; parent: number }[] = [];
    const childEnds: number[] = [];
    try {
      let stdinFd = -1;
      const outputFds = [-1, -1];
      const discard = [false, false];
      let worker: Started["worker"] = null;
      let ipc: Started["ipc"] = null;
      [spec.meta.stdin, spec.meta.stdout, spec.meta.stderr].forEach((mode, fd) => {
        if (mode === "inherit") { bindings.push({ child: fd, parent: fd }); return; }
        const [read, write] = pipe();
        if (fd === 0) {
          // Ignored stdin is a pipe whose only writer is already gone: the child reads EOF.
          bindings.push({ child: 0, parent: read });
          childEnds.push(read);
          if (mode === "pipe") stdinFd = write; else release(write);
          return;
        }
        // Ignored output is drained and dropped; there is no /dev/null descriptor.
        bindings.push({ child: fd, parent: write });
        childEnds.push(write);
        outputFds[fd - 1] = read;
        discard[fd - 1] = mode === "ignore";
      });
      const { executable, argv, cwd } = spec.meta;
      let env = spec.meta.env;
      if (spec.meta.worker) {
        // Control channels are two more ordinary bindings. Each child number is the parent's own
        // descriptor number for that end, so it cannot collide with another binding, and the child
        // learns both from its environment. Only listed descriptors reach a child: grandchildren
        // inherit nothing implicitly.
        const toWorker = pipe();
        const fromWorker = pipe();
        bindings.push({ child: toWorker[0], parent: toWorker[0] }, { child: fromWorker[1], parent: fromWorker[1] });
        childEnds.push(toWorker[0], fromWorker[1]);
        worker = { input: fromWorker[0], output: toWorker[1] };
        env = Object.assign({}, env, { BUNWASM_WORKER_CONTROL: JSON.stringify({ input: toWorker[0], output: fromWorker[1] }) });
      }
      if (spec.options._ipc || spec.options.ipc) {
        const toChild = pipe();
        const fromChild = pipe();
        bindings.push({ child: toChild[0], parent: toChild[0] }, { child: fromChild[1], parent: fromChild[1] });
        childEnds.push(toChild[0], fromChild[1]);
        ipc = { input: fromChild[0], output: toChild[1] };
        env = Object.assign({}, env, { BUNWASM_IPC_CHANNEL: JSON.stringify({ input: toChild[0], output: fromChild[1] }) });
      }
      // Children join the caller's own job so job-wide signals and waits reach them; a detached
      // child starts a new foreground job instead. Failing to name the caller's job is an error.
      const detached = Boolean(spec.options.detached);
      let inherited = 0;
      if (!detached) {
        inherited = native.procJobOf(0);
        if (inherited <= 0) throw processError(inherited < 0 ? inherited : -28, "spawn", argv[0]);
      }
      const request: Record<string, unknown> = { executable, argv, env, cwd, job: inherited, fds: bindings };
      request.processKind = spec.meta.processKind;
      if (spec.meta.worker) request.worker = spec.meta.worker;
      const pid = native.procSpawn(JSON.stringify(request));
      if (pid < 0) {
        const detail = native.procSpawnError(0);
        throw processError(pid, "spawn", argv[0], typeof detail === "string" ? detail : "");
      }
      for (const fd of childEnds) release(fd);
      held.clear();
      // Only a job this child owns is ours to reap or kill; an inherited group belongs to its owner.
      const job = detached ? native.procJobOf(pid) : 0;
      return Object.assign(spec, { pid, job: job > 0 ? job : 0, outcome: null, startupDetail: null, stdinFd, outputFds, discard, worker, ipc });
    } catch (error) {
      for (const fd of Array.from(held)) release(fd);
      throw error;
    }
  }

  // The first successful wait consumes the host child. Kill probes, timeout races and teardown
  // all retain that winner on the launch record instead of waiting on the same pid again.
  function waitChild(child: Started): Exit | null {
    if (child.outcome) return child.outcome;
    if (!captureStartup(child)) return null;
    const result = native.procWait(child.pid);
    if (result === AGAIN) return null;
    if (typeof result === "number") throw processError(result, "wait");
    return child.outcome = { kind: result[0], code: result[1] };
  }

  function captureStartup(child: Started): boolean {
    if (child.startupDetail !== null) return true;
    const status = native.procStartStatus(child.pid);
    // Never consume across pending startup: a failure may publish between these imports.
    if (status === AGAIN) return false;
    const detail = status > 0 ? native.procSpawnError(child.pid) : "";
    if (detail === AGAIN) return false;
    child.startupDetail = typeof detail === "string" ? detail : "";
    return true;
  }

  // Reaps the child's job once every member has quiesced. A job already gone is reaped.
  function reapJob(job: number): boolean {
    if (!job) return true;
    return native.procWaitJob(job, 1) !== AGAIN;
  }

  // Hands a job this guest owns to a waiter that does not keep the event loop alive and reaps it
  // once every member has quiesced. Descendants may outlive their detached leader; neither
  // spawn nor spawnSync waits for them.
  function reapLater(job: number, child?: Started) {
    if (!job && !child) return;
    let exited = !child;
    internal.addIoWaiter({
      ref: false,
      step() {
        if (!exited) exited = waitChild(child!) !== null;
        return exited && reapJob(job);
      },
      fail() {},
      subscriptions: () => exited ? subscription(JOB_EMPTY, job) : subscription(CHILD_EXIT, child!.pid),
    });
  }

  function terminate(pid: number, job: number) {
    if (job && native.procKillJob(job, 9) >= 0) return;
    native.procKill(pid, 9);
  }

  // The synchronous paths sleep on exactly what they wait for; bounded so timeouts still fire.
  function sleepOn(list: Uint8Array[], timeout: number) {
    native.procPoll(watching(list), timeout);
  }

  // Bounded steps let the synchronous path drain all pipes while stdin is written.
  function readPipe(state: OutputState, consume: (chunk: Uint8Array) => void): boolean {
    if (state.fd < 0 || !state.ready()) return false;
    const chunk = native.procRead(state.fd, 65536);
    if (chunk === AGAIN) return false;
    if (typeof chunk !== "number") {
      if (!state.discard) consume(Buffer.from(chunk));
      return true;
    }
    const fd = state.fd;
    state.fd = -1;
    native.procClose(fd);
    if (chunk < 0) throw processError(chunk, "read");
    state.end();
    return true;
  }

  function writer(fd: number): Sink {
    const queue: { data: Uint8Array; callback?: SinkCallback }[] = [];
    let closing = false;
    let endCallback: SinkCallback | undefined;
    let closed = fd < 0;
    function complete(callback: SinkCallback | undefined, error?: unknown) {
      if (callback) callback(error);
    }
    function fail(error: unknown) {
      const pending = queue.splice(0);
      for (const item of pending) complete(item.callback, error);
      const callback = endCallback;
      endCallback = undefined;
      complete(callback, error);
    }
    function close() {
      if (closed) return;
      native.procClose(fd);
      closed = true;
    }
    function flush() {
      if (closed) return true;
      while (queue.length) {
        const item = queue[0]!;
        const count = native.procWrite(fd, item.data);
        if (count === AGAIN || count === 0) return false;
        if (count < 0) {
          // A write to a pipe nobody reads fails like Node's stream write.
          const error = -count === 64
            ? Object.assign(new Error("write EPIPE"), { code: "EPIPE", errno: -32, syscall: "write" })
            : processError(count, "write");
          fail(error);
          close();
          throw error;
        }
        if (count === item.data.length) {
          queue.shift();
          complete(item.callback);
        } else {
          item.data = item.data.subarray(count);
          return false;
        }
      }
      if (closing) {
        close();
        const callback = endCallback;
        endCallback = undefined;
        complete(callback);
      }
      return closed || !queue.length;
    }
    const sink: Sink = {
      write(chunk, callback) {
        if (closed || closing) {
          const error = Object.assign(new Error("write after end"), { code: "EPIPE", errno: -32, syscall: "write" });
          complete(callback, error);
          throw error;
        }
        const data = bytes(chunk);
        if (data.length) queue.push({ data: data.slice(), callback });
        else complete(callback);
        internal.markIoDirty?.();
        flush();
        return data.length;
      },
      flush,
      destroy(error) {
        if (closed) return;
        close();
        fail(error);
      },
      end(chunk, callback) {
        if (chunk !== undefined) {
          try { sink.write(chunk); }
          catch (error) { complete(callback, error); throw error; }
        }
        if (callback) endCallback = callback;
        closing = true;
        flush();
      },
      // Queued bytes wait for the pipe to drain.
      watch() { return !closed && queue.length ? subscription(WRITABLE, fd) : new Uint8Array(0); },
      get closed() { return closed; },
      ref() { return sink; },
      unref() { return sink; },
    };
    return sink;
  }

  // Conversion can invoke caller code. Complete it before reserving descriptors or launching.
  function prepareInput(input: unknown, sync: boolean): Input {
    if (input === undefined || input === null || input === "pipe" || input === "inherit" || input === "ignore" || input === 0) return null;
    if (typeof (input as { getReader?: unknown }).getReader === "function") {
      if (sync) throw unsupported("Synchronous streaming stdin");
      return { stream: input as AsyncIterable<unknown> };
    }
    return { data: bytes(input).slice() };
  }

  function initialInput(input: Input, sink: Sink) {
    if (!input) return;
    if ("stream" in input) {
      (async () => { for await (const chunk of input.stream) sink.write(chunk); sink.end(); })().catch(() => sink.destroy());
      return;
    }
    sink.end(input.data);
  }

  // A child may stop reading stdin and still produce output or exit successfully.
  function supplyInput(sink: Sink, action: () => void) {
    try { action(); } catch (error) {
      if ((error as { code?: string }).code !== "EPIPE") throw error;
      sink.destroy();
    }
  }

  const workerChildren = new Set<Child>();
  let workersFinalized = false;
  internal.finalizeWorkerChildren = function finalizeWorkerChildren() {
    if (workersFinalized) return;
    workersFinalized = true;
    const errors: unknown[] = [];
    for (const child of workerChildren) {
      workerChildren.delete(child);
      try { child.kill(9); } catch (error) { errors.push(error); }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "Worker exit cleanup failed");
  };
  function trackWorkerChild(child: Child) {
    if (workersFinalized) {
      child.kill(9);
      return;
    }
    workerChildren.add(child);
  }

  function spawn(cmd: unknown, options?: SpawnOptions): Child {
    return run(cmd, options);
  }

  /** Internal only: public Bun.spawn and node:child_process options cannot reach this. */
  function spawnWorker(cmd: unknown, options: SpawnOptions, worker: WorkerSpawn): Child {
    return run(cmd, options, { kind: "thread", worker });
  }

  function run(cmd: unknown, options?: SpawnOptions, operation: SpawnOperation = { kind: "process" }): Child {
    const spec = start(cmd, options, false, operation);
    // The startup notification and onExit run in the frame current at spawn(); the exited Promise,
    // output streams and stdin callbacks keep their own frames.
    const frame = frames.capture();
    let observingStart = typeof spec.options._onSpawn === "function";
    let pendingSpawn = false;
    internal.require("net");
    const sink = writer(spec.stdinFd);
    const outputs: (Pipe | null)[] = [];
    const maxBuffer = spec.options.maxBuffer === undefined ? DEFAULT_MAX_BUFFER : Number(spec.options.maxBuffer);
    async function capture(stream: ReadableStream<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> {
      const reader = stream.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const result = await reader.read();
        if (result.done) break;
        const chunk = result.value;
        chunks.push(chunk);
        size += chunk.length;
        if (size <= maxBuffer) continue;
        child.exitedDueToMaxBuffer = true;
        child.kill(spec.options.killSignal);
        await reader.cancel();
        break;
      }
      return internal.concatBytes(chunks);
    }
    let closed = false;
    let settled = false;
    let referenced = true;
    let reaped = false;
    let registered = false;
    const waiter: BunWasm.IoWaiter = { step, fail, subscriptions, ref: true };
    const states = spec.outputFds.map((fd, index): OutputState => {
      const discard = spec.discard[index];
      let requested = fd >= 0 && !discard;
      const state: OutputState = { fd, discard, ready: () => !cancelled && requested, end() {}, error() {}, consume() {} };
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      let wake: (() => void) | null = null;
      let cancelled = false;
      let ended = false;
      const notify = () => { if (wake) wake(); wake = null; };
      const wakeIo = () => {
        if (!registered) return;
        refreshRef();
        internal.markIoDirty?.();
        const host = native as unknown as { wake?: (timeout: number) => void };
        host.wake?.(0);
      };
      const stream = fd >= 0 && !discard ? new web.ReadableStream({
        start(c) { controller = c; },
        pull() {
          requested = true;
          wakeIo();
          if (state.fd >= 0) return new Promise<void>((resolve) => { wake = resolve; });
        },
        cancel() {
          cancelled = true;
          requested = false;
          if (state.fd >= 0) native.procClose(state.fd);
          state.fd = -1;
          notify();
          wakeIo();
        },
      }) : null;
      state.ready = () => !cancelled && (discard || requested);
      state.end = () => { requested = false; if (controller && !cancelled && !ended) controller.close(); ended = true; notify(); };
      state.error = (error) => { requested = false; if (controller && !cancelled && !ended) controller.error(error); ended = true; notify(); };
      state.consume = (chunk) => {
        if (cancelled) return;
        if (!discard) requested = false;
        controller?.enqueue(chunk);
        notify();
      };
      outputs.push(stream && Object.assign(stream, {
        text: () => capture(stream).then((data) => new TextDecoder().decode(data)),
        bytes: () => capture(stream),
        arrayBuffer: () => capture(stream).then((data) => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)),
        json: () => capture(stream).then((data) => JSON.parse(new TextDecoder().decode(data))),
      }));
      return state;
    });
    let resolveExit!: (code: number) => void;
    let rejectExit!: (error: unknown) => void;
    let timer: unknown;
    let abort: (() => void) | undefined;
    const exited = new Promise<number>((resolve, reject) => { resolveExit = resolve; rejectExit = reject; });
    const child: Child = {
      pid: spec.pid, stdin: spec.stdinFd >= 0 ? sink : null, stdout: outputs[0], stderr: outputs[1],
      exited, exitCode: null, signalCode: null, killed: false,
      exitedDueToTimeout: false, exitedDueToMaxBuffer: false,
      kill(signal) {
        if (settled) return;
        const number = signalNumber(signal);
        if (observeAndWait()) return;
        // Signal 0 only asks whether the child is still alive.
        if (!number) return;
        const status = native.procKill(spec.pid, number);
        if (status < 0) {
          if (observeAndWait()) return;
          throw processError(status, "kill");
        }
        child.killed = true;
        // Requests do not classify completion; even SIGKILL may lose to an already selected exit.
      },
      ref() { referenced = true; refreshRef(); return child; },
      unref() { referenced = false; refreshRef(); return child; },
      resourceUsage() { return undefined; },
      async [Symbol.asyncDispose]() { if (!settled) child.kill(); await exited; },
    };
    let ipc: BunWasm.ChildIpc | undefined;
    if (spec.ipc) {
      const target = spec.options._ipcTarget || new (internal.require("events"))();
      ipc = internal.require("child_ipc").open(target, spec.ipc);
      Object.defineProperty(child, "connected", { get: () => ipc!.connected });
      child.send = ipc.send;
      child.disconnect = ipc.disconnect;
      if (typeof spec.options.ipc === "function") target.on("message", message => (spec.options.ipc as (message: unknown, child: Child) => void)(message, child));
    }
    function clearExitHooks() {
      if (timer) internal.realTimers.clearTimeout(timer);
      if (abort) spec.options.signal!.removeEventListener("abort", abort);
    }
    function finish(status: Exit) {
      ipc?.finish();
      try {
        settle(status);
      } finally {
        // onExit was the last callback in the spawn frame.
        frame.release();
      }
    }
    function settle(status: Exit) {
      if (status.kind === 2) {
        // The wait has already consumed the child. Do not signal or wait it a second time.
        settled = true;
        clearExitHooks();
        const error = processError(-status.code, "spawn", spec.meta.executable, spec.startupDetail || "");
        rejectExit(error);
        if (typeof spec.options.onExit === "function") frame.run(spec.options.onExit, spec.options, [child, null, null, error]);
        return;
      }
      const signalCode = status.kind === 1 ? signalName(status.code) : null;
      const code = status.kind === 1 ? 128 + status.code : status.code;
      settled = true;
      child.exitCode = signalCode === null ? code : null;
      child.signalCode = signalCode;
      clearExitHooks();
      resolveExit(code);
      if (typeof spec.options.onExit === "function") frame.run(spec.options.onExit, spec.options, [child, child.exitCode, child.signalCode, null]);
    }
    function close() {
      if (closed) return;
      closed = true;
      try {
        workerChildren.delete(child);
        ipc?.end();
        sink.destroy();
      } finally {
        frame.release();
      }
    }
    function observeStart(): boolean {
      if (!observingStart) return true;
      const startup = native.procStartStatus(spec.pid);
      // Do not consume a completion racing entry: retain the record until startup is final.
      if (startup === AGAIN) return false;
      observingStart = false;
      if (startup === 0) pendingSpawn = true;
      return true;
    }
    function observeAndWait(): Exit | null {
      if (!observeStart()) return null;
      return waitChild(spec);
    }
    function refreshRef() {
      waiter.ref = referenced && (!settled || states.some((state) => state.fd >= 0 && state.ready()));
    }
    function step() {
      if (closed) return true;
      if (!settled) {
        // Every consuming path, including kill probes, observes startup first.
        observeStart();
        // Kill probes cache entry synchronously, but Node events stay on the async step.
        if (pendingSpawn) {
          pendingSpawn = false;
          frame.run(spec.options._onSpawn as () => void, spec.options, []);
        }
      }
      // Read ready output before consuming exit so a fast child's buffered stdout/stderr
      // resolves its pending reader ahead of child.exited / Node 'exit' listeners.
      let progress = false;
      for (const state of states) if (readPipe(state, state.consume)) progress = true;
      if (!settled) {
        const status = observeAndWait();
        if (status) {
          sink.destroy(Object.assign(new Error("stdin closed before drain"), { code: "EPIPE", errno: -32, syscall: "write" }));
          finish(status);
        }
      }
      if (!settled) {
        try { sink.flush(); } catch (error) {
          // The child closed its stdin with input still queued: drop the input, but the child
          // keeps running. Only that EPIPE is tolerated; anything else fails the child.
          if ((error as { code?: string }).code !== "EPIPE") throw error;
          sink.destroy();
        }
      }
      if (settled && !reaped) reaped = reapJob(spec.job);
      if (settled && states.every((state) => state.fd < 0)) {
        if (!reaped) reapLater(spec.job);
        if (!spec.meta.worker) close();
        return true;
      }
      refreshRef();
      return progress ? "progress" : false;
    }
    // What the idle event loop sleeps on: output, a blocked stdin write, and the exit itself.
    function subscriptions() {
      const list: Uint8Array[] = [];
      for (const state of states) if (state.fd >= 0 && state.ready()) list.push(subscription(READABLE, state.fd));
      if (!settled) {
        list.push(subscription(CHILD_EXIT, spec.pid));
        if (observingStart) list.push(subscription(CHILD_START, spec.pid));
        list.push(sink.watch());
      } else if (!reaped && spec.job) list.push(subscription(JOB_EMPTY, spec.job));
      return watching(list);
    }
    function fail(error: unknown) {
      try {
        teardown(error);
      } finally {
        close();
      }
    }
    function teardown(error: unknown) {
      // Public failure is final, but teardown must still observe the selected child outcome.
      const pending = !settled;
      if (pending) terminate(spec.pid, spec.job);
      if (!reaped) reapLater(spec.job, pending ? spec : undefined);
      settled = true;
      clearExitHooks();
      for (const state of states) {
        if (state.fd >= 0) native.procClose(state.fd);
        state.fd = -1;
        state.error(error);
      }
      sink.destroy(error);
      close();
      rejectExit(error);
    }
    Object.defineProperty(child, "_finishWorker", { value: close });
    if (spec.worker) Object.defineProperty(child, "_workerChannel", { value: spec.worker });
    Object.defineProperty(child, "_abortWorker", { value() {
      try {
        abortWorker();
      } finally {
        frame.release();
      }
    } });
    function abortWorker() {
      if (!settled) terminate(spec.pid, spec.job);
      if (!reaped) reapLater(spec.job, spec);
      for (const state of states) {
        if (state.fd >= 0) native.procClose(state.fd);
        state.fd = -1;
        state.end();
      }
      settled = true;
      resolveExit(1);
      close();
    }
    registered = true;
    internal.addIoWaiter(waiter);
    if (spec.meta.worker) trackWorkerChild(child);
    supplyInput(sink, () => initialInput(spec.input, sink));
    if (Number(spec.options.timeout) > 0) timer = internal.realTimers.setTimeout(() => { child.exitedDueToTimeout = true; child.kill(spec.options.killSignal); }, Number(spec.options.timeout));
    if (spec.options.signal) {
      abort = () => child.kill(spec.options.killSignal);
      spec.options.signal.addEventListener("abort", abort, { once: true });
    }
    return child;
  }

  function spawnSync(cmd: unknown, options?: SpawnOptions): Loose {
    validateCommandLength(cmd);
    const spec = start(cmd, options, true);
    const chunks: Uint8Array[][] = [[], []];
    const states = spec.outputFds.map((fd, index): OutputState => ({ fd, discard: spec.discard[index], ready: () => true, end() {}, error() {}, consume() {} }));
    const sink = writer(spec.stdinFd);
    const started = native.now();
    const maxBuffer = spec.options.maxBuffer === undefined ? DEFAULT_MAX_BUFFER : Number(spec.options.maxBuffer);
    const timeout = Number(spec.options.timeout);
    const sizes = [0, 0];
    let status: Exit | null = null;
    let timedOut = false;
    let result: Loose;
    function wait() {
      const list: Uint8Array[] = [];
      for (const state of states) if (state.fd >= 0) list.push(subscription(READABLE, state.fd));
      if (!status) list.push(subscription(CHILD_EXIT, spec.pid));
      list.push(sink.watch());
      const left = timeout > 0 && !timedOut ? started + timeout - native.now() : 25;
      sleepOn(list, Math.max(1, Math.min(25, Math.ceil(left))));
    }
    function outcome(extra: Record<string, unknown>) {
      const signalCode = status!.kind === 1 ? signalName(status!.code) : null;
      return Object.assign({ pid: spec.pid, success: false, exitCode: status!.kind === 0 ? status!.code : null, signalCode,
        stdout: Buffer.from(internal.concatBytes(chunks[0])), stderr: Buffer.from(internal.concatBytes(chunks[1])) }, extra);
    }
    function checkTimeout() {
      if (status || timedOut || !(timeout > 0) || native.now() - started < timeout) return;
      timedOut = true;
      const requested = native.procKill(spec.pid, signalNumber(spec.options.killSignal));
      if (requested < 0 && !(status = waitChild(spec))) throw processError(requested, "kill");
    }
    try {
      supplyInput(sink, () => { initialInput(spec.input, sink); sink.end(); });
      while (!status || states.some((state) => state.fd >= 0)) {
        supplyInput(sink, () => { sink.flush(); });
        states.forEach((state, i) => readPipe(state, (chunk) => {
          sizes[i] += chunk.length;
          if (sizes[i] > maxBuffer) throw Object.assign(new Error("Child process output exceeds maxBuffer"), { code: "ENOBUFS" });
          chunks[i].push(chunk);
        }));
        if (!status) status = waitChild(spec);
        checkTimeout();
        if (!status || states.some((state) => state.fd >= 0)) wait();
      }
      const error = status.kind === 2 ? processError(-status.code, "spawn", spec.meta.executable, spec.startupDetail || "") : undefined;
      result = outcome({ success: status.kind === 0 && status.code === 0, exitedDueToTimeout: timedOut, ...(error ? { error } : {}) });
    } catch (error) {
      if (!status) terminate(spec.pid, spec.job);
      // Selection can precede completion publication. Observe the winner before reaping it.
      while (!(status = waitChild(spec))) wait();
      result = outcome({ error });
    } finally {
      for (const fd of [spec.stdinFd].concat(spec.outputFds)) if (fd >= 0) native.procClose(fd);
      if (!reapJob(spec.job)) reapLater(spec.job);
    }
    if (status!.kind === 2) throw processError(-status!.code, "spawn", spec.meta.executable, spec.startupDetail || "");
    return result;
  }

  // A deliberately small shell tokenizer. Shell operators and expansions never
  // escape into native executables; quoted JavaScript passed to bun -e is safe.
  function shellArgs(command: unknown) {
    const args: string[] = [];
    let token = "";
    let quote = "";
    let escaped = false;
    let active = false;
    for (const ch of String(command)) {
      if (escaped) { token += ch; escaped = false; active = true; continue; }
      if (ch === "\\" && quote !== "'") { escaped = true; active = true; continue; }
      if (quote) {
        if (ch === quote) quote = "";
        else token += ch;
        continue;
      }
      if (ch === "'" || ch === '"') { quote = ch; active = true; continue; }
      if (/\s/.test(ch)) {
        if (active) args.push(token);
        token = ""; active = false;
        continue;
      }
      if (/[|&;<>()$`*?{}[\]~]/.test(ch)) throw unsupported("Shell operators and expansion");
      token += ch; active = true;
    }
    if (quote || escaped) throw new TypeError("Unterminated shell quote");
    if (active) args.push(token);
    return args;
  }

  // The Node wrappers are deliberately duck-typed: their option bags and emitters mirror Node's own.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Loose = any;

  function nodeChildProcess() {
    const EventEmitter = internal.require("events");
    const { Readable, Writable } = internal.builtin("node:stream");

    function nodeOptions(options: Loose = {}) {
      if (options.serialization !== undefined && options.serialization !== "json") throw unsupported("Advanced child process serialization");
      const io = options.stdio === undefined ? "pipe" : options.stdio;
      const stdio = Array.isArray(io) ? io : [io, io, io];
      const channels = stdio.filter((mode: unknown) => mode === "ipc").length;
      if (channels > 1) throw new TypeError("Only one IPC channel is allowed");
      if (stdio.slice(0, 3).includes("ipc")) throw unsupported("IPC in stdin/stdout/stderr");
      return Object.assign({}, options, { stdio, _ipc: channels === 1 });
    }

    function nodeArgv(command: string, args: string[], options: Loose) {
      if (options.shell) return shellArgs([command].concat(args).join(" "));
      return [command].concat(args);
    }

    function nodeReadable(stream: Loose) {
      if (!stream) return null;
      const reader = stream.getReader();
      let pumping = false;
      let ended = false;
      let resolveDrained: (() => void) | undefined;
      const drained = new Promise<void>((resolve) => { resolveDrained = resolve; });
      const complete = () => {
        ended = true;
        resolveDrained?.();
        resolveDrained = undefined;
      };
      const readable = new Readable({
        read() { void pump(); },
        destroy(error, callback) {
          ended = true;
          reader.cancel().then(
            () => { complete(); callback(error); },
            (failure: unknown) => { complete(); callback(error ?? failure); },
          );
        },
      });
      function pump() {
        if (pumping || ended) return;
        pumping = true;
        const stepRead = () => {
          reader.read().then(
            ({ value, done }: { value?: Uint8Array; done: boolean }) => {
              try {
                if (ended) { pumping = false; return; }
                if (done) {
                  pumping = false;
                  complete();
                  readable.push(null);
                  return;
                }
                if (readable.push(Buffer.from(value!)) && !ended) {
                  stepRead();
                  return;
                }
                pumping = false;
              } catch (error) {
                pumping = false;
                readable.destroy(error);
              }
            },
            (error: unknown) => {
              pumping = false;
              readable.destroy(error);
            },
          );
        };
        stepRead();
      }
      (readable as Loose)._childDrained = drained;
      void pump();
      return readable;
    }

    function nodeWritable(sink: Loose) {
      if (!sink) return null;
      return new Writable({
        write(chunk, encoding, callback) {
          let completed = false;
          const complete = (error?: unknown) => {
            if (completed) return;
            completed = true;
            callback(error);
          };
          try { sink.write(typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk, complete); }
          catch (error) { complete(error); }
        },
        final(callback) {
          try { sink.end(undefined, callback); }
          catch (error) { callback(error); }
        },
        destroy(error, callback) { sink.destroy(error); callback(error); },
      });
    }

    class ChildProcess extends (EventEmitter as unknown as new() => Loose) {
      constructor() {
        super();
        this.pid = undefined;
        this.exitCode = null;
        this.signalCode = null;
        this.killed = false;
        this.connected = false;
        this.stdin = null;
        this.stdout = null;
        this.stderr = null;
        this.stdio = [null, null, null];
      }
      kill(signal = "SIGTERM") {
        if (!this._child || this.exitCode !== null || this.signalCode !== null) return false;
        this._child.kill(signal);
        this.killed = signalNumber(signal) !== 0;
        return true;
      }
      ref() { if (this._child) this._child.ref(); return this; }
      unref() { if (this._child) this._child.unref(); return this; }
      send(message: unknown, handle?: unknown, options?: unknown, callback?: unknown) {
        if (!this.channel) throw Object.assign(new Error("Channel is closed"), { code: "ERR_IPC_CHANNEL_CLOSED" });
        return this.channel.send(message, handle, options, callback);
      }
      disconnect() {
        if (!this.channel) throw Object.assign(new Error("IPC channel is already disconnected"), { code: "ERR_IPC_DISCONNECTED" });
        this.channel.disconnect();
      }
    }

    function drainNodeOutputs(child: Loose) {
      for (const stream of [child.stdout, child.stderr]) stream?.resume();
      return Promise.all(child._drains);
    }

    function reportExit(child: Loose, code: number) {
      child.signalCode = child._child.signalCode;
      child.exitCode = child.signalCode === null ? code : null;
      child.emit("exit", child.exitCode, child.signalCode);
      // Web stream completion schedules Node stream end callbacks as immediates.
      // Give those callbacks a turn before close, including unread output pipes.
      drainNodeOutputs(child).then(() => internal.realTimers.setImmediate(() => child.emit("close", child.exitCode, child.signalCode)));
    }

    function nodeSpawnError(error: Loose, command: string, args: string[], sync: boolean) {
      // Preserve arbitrary AbortSignal reasons, including null; only errors have spawn metadata.
      if (error !== null && typeof error === "object") Object.assign(error, {
        syscall: `${sync ? "spawnSync" : "spawn"} ${command}`, path: String(command), spawnargs: args.slice(),
      });
      return error;
    }

    function failedNodeChild(child: Loose, error: Loose, options: Loose) {
      const piped = (fd: number) => options.stdio[fd] === undefined || options.stdio[fd] === null || options.stdio[fd] === "pipe";
      child.stdin = piped(0) ? new Writable({ write(_chunk, _encoding, callback) { callback(); }, final(callback) { callback(); } }) : null;
      child.stdout = piped(1) ? new Readable({ read() {} }) : null;
      child.stderr = piped(2) ? new Readable({ read() {} }) : null;
      child.stdio = [child.stdin, child.stdout, child.stderr];
      internal.nextTick(() => {
        child.exitCode = error?.errno ?? -2;
        child.emit("error", error);
        child.stdin?.destroy();
        for (const stream of [child.stdout, child.stderr]) if (stream) { stream.resume(); stream.push(null); }
        internal.realTimers.setImmediate(() => child.emit("close", child.exitCode, null));
      });
      return child;
    }

    function nodeSpawn(command: string, args?: Loose, options?: Loose) {
      if (!Array.isArray(args)) { options = args || {}; args = []; }
      options = nodeOptions(options);
      const child = new ChildProcess();
      const argv = nodeArgv(command, args, options);
      child.spawnfile = String(command);
      child.spawnargs = argv;
      try { child._child = spawn(argv, Object.assign({}, options, { _onSpawn: () => child.emit("spawn"), _ipcTarget: child })); } catch (error) {
        return failedNodeChild(child, nodeSpawnError(error, command, args, false), options);
      }
      child.pid = child._child.pid;
      child.stdin = nodeWritable(child._child.stdin);
      child.stdout = nodeReadable(child._child.stdout);
      child.stderr = nodeReadable(child._child.stderr);
      child.stdio = [child.stdin, child.stdout, child.stderr].concat(options.stdio.slice(3).map(() => null));
      child._drains = [child.stdout, child.stderr].filter(Boolean).map((stream) => stream._childDrained);
      if (options.signal) {
        const aborted = () => child.emit("error", Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR", cause: options.signal.reason }));
        options.signal.addEventListener("abort", aborted, { once: true });
        child.once("close", () => options.signal.removeEventListener("abort", aborted));
      }
      child._child.exited.then((code: number) => reportExit(child, code), (error: unknown) => {
        const failure = nodeSpawnError(error, command, args, false);
        child.exitCode = failure?.errno ?? -2;
        child.emit("error", failure);
        child.stdin?.destroy();
        // Startup errors still drain/close their existing descriptors, just like successful exits.
        drainNodeOutputs(child).then(() => internal.realTimers.setImmediate(() => child.emit("close", child.exitCode, null)));
      });
      return child;
    }

    function nodeSpawnSync(command: string, args?: Loose, options?: Loose) {
      if (!Array.isArray(args)) { options = args || {}; args = []; }
      options = nodeOptions(options);
      const argv = nodeArgv(command, args, options);
      const config = Object.assign({}, options);
      if (options.input !== undefined) config.stdio = [options.input].concat(options.stdio.slice(1));
      let result: Loose;
      try { result = spawnSync(argv, config); } catch (error) {
        return { pid: 0, status: null, signal: null, output: null, stdout: undefined, stderr: undefined,
          error: nodeSpawnError(error, command, args, true) };
      }
      const signal = result.signalCode;
      if (result.error) nodeSpawnError(result.error, command, args, true);
      if (result.exitedDueToTimeout) result.error = Object.assign(new Error("spawnSync timed out"), { code: "ETIMEDOUT", errno: -110, syscall: "spawnSync", path: String(command) });
      const encoding = options.encoding;
      const stdout = options.stdio[1] === "inherit" || options.stdio[1] === "ignore" ? null : encoding && encoding !== "buffer" ? result.stdout.toString(encoding) : result.stdout;
      const stderr = options.stdio[2] === "inherit" || options.stdio[2] === "ignore" ? null : encoding && encoding !== "buffer" ? result.stderr.toString(encoding) : result.stderr;
      return { pid: result.pid, status: result.error || signal ? null : result.exitCode, signal,
        output: [null, stdout, stderr], stdout, stderr, error: result.error };
    }

    function failure(command: string, result: Loose) {
      const { error, ...details } = result;
      if (error) return Object.assign(error, details);
      return Object.assign(new Error(`Command failed: ${command}\n${result.stderr}`), result, { code: result.status });
    }

    function execFileSync(command: string, args?: Loose, options?: Loose) {
      const result = nodeSpawnSync(command, args, options);
      if (result.error || result.status !== 0) throw failure(command, result);
      return result.stdout;
    }

    function execSync(command: string, options?: Loose) {
      const argv = shellArgs(command);
      return execFileSync(argv[0], argv.slice(1), options);
    }

    function execFile(command: string, args?: Loose, options?: Loose, callback?: Loose) {
      if (typeof args === "function") { callback = args; args = []; options = {}; }
      else if (!Array.isArray(args)) { callback = options; options = args || {}; args = []; }
      if (typeof options === "function") { callback = options; options = {}; }
      options = Object.assign({ maxBuffer: 1024 * 1024 }, options);
      const child = nodeSpawn(command, args, options);
      const out: Loose[] = [];
      const err: Loose[] = [];
      let reported = false;
      const sizes = [0, 0];
      function collect(chunk: Loose, parts: Loose[], fd: number) {
        sizes[fd] += chunk.length;
        if (sizes[fd] <= options.maxBuffer) { parts.push(Buffer.from(chunk)); return; }
        child.kill(options.killSignal);
        complete(Object.assign(new Error("Child process output exceeds maxBuffer"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }));
      }
      if (child.stdout) child.stdout.on("data", (chunk: Loose) => collect(chunk, out, 0));
      if (child.stderr) child.stderr.on("data", (chunk: Loose) => collect(chunk, err, 1));
      function complete(error?: Loose) {
        if (reported) return;
        reported = true;
        const encoding = options.encoding === undefined ? "utf8" : options.encoding;
        const stdout = encoding === "buffer" || encoding === null ? Buffer.concat(out) : Buffer.concat(out).toString(encoding);
        const stderr = encoding === "buffer" || encoding === null ? Buffer.concat(err) : Buffer.concat(err).toString(encoding);
        if (error) Object.assign(error, { stdout, stderr });
        if (typeof callback === "function") callback(error, stdout, stderr);
      }
      child.on("error", complete);
      child.on("close", (code: number, signal: string) => complete(code === 0 ? null : Object.assign(new Error(`Command failed: ${command}`), { code, signal, killed: child.killed })));
      return child;
    }

    function exec(command: string, options?: Loose, callback?: Loose) {
      if (typeof options === "function") { callback = options; options = {}; }
      const argv = shellArgs(command);
      return execFile(argv[0], argv.slice(1), options, callback);
    }

    function inheritedExecArgv(flags: string[]): string[] {
      const kept: string[] = [];
      for (let index = 0; index < flags.length; index++) {
        const flag = flags[index]!;
        if (flag === "-e" || flag === "--eval" || flag === "-p" || flag === "--print" || flag === "--cwd") {
          index++;
          continue;
        }
        if (flag.startsWith("--cwd=")) continue;
        kept.push(flag);
        if (bunFlagNeedsNext(flag) && index + 1 < flags.length) {
          kept.push(flags[++index]!);
        }
      }
      return kept;
    }

    function fork(modulePath: string, args?: Loose, options?: Loose) {
      if (!Array.isArray(args)) { options = args || {}; args = []; }
      options = options || {};
      // The parent's flags, less the code `bun run -e CODE entry` kept there: replayed in a child, it
      // would run instead of the child's entry.
      const execArgs = options.execArgv || inheritedExecArgv((process as unknown as BunWasm.GuestProcess).execArgv);
      const mode = options.stdio || (options.silent ? "pipe" : "inherit");
      const stdio = Array.isArray(mode) ? mode : [mode, mode, mode, "ipc"];
      if (!stdio.includes("ipc")) throw Object.assign(new Error("Fork requires an IPC channel"), { code: "ERR_CHILD_PROCESS_IPC_REQUIRED" });
      const config = Object.assign({}, options, { stdio });
      return nodeSpawn(options.execPath || (process as unknown as BunWasm.GuestProcess).execPath, execArgs.concat([String(modulePath)], args), config);
    }

    const custom = Symbol.for("nodejs.util.promisify.custom");
    function promisified(fn: Loose) {
      return (...args: Loose[]) => {
        let child: Loose;
        const promise: Loose = new Promise((resolve, reject) => {
          child = fn(...args, (error: Loose, stdout: Loose, stderr: Loose) => error ? reject(error) : resolve({ stdout, stderr }));
        });
        promise.child = child;
        return promise;
      };
    }
    exec[custom] = promisified(exec);
    execFile[custom] = promisified(execFile);
    return { ChildProcess, spawn: nodeSpawn, spawnSync: nodeSpawnSync, exec, execSync, execFile, execFileSync, fork };
  }

  return { spawn, spawnWorker, spawnSync, nodeChildProcess, which };
})
