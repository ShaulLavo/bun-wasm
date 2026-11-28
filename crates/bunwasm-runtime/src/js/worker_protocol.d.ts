declare namespace BunWasm {
  type WorkerRoute = number[];
  interface PortSnapshot {
    id: string;
    peer: string | null;
    version: number;
    sent: number;
    received: number;
    queue: unknown[];
    pending: [number, WorkerGraph][];
    closing: number | null;
    closed: boolean;
    lane?: PortLane | null;
    /** A shared-group engine's lane: the end this port owns, in flight at `epoch` while it moves. */
    groupLane?: GroupPortLane | null;
  }
  /** A channel's shared lane and which of its two rings this end reads. */
  interface LaneBacking { buffer: SharedArrayBuffer; poolIndex: number | null; }
  interface PortLane extends LaneBacking { side: 0 | 1; }
  interface SharedLane {
    reserve(text: string): { commit(): void; abort(): void } | null;
    drain(consume: (text: string) => void): number;
    watch(ready: () => void): () => void;
    close(): void;
    peerClosed(): boolean;
  }
  /** A group lane by its ledger slot and the generation of its current use. */
  interface GroupLaneRef { slot: number; generation: number; }
  interface GroupPortLane extends GroupLaneRef { side: 0 | 1; epoch: number; }
  /** Who holds a port end while it travels: the carrying lane's reading end, a worker's cell, or this thread. */
  type LaneCustody =
    | { kind: "lane"; lane: GroupLaneRef; side: 0 | 1 }
    | { kind: "cell"; cell: LaneCell }
    | { kind: "local" };
  type LaneCell = [index: number, generation: number];
  interface GroupLaneFrame { commit(): boolean; abort(): void; }
  interface GroupLaneDrain { frames: string[]; more: boolean; terminal: boolean; }
  /** One owned end of a group lane. `reserve`, `drain` and `transferEpoch` can throw, leaving nothing unsettled; the rest are word natives, which the native bridge cannot fail. */
  interface GroupSharedLane {
    readonly ref: GroupLaneRef;
    readonly side: 0 | 1;
    /** Throws DataCloneError when the frame cannot be stored whole. */
    reserve(text: string): GroupLaneFrame;
    drain(limit: number): GroupLaneDrain;
    closeRead(): void;
    /** True when the peer was armed and needs a wake hint. */
    closeEnd(): boolean;
    peerClosed(): boolean;
    transferEpoch(): number;
    transfer(custody: LaneCustody): void;
    /** Stages a frame under this end for the engine's transfer native to commit. Throws DataCloneError when it cannot be stored whole. */
    stage(text: string): void;
    /** Names an end the staged frame carries; the epoch it will travel at. Throws DataCloneError when it cannot move. */
    stageEnd(carried: GroupPortLane | (GroupLaneRef & { side: 0 | 1 })): number;
    /** Drops the staged frame and the ends it named. Nothing had moved. */
    abort(): void;
  }
  interface GroupLanes {
    ledger(): number;
    join(ledger: number, cell: LaneCell): boolean;
    /**
     * Makes a lane and writes its name into `ref`. The caller opens both ends over `ref` and
     * makes whatever will hold them first: after this returns it may only store them.
     */
    create(ref: GroupLaneRef): void;
    /** An end of the lane `ref` names, or will name once `create` has filled it in. Changes nothing in the ledger. */
    open(ref: GroupLaneRef, side: 0 | 1): GroupSharedLane;
    /** Takes a carried end for this thread: true when it was still in flight at that epoch. The caller opens the end first. */
    adopt(lane: GroupPortLane, version: number): boolean;
    /**
     * Closes the end of one flight that will never be delivered: still in flight, or taken by
     * this thread for a port it never finished. True when the end is closed afterward, false
     * when it is open or in flight again for a later transfer, which is left alone. Repeating
     * it changes nothing.
     */
    discard(lane: GroupPortLane, version: number): boolean;
    cell(): LaneCell;
    exited(cell: LaneCell): void;
    sweep(full: boolean): void;
    end(ref: GroupLaneRef, side: 0 | 1): [state: number, version: number];
    sever(ref: GroupLaneRef, side: 0 | 1): void;
    /** The sum of every end's epoch, which rises with each closure; the root rescans its records on a change. */
    epochs(): number;
    /** Ledger counts for tests (`internal/bunwasm/group-lanes`); null before this member has a ledger. */
    census(): GroupLaneCensus | null;
    /** This thread's last staged commit: its nonce (0 before any) and whether its reader was due a wake. */
    committed(): [nonce: number, wake: boolean];
  }
  interface GroupLaneCensus {
    liveLanes: number; openEnds: number; inFlight: number; deadEnds: number; linkedSegments: number;
    cells: number; busy: number; pooled: number; pooledBytes: number; pins: number; awaiting: number;
  }
  type WorkerNode =
    | ["undefined"] | ["null"] | ["string", string] | ["number", string] | ["boolean", boolean] | ["bigint", string]
    | ["object", [string, number][]] | ["array", number, [string, number][]]
    | ["map", [number, number][]] | ["set", number[]] | ["date", string] | ["regexp", string, string]
    | ["blob", string, string] | ["crypto-key", string] | ["buffer", string, number] | ["view", string, number, number, number]
    | ["node-buffer", number, number, number] | ["shared", string, number]
    | ["wasm-module", string] | ["wasm-memory", string, number]
    | ["error", string, string, string | null, number] | ["boxed", number]
    | ["port", Omit<PortSnapshot, "queue" | "lane" | "groupLane"> & { side?: never; poolIndex?: never; lane?: never }, number]
    | ["port", Omit<PortSnapshot, "queue" | "lane" | "groupLane"> & { side: 0 | 1; poolIndex: number | null; lane?: never }, number, number]
    | ["port", Omit<PortSnapshot, "queue" | "lane" | "groupLane"> & { side?: never; poolIndex?: never; lane: [slot: number, generation: number, side: 0 | 1, epoch: number] }, number];
  interface WorkerGraph { root: number; nodes: WorkerNode[]; }
  interface PortTransfer {
    snapshot: PortSnapshot;
    validate(): void;
    /** `toward`: the port this transfer travels to over its channel lane, which holds it until restored. */
    publish?(toward?: string): void;
    beforeCommit?(): void;
    commit(custody: LaneCustody): void;
    /**
     * A post that commits in the engine's transfer native. `detach` takes the port's local state
     * off its object before that call, `restore` puts it back when the call refuses, and `moved`
     * tells the broker once the call has returned. `restore` and `moved` do nothing harmful when
     * repeated, and `restore` is safe after a `detach` that did not finish or never ran.
     */
    stage?(): StagedPort;
  }
  interface StagedPort { detach(): void; restore(): void; moved(): void; }
  /** What a caller that commits a prepared send itself needs: the buffers to detach and the ports it carries. */
  interface StagedSend { buffers: ArrayBuffer[]; ports: PortTransfer[]; }
  interface WorkerCodecHooks {
    sharedObjects?: SharedObjects;
    groupLanes?: GroupLanes;
    buffer?: { isBuffer(value: unknown): boolean; from(buffer: ArrayBuffer, offset: number, length: number): Uint8Array };
    isPort(value: unknown): boolean;
    prepare(value: unknown): PortTransfer;
    restore(snapshot: PortSnapshot): unknown;
    activate(value: unknown): void;
  }
  interface SharedReference { readonly id: string; readonly byteLength: number; }
  interface SharedPublication {
    reference(buffer: SharedArrayBuffer): SharedReference;
    referenceWasm?(value: WebAssembly.Module | WebAssembly.Memory): SharedReference;
    publish(): void;
    commit(): void;
    abort(): void;
  }
  interface SharedObjects {
    readonly mailbox?: { drain(consume: (bytes: Uint8Array) => void | boolean): number; close(): void };
    readonly lanes?: { create(): LaneBacking; open(backing: LaneBacking, side: 0 | 1): SharedLane };
    /** Shared-group engines: lanes in group memory driven by the runtime core. */
    readonly groupLanes?: GroupLanes;
    readonly routes?: {
      readonly owner: string;
      readonly enabled: boolean;
      send(command: unknown): boolean;
      retired(id: string): boolean;
      transaction(deliver: () => void, commit: () => void): void;
      tryTransaction(deliver: () => void, commit: () => void): boolean;
      onCredit(ready: () => void): void;
      credit(): void;
    };
    begin(): SharedPublication;
    /** Shared-group engines: finishes publication settlements an interruption left unfinished. */
    settle?(): void;
    read(reference: SharedReference): SharedArrayBuffer;
    readWasm?(reference: SharedReference): WebAssembly.Module | WebAssembly.Memory;
    wait(references: readonly SharedReference[], ready: () => void): (() => void) | null;
  }
  interface PreparedSend {
    graph: WorkerGraph;
    commit(deliver?: () => void, toward?: string, reserved?: boolean): void;
    abort(): void;
    /** Every check `commit` makes, with nothing moved, for a caller that commits the send itself. */
    stage(): StagedSend;
    /** After `stage`: the caller's commit happened, or did not. Safe to repeat. */
    settle(committed: boolean): void;
  }
  interface WorkerCodec {
    /** `custody`: where transferred ports wait while the message travels. `reserved`: `deliver` only
     * stages a frame that is published after the commit, so publications stay revocable until then. */
    prepare(value: unknown, transfer?: unknown, forbidden?: readonly string[], custody?: LaneCustody): PreparedSend;
    encode(value: unknown, transfer?: unknown, forbidden?: readonly string[]): WorkerGraph;
    decode(value: unknown): unknown;
    wait(value: unknown, ready: () => void): (() => void) | null;
  }
  interface WorkerErrorData { graph: WorkerGraph; code: unknown; }
  interface WorkerLimits {
    maxOldGenerationSizeMb?: number;
    maxYoungGenerationSizeMb?: number;
    codeRangeSizeMb?: number;
    stackSizeMb?: number;
  }
  interface GuestProcess {
    env: Record<string, string | undefined>;
    argv: string[];
    execArgv: string[];
    execPath: string;
    exitCode?: number;
    noDeprecation?: boolean;
    readonly pid: number;
    cwd(): string;
    exit(code?: number): never;
    kill(pid: number, signal?: string | number): boolean;
    on(event: string, callback: EventListener): unknown;
  }
  interface Native {
    processIdentity(): [pid: number, parentPid: number];
    sharedObjects?: SharedObjects;
    /** The heap size the collection measured, where the engine keeps one apart from memoryUsage. */
    gc(): number | undefined;
    hostCaps: Record<string, boolean>;
    hostRead(handle: number, capacity?: number): Uint8Array | number;
    hostWrite(handle: number, bytes: Uint8Array): number;
    hostClose(handle: number): number;
    hostLookupStart?(hostname: string, family: 0 | 4 | 6, hints: number): number;
    hostLookupHead?(handle: number): string | number;
    hostError(handle: number): string;
    cwd(): string;
    /** Node-style stat record; throws a system error (code ENOENT, ...). */
    stat(path: string, lstat: boolean): { mode: number };
    now(): number;
    /** runtime_proc process ABI. Results are >= 0 or a negative WASI errno (-6 EAGAIN). */
    /** Live executable-access query; the native bridge consumes/cancels its request. */
    procAccess(path: string, cwd: string): number;
    procSpawn(request: string): number;
    /** Copied diagnostic text (at most 4096 UTF-8 bytes), or a negative errno. */
    procSpawnError(pid: number): string | number;
    procJobOf(pid: number): number;
    procPipe(): [read: number, write: number] | number;
    /** WASI fd_close on a runtime descriptor. */
    procClose(fd: number): number;
    /** Bytes, 0 at end of file, or a negative errno. */
    procRead(fd: number, capacity?: number): Uint8Array | number;
    procWrite(fd: number, bytes: Uint8Array): number;
    /** As `procWrite`, with its result kept under this attempt (`fd` and `token`) for `procWriteResult`. `token` is never reused by this guest. */
    procWriteOnce(fd: number, bytes: Uint8Array, token: number): number;
    /** A word native: the result of that same attempt, its token as two 32-bit words, or -(2 ** 63) when it never ran. */
    procWriteResult(fd: number, tokenHigh: number, tokenLow: number): number;
    /** 0 entered, -6 pending, positive WASI startup errno, -11 canceled, -12 unknown/collected. Non-consuming. */
    procStartStatus(pid: number): number;
    /** [kind, value]: 0 exit, 1 signal, 2 positive WASI startup errno; or a negative errno. */
    procWait(pid: number): [kind: number, code: number] | number;
    /** kind 0: exit code; 1: signal; 2: positive WASI startup errno. Both waits consume. */
    procWaitJob(job: number, flags: number): [kind: number, value: number] | number;
    procKill(pid: number, signal: number): number;
    procKillJob(job: number, signal: number): number;
    procProbeProcess(pid: number): number;
    /** 16-byte subscriptions in, 16-byte events out. */
    procPoll(subscriptions: Uint8Array, timeoutMs: number): Uint8Array | number;
    utf8Decode(bytes: Uint8Array): string;
    base64Encode(bytes: Uint8Array, url: boolean): string;
    base64Decode(value: string): Uint8Array<ArrayBuffer>;
    /**
     * Detaches `buffers`. With a sender end and a nonce it also commits the message staged
     * under that end, in the same call: it throws with nothing moved or returns with the whole
     * message published. `refuse` makes the error a refusal throws.
     */
    transferArrayBuffers(buffers: ArrayBuffer[], slot?: number, generation?: number, side?: number, nonceHigh?: number, nonceLow?: number, refuse?: (message: string) => unknown): void;
    /** Releases what the last `transferArrayBuffers` kept referenced across its return. */
    transferSettled?(): void;
    isWasmMemoryBuffer?(value: unknown): boolean;
    isWasmCapability?(value: unknown): boolean;
    hostPoll(timeout: number): number;
  }
  /** `subscriptions` lists what the idle event loop may sleep on (procPoll format); see net.js ioWait. */
  interface IoWaiter {
    ref: boolean;
    step(): boolean | "progress";
    fail(error: unknown): void;
    cancel?(): void;
    subscriptions?(): Uint8Array;
    /** A filesystem watch, stepped before the other waiters in each pump (see net.js pumpIo). */
    watch?: boolean;
    /** The loop keeps this waiter registered when its step throws; `fail` still gets the error. */
    permanent?: boolean;
  }
  /** The frame a resource's own callbacks run in, captured when it starts (resource_frame.ts). */
  interface ResourceFrame {
    /** Calls `callback` in the resource's frame; once released, calls nothing and returns undefined. */
    run<This, Args extends readonly unknown[], R>(callback: (this: This, ...args: Args) => R, receiver: This, args: Args): R | undefined;
    /** Runs the waiter's own step and fail in the frame, on the same waiter object. Once released,
     * step reports done without running, and fail runs only for a step that threw before then. */
    bind<W extends IoWaiter>(waiter: W): W;
    /** Drops the frame. Idempotent; a dispatch already running keeps its frame until it returns. */
    release(): void;
  }
  interface NetWaiterModule {
    addWaiter<W extends IoWaiter>(waiter: W): W;
    removeWaiter(waiter: IoWaiter): void;
    cancelIoWaiters(): void;
    hostError(handle: number, fallback: string): Error;
  }
  interface WorkerChannel {
    send(frame: unknown): void;
    drain(): void;
    /** What the idle loop sleeps on: the input, plus the output while frames are queued. */
    subscriptions(): Uint8Array;
    pump(receive: (frame: unknown) => void): boolean;
    close(): void;
    readonly pending: boolean;
    readonly ended: boolean;
  }
  interface Internal {
    require(name: "process"): GuestProcess;
    require(name: "worker_codec"): { create(hooks: WorkerCodecHooks): WorkerCodec };
    require(name: "worker_channel"): { open(input: number, output: number): WorkerChannel };
    require(name: "worker_lane"): GroupLanes;
    require(name: "worker_threads"): { isMainThread: boolean; initialize(): void; Worker: new(filename: unknown, options?: unknown) => ThreadWorker };
    require(name: "net"): NetWaiterModule;
    require(name: "io_pump"): (waiters: Set<IoWaiter>, watchWaiters?: Set<IoWaiter>) => boolean;
    markIoDirty?(): void;
    markWatchDirty?(): void;
    ioBeginPump?(force?: boolean): boolean;
    ioEndPump?(progressed: boolean): void;
    removeIoWaiter(waiter: IoWaiter): void;
    cancelIoWaiters(): void;
    require(name: "node_url"): { fileURLToPath(url: URL): string };
    addIoWaiter<W extends IoWaiter>(waiter: W): W;
    require(name: "resource_frame"): { capture(): ResourceFrame };
    workerPump?: () => boolean;
    workerError?: (error: unknown) => void;
    workerErrorData?: (error: unknown) => WorkerErrorData;
    workerExit?: (code: number) => void;
    workerEnvChange?: (key: string, value: unknown) => void;
    /** True while worker_threads applies another thread's write to a shared environment. */
    envFromPeer?: boolean;
    /** Bootstrap's Intl fallback follows process.env.TZ once the engine applied it. */
    setIntlTimeZone?: (zone: string | undefined) => void;
    /** QuickJS: the zone ID local time follows (time_zone.ts); undefined until TZ is set. */
    localTimeZone?: string;
    /** QuickJS: whether daylight time applies at a UTC instant in that zone, for its name. */
    localTimeZoneDaylight?: (ms: number) => boolean;
    /** Bootstrap's lazy Intl global reports the fallback it installed. */
    fallbackIntlLoaded?: (intl: unknown) => void;
    sharedObjects?: SharedObjects;
    workerStartup?: { readonly ready: Promise<void>; cancel(): void };
    /** True when this worker was spawned directly or transitively under `bun test`. */
    fromTestRunner?: boolean;
    clonePorts?: (value: unknown, options: unknown) => unknown;
    isMessagePort?: (value: unknown) => boolean;
    isProxy?: (value: unknown) => boolean;
    isWasmMemoryBuffer?: (value: unknown) => boolean;
    isWasmCapability?: (value: unknown) => boolean;
  }
}
interface ArrayBuffer {
  transfer(length?: number): ArrayBuffer;
  readonly resizable: boolean;
  readonly maxByteLength: number;
}
interface ArrayBufferConstructor {
  new(length: number, options?: { maxByteLength?: number }): ArrayBuffer;
}
declare namespace BunWasm {
  interface WorkerChild {
    pid: number;
    readonly signalCode: string | number | null;
    stdin: { write(chunk: unknown): unknown; end(): void } | null;
    stdout: ReadableStream<Uint8Array>;
    stderr: ReadableStream<Uint8Array>;
    exited: Promise<number>;
    kill(signal: number): boolean;
    ref(): unknown;
    unref(): unknown;
    _finishWorker(): void;
    _abortWorker(): void;
    /** Parent descriptors: `input` is read for frames from the worker, `output` is written to it. */
    _workerChannel: { input: number; output: number };
  }
  interface Internal {
    builtin(name: "node:module"): { createRequire(path: string): (specifier: string) => unknown };
    require(name: "spawn"): {
      spawn(argv: string[], options: Record<string, unknown>): WorkerChild;
      spawnWorker(argv: string[], options: Record<string, unknown>, worker: object): WorkerChild;
      which(command: string, options?: { PATH?: string; cwd?: string }): string | null;
    };
    require(name: "worker_stdio"): {
      readable(source: ReadableStream<Uint8Array>): { stream: WorkerReadable; drained: Promise<void> };
      writable(sink: { write(chunk: unknown): unknown; end(): void }): WorkerWritable;
    };
  }
  interface GuestProcess {
    stdout: { write(chunk: unknown): unknown };
    stderr: { write(chunk: unknown): unknown };
  }
}

declare namespace BunWasm {
  interface WebWorkerOptions { name: string; preload: string[]; }
  type WebParentForwarder = (type: "message" | "messageerror", listener: EventListener) => void;
  interface WebParentPort extends NodeEmitter, EventTarget {
    start(): void;
    postMessage(value: unknown, transfer?: unknown): void;
  }
  interface ThreadWorker extends NodeEmitter {
    readonly threadId: number;
    postMessage(value: unknown, transfer?: unknown): void;
    ref(): unknown;
    unref(): unknown;
    terminate(): Promise<number | undefined>;
  }
  interface Native {
    resolve(specifier: string, from: string, require: boolean): string;
    workerSource(source: string, path: string): string;
  }
  interface Internal {
    require(name: "web_worker"): { initialize(port: WebParentPort, options: WebWorkerOptions, webMessageEvent: (event: MessageEvent) => MessageEvent, forward: WebParentForwarder): void };
    randomUUID(): string;
    initImportMeta(meta: object, path: string, main: boolean): void;
    runMain(path: string): unknown;
    importModule(path: string): unknown;
  }
  interface GuestProcess { emit(event: string, value: unknown): boolean; removeListener(event: string, listener: EventListener): unknown; }
}
interface Blob { _bytes(): Uint8Array; _isLazy(): boolean; }
