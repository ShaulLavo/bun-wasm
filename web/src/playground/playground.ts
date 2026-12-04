import { TypedEventTarget } from "@remix-run/component";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { Errno, createRuntime, type FilesystemWatchBatch, type FilesystemWatchHandle, type Runtime } from "waffle";
import { FilesystemError } from "waffle/adapter/host";
import { memoryGroupPolicy } from "../host-memory-policy";
import { playgroundProfile, registerPlaygroundBun, templateProfile, type PlaygroundProfile } from "./program-profile";
import { ENGINE_BIN } from "../../../src/executable-paths";
import { BrowserPrograms, ProvisionAbortedError, trackProvision, type UncommittedProvision } from "../browser-programs";
import { ENGINES, type Engine, WasmMissing, createPmLoader, createToolsLoader, engineBuildHint, engineUnavailable, isEngine, loadEngineProgram, loadWasm, mb, registerModuleScope } from "../engine-loader";
import { installCompileObserver, measurementEnvironment } from "../compile-observer";
import { HOME, examples } from "../examples";
import { PAGE_INSTALL_ENV } from "../install-cache";
import { clearEarlyStaging } from "../install-staging";
import { normalize } from "../fs";
import { HostedPreviews } from "../hosted-previews";
import type { BunNetworkOptions, BunProcessStart, RuntimeNetworkHelper } from "../net/helper";
import { Previews } from "../preview";
import { previewHostEnv, resolvePreviewOriginConfig, type PreviewOriginConfig } from "../preview-origin/protocol";
import { RootPreviews, type FrameWatch } from "../preview-origin/root-previews";
import { installRuntimeSharedObjects } from "../shared-objects/runtime";
import { OWNERSHIP_LOST_MESSAGE, RELOAD_GRACE_MS, WORKSPACE_BUSY_MESSAGE, pageMode, pageStorage, workspaceBusy } from "../page-mode";
import { trackUnsettledPromise, withDeadline } from "../settle";
import type { BrowserSession, SessionState } from "bash-web/session";
import { removalSettledText, startFresh, unreadableWorkspace } from "../start-fresh";
import { browserCatalog, catalogWorkspace, hasErrno } from "../workspace-catalog";
import { errorText } from "../startup";
import { commandChunks } from "../startup-cache";
import { entryAssetUrl } from "../entry-assets";
import { openTerminal } from "../terminal-mount";
import { installPreviewLinks } from "./preview-links";
import { Editor } from "./editor";
import { projectTemplate, type ProjectTemplate } from "./project-templates";
import { demo as findDemo, type Demo } from "./demos";
import { copy } from "./showcase-copy";

type Filesystem = Runtime["filesystem"];
export type Status = { text: string; kind: "" | "ok" | "error" };
/**
 * A command the playground started: Run's file or a demo's. `id` travels with its processes in
 * BUNWASM_LAUNCH_ID; `jobs` are the jobs those processes run in, for a forced Stop. `argument` is
 * what the echoed command names (a demo runs from ~ by file name, Run by absolute path).
 */
export type Launch = {
  readonly id: string;
  readonly path: string;
  readonly argument: string;
  readonly demo?: Demo;
  readonly jobs: Set<number>;
  /** Its command line has been submitted; Stop no longer just drops it. */
  sent: boolean;
  /** Stop already sent Ctrl-C once; the next Stop kills. */
  interrupted: boolean;
};
type Phase =
  | { readonly kind: "idle" }
  | { readonly kind: "preparing"; readonly cancel: AbortController }
  | { readonly kind: "launched"; readonly launch: Launch };

/** The environment variable that carries a launch's id into its processes. */
const LAUNCH_ENV = "BUNWASM_LAUNCH_ID";
const SIGKILL = 9;

function newLaunch(path: string, demo?: Demo): Launch {
  const id = crypto.randomUUID().slice(0, 8);
  return { id, path, argument: demo ? path.slice(HOME.length + 1) : path, demo, jobs: new Set(), sent: false, interrupted: false };
}

function launchSubcommand(path: string): string {
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(path) ? "test" : "run";
}

const CHECK_DEMO_DIR = `${HOME}/check-demo`;
const CHECK_DEMO_PATHS = new Set((findDemo("check")?.files ?? []).map(file => `${HOME}/${file}`));

/** Builds the shell command for a playground Run or demo launch. */
export function launchCommand(launch: Pick<Launch, "path" | "argument" | "demo">, examplesWorkspace = true): string {
  if (launch.demo?.command) return launch.demo.command;
  if (examplesWorkspace && CHECK_DEMO_PATHS.has(launch.path)) return `bun check --cwd ${shellWord(CHECK_DEMO_DIR)}`;
  return `bun ${launchSubcommand(launch.path)} ${shellWord(launch.argument)}`;
}

/** Quotes for the shell only when needed, so ordinary file names echo as typed. */
function shellWord(word: string): string {
  return /^[\w./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}
export type Pane = "code" | "preview" | "terminal";
const encoder = new TextEncoder();
/** WASI EEXIST, as the page filesystem reports an exclusive create of an existing path. */
const ERRNO_EXIST = 20;

function isExistsError(error: unknown): boolean {
  return error instanceof FilesystemError && error.errno === ERRNO_EXIST;
}
/** Why Run became Reload. Startup and ownership failures also lock the workspace controls. */
export type Failure = "startup" | "ownership" | "shell";

const DEFAULT_ENGINE: Engine = "browser";
const HOST_VERSIONS = {};
const STOP_WAIT_MS = 30_000;
/** A demo click stops the running command first; a second interrupt after this long sends SIGKILL. */
const DEMO_INTERRUPT_MS = 3_000;
const DEMO_IDLE_MS = 15_000;
/** The welcome banner wraps at words, at most this wide (narrower on phones). */
const BANNER_COLUMNS = 60;

/** The playground page: one Waffle runtime, the ~ workspace, bun.wasm, and an interactive bash-web shell. */
export class Playground extends TypedEventTarget<{ change: Event }> {
  readonly tabId = crypto.randomUUID();
  private previewOrigins: PreviewOriginConfig | null = null;
  readonly engine: Engine;
  readonly profile: PlaygroundProfile;
  private readonly requestedProfile: PlaygroundProfile | undefined;
  readonly template: ProjectTemplate | undefined;
  /** The demo the visitor last started; `?demo=<id>` starts one when the page is ready. */
  activeDemo: Demo | undefined;
  /** A server started in the examples workspace, shown docked next to the terminal. */
  /** `link` opens the preview in a new tab: the URL itself, or the IDE-origin wrapper page of a preview origin. */
  dockedPreview: { url: string; link: string; port: number; key: number; launch: Launch | undefined } | undefined;
  /** The pane a phone shows in the examples workspace. */
  pane: Pane = "code";
  /** Who owns the foreground: nothing, a demo or Restart preparing, or a launch the playground submitted. */
  private phase: Phase = { kind: "idle" };
  /** Launch submissions still in flight (including a stopped one that has not reached its prompt). */
  private submitting = 0;
  /** The playground launch each Bun process's network helper belongs to, recorded at process start. */
  private readonly helperLaunches = new WeakMap<RuntimeNetworkHelper, Launch>();
  /** Launches that own the foreground now, by id, for attribute(). */
  private readonly liveLaunches = new Map<string, Launch>();
  /** The launch whose submission is still in flight, even after a demo took the phase. */
  private lastLaunch: Launch | undefined;
  /** The `?demo=` request, read once at construction; startup runs it unless the visitor acted first. */
  private readonly startupDemo: Demo | undefined;
  /** Counts the visitor's own Run, Stop, demo and Restart presses. */
  private userActions = 0;
  term?: Terminal;
  editor?: Editor;
  failure?: Failure;
  /** Startup could not open the stored workspace, so Start fresh is offered. */
  unreadable = false;
  /** Start fresh removed the workspace, and the browser has not finished deleting its storage. */
  removalPending = false;
  startingFresh = false;
  /** A stored workspace's catalog id, resolved before the runtime opens it. */
  private workspaceId?: string;
  /** Startup finished with the workspace still owned by this tab. */
  ready = false;
  private readonly params: URLSearchParams;
  private readonly fit = new FitAddon();
  private terminalOpened!: () => void;
  private readonly terminalOpen = new Promise<void>((resolve) => { this.terminalOpened = resolve; });
  private runtime?: Runtime;
  private fs?: Filesystem;
  private sharedObjects?: ReturnType<typeof installRuntimeSharedObjects>;
  private browserPrograms?: BrowserPrograms;
  private previews?: Previews;
  private bunRegistration?: { dispose(): void };
  private watch?: FilesystemWatchHandle;
  private watchController?: AbortController;
  private readonly watchCallbacks = new Set<Promise<void>>();
  private workspaceEpoch = 0;
  private shell?: BrowserSession;
  private shellState: SessionState = "starting";
  private previewKey = 0;
  private message: Status = { text: "", kind: "" };
  private disposePreviewLinks?: () => void;
  private disposePreviewRecovery?: () => void;
  private startupFailed = false;
  private disposed = false;
  private teardownRequested = false;
  private readonly admittedPageWrites = new Set<Promise<void>>();
  private readonly uncommittedProvisions = new Set<UncommittedProvision>();
  private readonly unsettledDisposals = new Set<Promise<void>>();
  private readonly terminalDisposalFailures: unknown[] = [];
  private readonly intentionallyDisposedRuntimes = new WeakSet<Runtime>();
  private teardownPromise: Promise<void> | null = null;
  private teardownContinuation: Promise<void> | null = null;
  private bootAbortController: AbortController | null = null;
  private readonly pagehideHandler = (event: PageTransitionEvent) => {
    if (event.persisted) return;
    void this.teardown();
  };
  /** Cleanups for work startup has done so far; they run the moment startup is abandoned. */
  private readonly abandonHooks = new Set<() => void>();

  /** Startup failed or another tab took the workspace: no late branch may publish or register. */
  private get abandoned(): boolean {
    return this.startupFailed || this.disposed || this.teardownRequested || this.fs?.ownershipLost === true;
  }

  private onAbandon(cleanup: () => void): void {
    if (this.abandoned) cleanup();
    else this.abandonHooks.add(cleanup);
  }

  private runAbandonHooks(): void {
    for (const cleanup of Array.from(this.abandonHooks)) cleanup();
    this.abandonHooks.clear();
  }

  private abandonStartup(): void {
    this.startupFailed = true;
    this.runAbandonHooks();
  }

  constructor(search: string) {
    super();
    this.params = new URLSearchParams(search);
    this.template = projectTemplate(this.params.get("template"));
    this.startupDemo = this.template ? undefined : findDemo(this.params.get("demo"));
    this.activeDemo = this.startupDemo;
    const requested = this.params.get("engine");
    if (requested !== null && !isEngine(requested)) throw new TypeError(`Unknown Bun engine: ${requested}`);
    this.engine = requested ?? DEFAULT_ENGINE;
    const profile = this.params.get("profile");
    this.requestedProfile = profile === null ? undefined : playgroundProfile(profile);
    this.profile = this.profileForEngine(this.engine);
  }

  profileForEngine(engine: Engine): PlaygroundProfile {
    return templateProfile(engine, this.template?.id, this.requestedProfile);
  }

  get status(): Status {
    if (this.fs?.ownershipLost) return { text: OWNERSHIP_LOST_MESSAGE, kind: "error" };
    return this.message;
  }

  /** New file, engine and file choices need a started workspace this tab still owns. */
  get locked(): boolean {
    return !this.ready || (this.failure !== undefined && this.failure !== "shell");
  }

  get canRun(): boolean {
    return this.ready && this.shellState === "ready" && this.phase.kind === "idle" && this.submitting === 0 && !this.shell?.running;
  }

  async start(): Promise<void> {
    try {
      await this.boot();
    } catch (error) {
      this.abandonStartup();
      console.error(error);
      this.unreadable = this.fast && !this.fs?.ownershipLost && unreadableWorkspace(error, this.fs?.state);
      this.message = { text: this.startupFailureText(error), kind: "error" };
      this.failure = "startup";
      if (!this.unreadable) {
        void this.teardown();
      }
      this.changed();
    }
  }

  private startupFailureText(error: unknown): string {
    if (this.unreadable) return `This browser's saved copy of the workspace cannot be opened. Start fresh deletes it and opens a new one. ${errorText(error)}`;
    if (workspaceBusy(error) || workspaceBusy(this.fs?.state.error)) return WORKSPACE_BUSY_MESSAGE;
    return errorText(error);
  }

  /** Deletes a workspace that cannot be opened, then reloads into a fresh one. */
  async startFresh(): Promise<void> {
    if (!this.unreadable || this.startingFresh) return;
    this.startingFresh = true;
    this.changed();
    const problem = await startFresh(() => this.teardown(), this.workspaceId);
    if (problem === undefined) return;
    if (problem.removal) this.awaitRemoval(problem.removal);
    this.setStatus(problem.message, "error");
    this.startingFresh = false;
    this.changed();
  }

  /**
   * The removal finishes once other tabs let go. Reload stays unavailable until then: a page that
   * opened a fresh workspace first would leave the old storage behind in WebKit.
   */
  private awaitRemoval(removal: Promise<void>): void {
    this.unreadable = false;
    this.removalPending = true;
    const settle = (error?: unknown) => {
      this.removalPending = false;
      this.setStatus(removalSettledText(error, "Reload"), "error");
      this.changed();
    };
    removal.then(() => settle(), settle);
  }

  private get fast(): boolean {
    try { return pageMode(this.params) === "fast"; } catch { return false; }
  }

  /**
   * The name the runtime opens. A stored workspace lives in Waffle's catalog under its id, so Start
   * fresh can remove it there. Only this path loads the catalog; a memory-mode page never does.
   */
  private async filesystemName(storage: ReturnType<typeof pageStorage>): Promise<string> {
    if (storage === "memory") return this.workspaceName;
    return this.workspaceId ??= await catalogWorkspace(this.workspaceName);
  }

  private get workspaceName(): string {
    return this.template ? `bun-wasm-workspace-${this.template.id}` : "bun-wasm-workspace";
  }

  private trackUnsettled(promise: Promise<void>): Promise<void> {
    return trackUnsettledPromise(promise, this.unsettledDisposals, this.terminalDisposalFailures);
  }

  /** Preview origins when configured, else previews mounted under this page's `/__preview/`. */
  private createPreviews(route: string, runtime: () => Runtime): Previews {
    if (this.params.has("root-previews")) return new HostedPreviews(runtime, location.href, { managePageHide: false });
    this.previewOrigins = resolvePreviewOriginConfig(location, Reflect.get(globalThis, "__bunwasmPreviewOrigin"));
    if (!this.previewOrigins) return new Previews({ baseURL: location.href, prefix: "__preview", route });
    // Servers belong to this tab, so their origins do too.
    return new RootPreviews({ config: this.previewOrigins, identity: route });
  }

  private admitProvision<T>(runtime: Runtime, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.runtime !== runtime || runtime.disposed || this.disposed || this.teardownRequested) {
      return Promise.reject(new ProvisionAbortedError());
    }
    return trackProvision(this.uncommittedProvisions, fn);
  }

  private withPlaygroundPageWrite<T>(fn: (fs: Filesystem) => Promise<T>): Promise<T> {
    const fs = this.fs;
    if (!fs || this.disposed || this.teardownRequested || this.runtime?.disposed) {
      return Promise.reject(new Error("Playground workspace is unavailable"));
    }
    let resolveTrack!: () => void;
    const tracked = new Promise<void>((res) => { resolveTrack = res; });
    this.admittedPageWrites.add(tracked);
    return (async () => {
      try {
        return await fn(fs);
      } finally {
        this.admittedPageWrites.delete(tracked);
        resolveTrack();
      }
    })();
  }

  openTerminal(term: Terminal, node: HTMLElement, signal: AbortSignal): void {
    openTerminal(term, this.fit, node, signal);
    signal.addEventListener("abort", () => this.disposePreviewLinks?.(), { once: true });
    this.terminalOpened();
  }

  chooseEngine(engine: string): void {
    const next = new URL(location.href);
    if (engine === DEFAULT_ENGINE) next.searchParams.delete("engine");
    else next.searchParams.set("engine", engine);
    next.searchParams.delete("wasm");
    location.assign(next);
  }

  /** A foreground command is running or about to: the Run button offers Stop. */
  get busy(): boolean {
    return this.ready && (this.phase.kind !== "idle" || this.shell?.running === true);
  }

  /** Saves the open file and runs it by absolute path. Resolves when the command ends. */
  async run(): Promise<void> {
    const { editor, shell } = this;
    if (!this.ready || !editor || !shell || shell.running || this.phase.kind !== "idle" || this.submitting > 0) return;
    this.userActions++;
    const launch = newLaunch(editor.path);
    this.setPhase({ kind: "launched", launch });
    try {
      await editor.save();
    } catch (error) {
      this.settle(launch);
      throw error;
    }
    await this.submitLaunch(launch);
  }

  /**
   * Stop: while a demo or Restart is still preparing (or a demo is still in its `cd ~`), cancel
   * it; otherwise Ctrl-C for the foreground command. A second Stop on a playground launch
   * kills its jobs with SIGKILL, so a program that handles SIGINT still stops.
   */
  stop(): void {
    this.userActions++;
    const { phase } = this;
    if (phase.kind === "preparing") phase.cancel.abort();
    if (phase.kind === "preparing" || (phase.kind === "launched" && !phase.launch.sent)) {
      this.setPhase({ kind: "idle" });
      this.shell?.interrupt();
      return;
    }
    // The foreground launch, or one still running after a cancelled demo switch left the phase idle.
    const launch = phase.kind === "launched" ? phase.launch : this.lastLaunch;
    if (launch?.interrupted) {
      void this.forceStop(launch).catch(this.report);
      return;
    }
    if (launch) launch.interrupted = true;
    this.shell?.interrupt();
  }

  /** SIGKILL for every job the launch's processes run in; Waffle records 137 for each. */
  private async forceStop(launch: Launch): Promise<void> {
    const { runtime } = this;
    if (!runtime || launch.jobs.size === 0) {
      this.shell?.interrupt();
      return;
    }
    const processes = await runtime.processes();
    await Promise.all(Array.from(launch.jobs, job => processes.killJob(job, SIGKILL)));
  }

  /** Every phase change re-renders, since Run, Stop and the demo buttons all read it. */
  private setPhase(phase: Phase): void {
    if (this.phase.kind === "launched" && phase !== this.phase) this.liveLaunches.delete(this.phase.launch.id);
    if (phase.kind === "launched") {
      this.liveLaunches.set(phase.launch.id, phase.launch);
      this.lastLaunch = phase.launch;
    }
    this.phase = phase;
    this.changed();
  }

  /** Returns to idle if `launch` still owns the foreground. */
  private settle(launch: Launch): void {
    if (this.phase.kind !== "launched" || this.phase.launch !== launch) return;
    this.setPhase({ kind: "idle" });
  }

  /**
   * Submits `launch` tagged with its id in BUNWASM_LAUNCH_ID, which its processes inherit (see
   * attribute()). A demo first runs `cd ~` and exports the id, then clears the screen, so it
   * echoes a short `bun run serve.ts` and its prompt starts from a zero exit status. Run puts
   * the id on its own command line.
   */
  private async submitLaunch(launch: Launch): Promise<void> {
    const { shell } = this;
    this.submitting++;
    try {
      if (!shell) return;
      const command = launchCommand(launch, !this.template);
      if (launch.demo) {
        await shell.submit(`cd ~ && export ${LAUNCH_ENV}=${launch.id}`);
        await this.clearTerminal();
      }
      if (this.phase.kind !== "launched" || this.phase.launch !== launch) return;
      launch.sent = true;
      await shell.submit(launch.demo ? command : `${LAUNCH_ENV}=${launch.id} ${command}`);
    } finally {
      this.submitting--;
      if (this.lastLaunch === launch) this.lastLaunch = undefined;
      this.settle(launch);
      // canRun also depends on `submitting`, which settle() does not cover when Stop already
      // returned the phase to idle.
      this.changed();
    }
  }

  private clearTerminal(): Promise<void> {
    const { term } = this;
    if (!term) return Promise.resolve();
    return new Promise(resolve => term.write("", () => { term.clear(); resolve(); }));
  }

  /** Demos can start while a command runs: the running command (often a server) is stopped first. */
  get canStartDemo(): boolean {
    const shellUp = this.shellState === "ready" || this.shellState === "running";
    return this.ready && shellUp && this.phase.kind !== "preparing" && this.failure === undefined;
  }

  /**
   * Stops the foreground command, creates the demo's missing files (an existing file is the
   * visitor's and is never rewritten), opens its file and runs it from ~.
   */
  async runDemo(demo: Demo): Promise<void> {
    this.userActions++;
    await this.startDemo(demo);
  }

  private async startDemo(demo: Demo): Promise<void> {
    const { editor } = this;
    if (!this.canStartDemo || !editor) return;
    this.activeDemo = demo;
    this.syncDemoParam(demo);
    const path = `${HOME}/${demo.file}`;
    await this.prepareLaunch(newLaunch(path, demo), async (signal) => {
      for (const name of demo.files) {
        if (signal.aborted) return;
        await this.createIfMissing(`${HOME}/${name}`, encoder.encode(examples[name]!));
      }
      if (signal.aborted) return;
      await editor.open(path);
      if (signal.aborted) return;
      if (editor.path === path && editor.dirty(path)) await editor.save();
      this.pane = "terminal";
    });
  }

  /** Restart in the preview bar: reruns the launch that started the previewed server. */
  async restartPreview(): Promise<void> {
    const launch = this.dockedPreview?.launch;
    const { editor } = this;
    if (!launch || !editor || !this.canStartDemo) return;
    this.userActions++;
    if (launch.demo) return this.startDemo(launch.demo);
    await this.prepareLaunch(newLaunch(launch.path), async () => {
      if (editor.path === launch.path && editor.dirty(launch.path)) await editor.save();
    });
  }

  /**
   * The one way a demo or Restart takes the foreground: it stops what runs, prepares while Run
   * and other demos stay out (Stop cancels it), then submits its own launch.
   */
  private async prepareLaunch(launch: Launch, prepare: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const { shell } = this;
    if (!shell || this.phase.kind === "preparing") return;
    const cancel = new AbortController();
    const phase: Phase = { kind: "preparing", cancel };
    this.setPhase(phase);
    try {
      await this.stopForeground(shell, cancel.signal);
      if (cancel.signal.aborted) return;
      await prepare(cancel.signal);
      if (cancel.signal.aborted || !this.owns(phase)) return;
      this.setPhase({ kind: "launched", launch });
      // The launch resolves when the command ends, which for a server is when it is stopped.
      void this.submitLaunch(launch).catch(this.report);
    } finally {
      if (this.owns(phase)) this.setPhase({ kind: "idle" });
    }
  }

  /** The phase may change while awaiting (Stop, another launch), so read it fresh. */
  private owns(phase: Phase): boolean {
    return this.phase === phase;
  }

  /**
   * Attributes a starting Bun process to the live playground launch whose id it inherited in
   * BUNWASM_LAUNCH_ID. Only the launch's own command carries its id, so a server started by any
   * other process, such as a background job typed in the terminal, gets no Restart.
   */
  private attribute(helper: RuntimeNetworkHelper, process: BunProcessStart): void {
    const id = process.env[LAUNCH_ENV];
    const launch = id === undefined ? undefined : this.liveLaunches.get(id);
    if (!launch) return;
    this.helperLaunches.set(helper, launch);
    launch.jobs.add(process.job);
  }

  /** Phones show one pane at a time in the examples workspace. */
  setPane(pane: Pane): void {
    this.pane = pane;
    this.changed();
  }

  /** Creates `path` holding `bytes` unless it already exists. The check and create are one filesystem call. */
  private async createIfMissing(path: string, bytes: Uint8Array): Promise<boolean> {
    return this.withPlaygroundPageWrite(async (fs) => {
      try {
        await fs.writeFile(path, bytes, "exclusive");
      } catch (error) {
        if (isExistsError(error)) return false;
        throw error;
      }
      await fs.flush(path);
      return true;
    });
  }

  /** Interrupts the foreground command, then kills it if it ignores the interrupt. Stop ends the wait. */
  private async stopForeground(shell: BrowserSession, signal: AbortSignal): Promise<void> {
    const idle = () => signal.aborted || (!shell.running && this.submitting === 0);
    if (idle()) return;
    shell.interrupt();
    // If this switch is cancelled, the next Stop on that launch kills it.
    if (this.lastLaunch) this.lastLaunch.interrupted = true;
    if (await waitUntil(idle, DEMO_INTERRUPT_MS)) return;
    const foreground = this.lastLaunch;
    if (foreground) await this.forceStop(foreground);
    else shell.interrupt();
    if (!await waitUntil(idle, DEMO_IDLE_MS)) throw new Error("The running command did not stop. Press Ctrl-C in the terminal, then try again.");
  }

  /** Keeps `?demo=` in the address so a copied link opens the same demo. */
  private syncDemoParam(demo: Demo): void {
    const next = new URL(location.href);
    next.searchParams.set("demo", demo.id);
    history.replaceState(history.state, "", next);
  }

  /**
   * Each announcement gets a fresh frame, so a restarted server is loaded again. `launch` is the
   * playground launch whose process opened the port (see attribute()); a server from any other
   * process has none, so its preview offers no Restart.
   */
  private dockPreview(url: string, port: number, launch: Launch | undefined): void {
    this.dockedPreview = { url, link: this.previews?.linkFor(url) ?? url, port, key: ++this.previewKey, launch };
    if (launch?.demo) this.pane = "preview";
    this.changed();
  }

  /**
   * A preview on its own origin says for itself when its frame loaded or failed. Mounted previews
   * return undefined: their frame is same-origin and the dock reads it.
   */
  watchPreviewFrame(frame: HTMLIFrameElement, watch: FrameWatch): (() => void) | undefined {
    return this.previews instanceof RootPreviews ? this.previews.watchFrame(frame, watch) : undefined;
  }

  closePreview(): void {
    this.dockedPreview = undefined;
    if (this.pane === "preview") this.pane = "terminal";
    this.changed();
  }

  async newFile(name: string): Promise<void> {
    const { editor } = this;
    if (!editor || !this.fs) return;
    const path = normalize(name, HOME);
    await this.createIfMissing(path, new Uint8Array());
    await editor.open(path);
    editor.focus();
  }

  readonly report = (error: unknown): void => {
    this.setStatus(String(error), "error");
    this.term?.write(`\x1b[31m${String(error)}\x1b[0m\r\n`);
  };

  private changed(): void {
    this.dispatchEvent(new Event("change"));
  }

  private setStatus(text: string, kind: Status["kind"] = ""): void {
    performance.mark("bunwasm:status", { detail: text });
    this.message = { text, kind };
    this.changed();
  }

  teardown(): Promise<void> {
    if (this.teardownPromise) return this.teardownPromise;
    this.teardownPromise = this.runTeardown();
    return this.teardownPromise;
  }

  private trackWatchCallback(work: Promise<void>): Promise<void> {
    this.watchCallbacks.add(work);
    const cleanup = () => {
      this.watchCallbacks.delete(work);
    };
    return work.finally(cleanup);
  }

  /** Keeps open editor buffers in step with writes guests make under ~. */
  private startWorkspaceWatch(fs: Filesystem, editor: Editor): FilesystemWatchHandle {
    const watchEpoch = ++this.workspaceEpoch;
    this.watchController?.abort();
    const watchController = new AbortController();
    this.watchController = watchController;
    const current = () => !this.disposed && this.watch === watch && watchEpoch === this.workspaceEpoch;
    const watch: FilesystemWatchHandle = fs.watch(HOME, {
      recursive: true,
      onBatch: (batch) => {
        if (!current() || batch.kind === "closed") return;
        void this.trackWatchCallback(this.syncWatchBatch(editor, batch, watchController.signal)).catch(this.report);
      },
      onError: (error) => {
        if (!this.disposed && !fs.ownershipLost) this.report(error);
      },
    });
    this.watch = watch;
    return watch;
  }

  /** A batch naming every changed path syncs those files; an overflow or an unnamed event rereads all. */
  private syncWatchBatch(editor: Editor, batch: FilesystemWatchBatch, signal: AbortSignal): Promise<void> {
    const names = batch.events.map((event) => event.name);
    if (batch.kind === "overflow" || names.includes(null)) return editor.syncFromFs(signal);
    const paths = Array.from(new Set(names.filter((name): name is string => name !== null)));
    return paths.length === 0 ? Promise.resolve() : editor.syncPaths(paths, signal);
  }

  private async runTeardown(): Promise<void> {
    const deadline = performance.now() + STOP_WAIT_MS;
    this.disposed = true;
    this.teardownRequested = true;
    this.disposePreviewRecovery?.();
    this.disposePreviewRecovery = undefined;
    this.bootAbortController?.abort();
    this.workspaceEpoch++;
    this.watchController?.abort();
    this.watchController = undefined;
    const watch = this.watch;
    this.watch = undefined;
    const pendingWatchWork: Promise<unknown>[] = Array.from(this.watchCallbacks);
    if (watch) {
      watch.close();
      pendingWatchWork.push(watch.closed);
    }
    const watchDisposal = pendingWatchWork.length > 0 ? Promise.allSettled(pendingWatchWork) : undefined;
    for (const prov of this.uncommittedProvisions) prov.controller.abort();

    if (this.previews instanceof HostedPreviews) {
      this.previews.revoke();
    } else {
      void this.previews?.dispose();
    }

    if (watchDisposal) await withDeadline(watchDisposal, deadline);
    const retired = await this.retireRuntimeForTeardown(deadline);
    if (!retired) this.continueTeardown();
  }

  /**
   * Closes the runtime once admitted page writes and provisioning settle. False means something
   * was still pending at the deadline; continueTeardown() finishes the job when it settles.
   */
  private async retireRuntimeForTeardown(deadline: number): Promise<boolean> {
    if (this.admittedPageWrites.size === 0 && this.uncommittedProvisions.size === 0 && this.sharedObjects) {
      const syncShared = this.sharedObjects;
      this.sharedObjects = undefined;
      try { syncShared.close(); } catch (err) { this.terminalDisposalFailures.push(err); }
    }
    const writesRes = await withDeadline(Promise.allSettled(Array.from(this.admittedPageWrites)), deadline);
    if (writesRes.timedOut) return false;
    const provsRes = await withDeadline(Promise.allSettled(Array.from(this.uncommittedProvisions, (p) => p.settled)), deadline);
    if (provsRes.timedOut) return false;

    const { runtime, sharedObjects, browserPrograms, shell, bunRegistration } = this;
    this.runtime = undefined;
    this.sharedObjects = undefined;
    this.browserPrograms = undefined;
    this.shell = undefined;
    this.bunRegistration = undefined;

    if (runtime) this.intentionallyDisposedRuntimes.add(runtime);
    const bundle = this.trackUnsettled(disposeAll([
      () => shell?.dispose(),
      () => bunRegistration?.dispose(),
      () => sharedObjects?.close(),
      () => runtime?.dispose(),
      () => browserPrograms?.dispose(),
    ], "Playground runtime disposal failed"));
    const dispRes = await withDeadline(bundle, deadline);
    if (dispRes.timedOut) return false;
    if (dispRes.rejected) return true;

    if (this.previews instanceof HostedPreviews && !this.previews.hasActiveConsumer() && this.unsettledDisposals.size === 0) {
      const prevRes = await withDeadline(this.trackUnsettled(this.previews.dispose()), deadline);
      if (prevRes.timedOut) return false;
    }
    if (this.unsettledDisposals.size === 0) return true;
    const remRes = await withDeadline(Promise.allSettled(Array.from(this.unsettledDisposals)), deadline);
    return !remRes.timedOut;
  }

  /** Retires the runtime again after the work that outlived the teardown deadline settles. */
  private continueTeardown(): void {
    const pending: Promise<unknown>[] = Array.from(this.admittedPageWrites).concat(
      Array.from(this.uncommittedProvisions, (p) => p.settled),
      Array.from(this.unsettledDisposals),
    );
    this.teardownContinuation ??= Promise.allSettled(pending).then(async () => {
      this.teardownContinuation = null;
      const retired = await this.retireRuntimeForTeardown(performance.now() + STOP_WAIT_MS);
      if (!retired) this.continueTeardown();
    });
  }

  /**
   * Opens the runtime over the page's workspace. Another tab can remove the workspace between this
   * tab's catalog lookup and its open; the open then fails ENOENT, and the lookup runs once more,
   * which creates a new workspace.
   */
  private async openWorkspaceRuntime(storage: ReturnType<typeof pageStorage>, bootSignal: AbortSignal): Promise<Runtime> {
    const runtime = this.createWorkspaceRuntime(storage, await this.filesystemName(storage), bootSignal);
    if (!await workspaceRemoved(runtime)) return runtime;
    this.workspaceId = undefined;
    await this.disposeRuntime(runtime);
    const next = this.createWorkspaceRuntime(storage, await this.filesystemName(storage), bootSignal);
    await next.filesystem.mkdirp("/tmp");
    return next;
  }

  /** Creates the runtime, its shared objects and programs, and publishes them on the page. */
  private createWorkspaceRuntime(storage: ReturnType<typeof pageStorage>, name: string, bootSignal: AbortSignal): Runtime {
    let runtime: Runtime | undefined;
    let sharedObjects: ReturnType<typeof installRuntimeSharedObjects> | undefined;
    let browserPrograms: BrowserPrograms | undefined;
    try {
      runtime = createRuntime({
        filesystem: {
          storage,
          name,
          onBusy: "error",
          workspaceOwnership: { reloadGraceMs: RELOAD_GRACE_MS, signal: bootSignal },
        },
        workers: { fs: entryAssetUrl("./fs-worker.js") },
        memoryGroups: memoryGroupPolicy(this.engine, navigator.userAgent),
      });
      sharedObjects = installRuntimeSharedObjects(runtime);
      const createdRuntime = runtime;
      browserPrograms = new BrowserPrograms(
        createdRuntime,
        {
          worker: entryAssetUrl("./preview1-worker.js"),
          shell: new URL("./programs/shell-engine.wasm", globalThis.location?.href ?? import.meta.url),
          shellWorker: entryAssetUrl("./shell-worker.js"),
        },
        { runTransaction: (fn) => this.admitProvision(createdRuntime, fn) },
      );
    } catch (error) {
      if (runtime) this.intentionallyDisposedRuntimes.add(runtime);
      const r = runtime;
      const s = sharedObjects;
      const b = browserPrograms;
      void this.trackUnsettled(disposeAll([
        () => s?.close(),
        () => r?.dispose(),
        () => b?.dispose(),
      ], "Partial playground runtime cleanup failed"));
      throw error;
    }

    this.runtime = runtime;
    this.sharedObjects = sharedObjects;
    this.browserPrograms = browserPrograms;
    return runtime;
  }

  /** Disposes a runtime this page created and no longer uses, without tearing the page down. */
  private async disposeRuntime(runtime: Runtime): Promise<void> {
    const { sharedObjects, browserPrograms } = this;
    this.runtime = undefined;
    this.sharedObjects = undefined;
    this.browserPrograms = undefined;
    this.intentionallyDisposedRuntimes.add(runtime);
    await this.trackUnsettled(disposeAll([
      () => sharedObjects?.close(),
      () => runtime.dispose(),
      () => browserPrograms?.dispose(),
    ], "Removed workspace runtime cleanup failed"));
  }

  private async boot(): Promise<void> {
    installCompileObserver();
    const engineEnv = {
      ...(this.engine === "spidermonkey" ? { BUN_WASM_SPIDERMONKEY_TIER: "interp" } : {}),
      ...measurementEnvironment(this.params),
    };
    const storage = pageStorage(pageMode(this.params));

    const bootController = new AbortController();
    this.bootAbortController = bootController;
    const bootSignal = bootController.signal;

    if (typeof addEventListener === "function") {
      addEventListener("pagehide", this.pagehideHandler);
    }

    // The engine and shell downloads start first, so they overlap the workspace lookup and open.
    const wasmReady = this.loadEngine().then(value => { stage("engine-ready"); return value; });
    const sessionModule = import("bash-web/session");
    const promptModule = this.params.get("prompt") === "off" ? Promise.resolve(undefined) : import("bash-web/prompt");
    for (const pending of [sessionModule, promptModule]) pending.catch(() => {});

    const runtime = await this.openWorkspaceRuntime(storage, bootSignal);
    const { browserPrograms, sharedObjects } = this;
    if (!browserPrograms) throw new Error("Playground runtime is unavailable");
    const fs = this.fs = runtime.filesystem;

    fs.onStateChange = (state) => {
      if (state.status === "disposed" && !this.intentionallyDisposedRuntimes.has(runtime)) {
        void this.teardown();
      }
    };

    const input = new InputGate();
    let startedShell: BrowserSession | undefined;
    let retiring: Promise<void> | undefined;
    const retireShell = () => {
      if (startedShell) {
        if (this.shell === startedShell) this.shell = undefined;
        retiring ??= startedShell.dispose().catch(() => {});
      }
      return retiring;
    };
    fs.onOwnershipLost = () => {
      this.failure = "ownership";
      input.close();
      if (!this.ready) {
        void retireShell();
        this.runAbandonHooks();
      }
      void this.teardown();
      this.changed();
    };

    await clearEarlyStaging(fs);
    stage("filesystem-open");
    if (this.template) {
      const { loadTemplate } = await import("../../../sandbox/src/template");
      await loadTemplate(fs, HOME, this.template.file, false, { signal: bootSignal });
    } else {
      await seedExamples(fs);
    }

    const moduleScope = registerModuleScope().then(value => { stage("module-scope-ready"); return value; });
    const programsReady = browserPrograms.ready().then(value => { stage("programs-ready"); return value; });
    programsReady.catch(() => {});
    stage("workspace-ready");

    const previews = this.previews = this.createPreviews(`pg-${this.tabId}`, () => runtime);

    const term = this.term = createTerminal();
    term.loadAddon(this.fit);
    const previewPorts = new Set<number>();
    const activePreviewTokens = new Map<number, { helper: RuntimeNetworkHelper; token: symbol; printed: boolean }>();
    const announcedPorts = new Set<number>();
    this.disposePreviewLinks = installPreviewLinks(term, previews, previewPorts, () => this.editor?.focus());

    const announcePort = async (port: number, token: symbol) => {
      while (true) {
        const state = await previews.waitUntilRegistered(port, token);
        if (this.disposed || !previews.hasListener(port, token)) return;
        const rec = activePreviewTokens.get(port);
        if (!rec || rec.token !== token) return;
        if (state === "ready" && !previews.isListenerReady(port, token)) continue;
        rec.printed = state === "ready";
        // One server can register its port more than once (one per listener); announce it once.
        if (state === "ready" && announcedPorts.has(port)) return;
        if (state === "ready") announcedPorts.add(port);
        term.write(previewLine(previews, port, state));
        // Only a server the playground started (Run or a demo) opens the docked preview: its frame
        // sends an HTTP request, which a server typed in the terminal may not expect (a raw TCP
        // test server, for one). Other servers keep the terminal link.
        const launch = this.helperLaunches.get(rec.helper);
        if (state === "ready" && !this.template && launch) this.dockPreview(previews.url(port), port, launch);
        return;
      }
    };

    this.disposePreviewRecovery = previews.onWorkerRecovered(() => {
      if (this.disposed) return;
      for (const [port, rec] of Array.from(activePreviewTokens)) {
        if (!rec.printed && previews.hasListener(port, rec.token)) {
          void announcePort(port, rec.token);
        }
      }
    });

    const network: BunNetworkOptions = {
      started: (helper, process) => this.attribute(helper, process),
      listening: (port, helper) => {
        const token = previews.registerListener(port, helper);
        previewPorts.add(port);
        activePreviewTokens.set(port, { helper, token, printed: false });
        void announcePort(port, token);
      },
      stopped: (port, helper) => {
        const rec = activePreviewTokens.get(port);
        if (rec?.helper === helper) {
          activePreviewTokens.delete(port);
          previews.unregisterListener(port, rec.token);
        } else {
          previews.unregister(port, helper);
        }
        if (previews.serves(port)) return;
        previewPorts.delete(port);
        announcedPorts.delete(port);
        if (this.dockedPreview?.port === port) this.closePreview();
      },
    };

    const editor = this.editor = new Editor(fs, {
      run: () => this.run(),
      report: this.report,
      changed: () => this.changed(),
      saveFile: (path, text) =>
        this.withPlaygroundPageWrite(async (liveFs) => {
          await liveFs.writeFile(path, text);
          await liveFs.flush(path);
        }),
    });
    this.changed();
    await this.terminalOpen;
    await editor.open(this.template ? `${HOME}/${this.template.editorFile}` : editor.path);

    this.startWorkspaceWatch(fs, editor);

    this.printWelcomeBanner(term, fs);

    term.onData(data => input.write(data));
    const shellEnded = Promise.withResolvers<never>();
    shellEnded.promise.catch(() => {});
    const shellState = (state: SessionState, detail?: string) => {
      this.shellChanged(state, detail);
      if (this.ready || (state !== "failed" && state !== "exited")) return;
      shellEnded.reject(new Error(detail ?? `The shell ${state} during startup. Reload to start another session.`));
    };
    const shellReady = this.startShellSession({
      runtime,
      term,
      programsReady,
      sessionModule,
      promptModule,
      engineEnv,
      shellState,
      onStarted: (shell) => {
        startedShell = shell;
        if (this.abandoned) void retireShell();
        else this.shell = shell;
      },
    });

    const engine = this.engine;
    const registering = this.registerBun(runtime, network, moduleScope, wasmReady);
    let shell: Awaited<typeof shellReady>;
    let registration: Awaited<ReturnType<typeof registerPlaygroundBun>>;
    let size: number;
    try {
      [shell, { registration, size }] = await Promise.race([Promise.all([shellReady, registering]), shellEnded.promise]);
    } catch (error) {
      this.abandonStartup();
      void retireShell();
      void registering.then(registered => registered.registration.dispose()).catch(() => {});
      if (fs.ownershipLost) return;
      throw error;
    }
    if (fs.ownershipLost || this.disposed) {
      this.shell = undefined;
      registration.dispose();
      await retireShell();
      return;
    }
    this.bunRegistration = registration;
    input.open(data => {
      try { shell.input(data); } catch (error) { this.report(error); }
    });

    // `workspaces` is Waffle's catalog, where tests find the workspace behind the page.
    Object.assign(globalThis, { playground: { runtime, fs, shell, term, editor, previews, sharedObjects, engine, profile: registration.profile, workspaces: browserCatalog, dispose: () => this.teardown() } });
    this.abandonHooks.clear();
    this.ready = !fs.ownershipLost && !this.disposed;
    const seconds = (performance.now() / 1000).toFixed(1);
    this.setStatus(`bun.wasm ready · ${ENGINES[engine].name} · ${mb(size)} · started in ${seconds} s`, "ok");
    if (this.ready) this.afterReady();
  }

  /**
   * A `?demo=` link starts the demo it named at page load, unless the visitor already pressed
   * something; otherwise the first command's code loads while idle.
   */
  private afterReady(): void {
    const requested = this.startupDemo;
    if (!requested || this.userActions > 0) {
      whenIdle(warmFirstCommand);
      return;
    }
    void this.startDemo(requested).catch(this.report);
  }

  private printWelcomeBanner(term: Terminal, fs: Filesystem): void {
    const storage = fs.vfs.persistent ? "persistent browser storage" : "memory-only browser storage";
    const durability = fs.vfs.persistent ? "survive" : "do not survive";
    for (const line of [
      "\x1b[1mBun in your browser\x1b[0m: bun.wasm (wasm32-wasip1) in a Web Worker.",
      this.template
        ? `${this.template.label}: run bun install, then bun run dev. Open its preview link, edit ${this.template.editorFile}, and save with Ctrl/Cmd-S.`
        : "Try \x1b[32mbun repl\x1b[0m, \x1b[32mbun run index.ts\x1b[0m, or press Run.",
      `filesystem: ${storage}, preopened at /, cwd ${HOME}; editor saves ${durability} reload`,
    ]) for (const wrapped of wrapWords(line, Math.min(BANNER_COLUMNS, term.cols - 1))) term.writeln(wrapped);
    term.writeln("");
  }

  private async startShellSession(params: {
    runtime: Runtime;
    term: Terminal;
    programsReady: Promise<{ path: string }>;
    sessionModule: Promise<typeof import("bash-web/session")>;
    promptModule: Promise<typeof import("bash-web/prompt") | undefined>;
    engineEnv: Record<string, string>;
    shellState: (state: SessionState, detail?: string) => void;
    onStarted: (shell: BrowserSession) => void;
  }): Promise<BrowserSession> {
    const { runtime, term, programsReady, sessionModule, promptModule, engineEnv, shellState, onStarted } = params;
    const [programs, { BrowserSession }, prompts] = await Promise.all([
      programsReady,
      sessionModule,
      promptModule,
    ]);
    const prompt = prompts?.createPrompt({
      filesystem: runtime.filesystem,
      versions: HOST_VERSIONS,
      file: true,
      logger: (message: string, error?: unknown) => console.warn(`[prompt] ${message}`, error ?? ""),
    });
    const shell = await BrowserSession.create({
      runtime,
      cwd: HOME,
      env: { ...engineEnv, ...previewHostEnv(this.previewOrigins), ...PAGE_INSTALL_ENV, HOME, USER: "user", PATH: `${ENGINE_BIN[this.engine]}:${programs.path}`, TERM: "xterm-256color", COLORTERM: "truecolor", TMPDIR: "/tmp", PS1: "$ " },
      cols: term.cols,
      rows: term.rows,
      wasmUrl: new URL("./programs/shell-engine.wasm", location.href),
      workerUrl: entryAssetUrl("./shell-worker.js"),
      lineEditor: { mode: "zsh" },
      prompt,
      onOutput: bytes => term.write(bytes),
      onState: shellState,
    });
    stage("shell-created");
    onStarted(shell);
    term.onResize(({ cols, rows }) => shell.resize(cols, rows));
    return shell;
  }

  /** Registers Bun once its engine and module scope are ready; it flushes before committing and rolls back on failure. */
  private async registerBun(runtime: Runtime, network: BunNetworkOptions, moduleScope: Promise<boolean>, wasmReady: ReturnType<Playground["loadEngine"]>) {
    const [scoped, wasm] = await Promise.all([moduleScope, wasmReady]);
    if (wasm instanceof Error) throw wasm;
    if (this.abandoned) throw new Error("Playground startup was abandoned before Bun registration");
    const loadTools = createToolsLoader();
    const loadPm = createPmLoader();
    const registration = await registerPlaygroundBun({
      runtime,
      engine: this.engine,
      module: wasm.module,
      profile: this.profile,
      loadModule: (provider, profile) => loadEngineProgram(provider, profile, () => {}).then(loaded => loaded.module),
      launcher: provider => async (context, service) => {
        const { bunLauncher } = await import("../bun-launcher");
        return bunLauncher(provider, {
          runtime,
          network,
          workerUrl: entryAssetUrl(scoped ? "./__bunwasm/worker.js" : "./worker.js").href,
          notificationWorkerUrl: entryAssetUrl("./notification-worker.js").href,
          loadTools,
          loadPm,
        })(context, service);
      },
      abandoned: () => this.abandoned,
      onAbandon: (cleanup) => this.onAbandon(cleanup),
      runTransaction: (fn) => this.admitProvision(runtime, fn),
    });
    this.onAbandon(() => registration.dispose());
    stage("bun-registered");
    stage("flushed");
    return { registration, size: wasm.size };
  }

  private async loadEngine(): Promise<Awaited<ReturnType<typeof loadWasm>> | Error> {
    const unavailable = engineUnavailable(this.engine, this.profile);
    if (unavailable) return new Error(unavailable);
    try {
      return await loadEngineProgram(this.engine, this.profile, (text) => { if (!this.abandoned) this.setStatus(text); }, this.params.get("wasm") ?? undefined);
    } catch (err) {
      return new Error(err instanceof WasmMissing
        ? `${String(err)}. ${engineBuildHint(this.engine)}`
        : `could not load bun.wasm: ${String(err)}`);
    }
  }

  private shellChanged(state: SessionState, detail?: string): void {
    if (state !== this.shellState) stage(`shell-${state}`);
    this.shellState = state;
    if (state === "ready") void this.editor?.syncFromFs().catch(this.report);
    if (state === "failed" || state === "exited") {
      this.failure ??= "shell";
      this.report(detail ?? "Shell exited. Reload to start another session.");
    }
    this.changed();
  }
}

/**
 * Background persistence can save a prefix of startup. Publish completion only after every
 * example is present; a missing marker retries an interrupted seed from scratch. After
 * completion, missing examples are intentional deletions and stay deleted.
 */
async function seedExamples(fs: Filesystem): Promise<void> {
  const initialized = `${HOME}/.bunwasm-initialized`;
  if (await fs.lookup(initialized)) return;
  await fs.remove(HOME);
  await fs.mkdirp(HOME);
  for (const [name, source] of Object.entries(examples)) await fs.writeFile(`${HOME}/${name}`, source);
  await fs.mkdirp(initialized);
  await fs.flush();
}

/** Holds terminal input until its consumer opens, then delivers it in order. Closing is final. */
export class InputGate {
  private readonly queued: string[] = [];
  private consumer: ((data: string) => void) | undefined;
  private closed = false;

  write(data: string): void {
    if (this.closed) return;
    if (this.consumer) this.consumer(data);
    else this.queued.push(data);
  }

  open(consumer: (data: string) => void): void {
    if (this.closed) return;
    this.consumer = consumer;
    for (const data of this.queued.splice(0)) consumer(data);
  }

  /** Drops queued input and everything typed later. */
  close(): void {
    this.closed = true;
    this.consumer = undefined;
    this.queued.length = 0;
  }
}

/** Resolves true once `done()` holds, or false after `ms`. */
async function waitUntil(done: () => boolean, ms: number): Promise<boolean> {
  const deadline = performance.now() + ms;
  while (!done()) {
    if (performance.now() > deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return true;
}

/** Boot waterfall marks on the navigation clock, read by sandbox/tests/page-load-profile.ts. */
function stage(name: string): void {
  performance.mark(`bunwasm:stage:${name}`);
}

function createTerminal(): Terminal {
  return new Terminal({
    convertEol: true,
    cursorBlink: true,
    fontFamily: 'ui-monospace, "SF Mono", Menlo, "Cascadia Mono", Consolas, monospace',
    fontSize: typeof window !== "undefined" && window.matchMedia("(max-width: 800px)").matches ? 13 : 14,
    scrollback: 5000,
    theme: { background: "#14151a", foreground: "#e6e6e6", cursor: "#fbf0df", selectionBackground: "#3a3d4a" },
  });
}

/** The short `localhost:<port>` text links to the real preview URL. */
function previewLine(previews: Previews, port: number, state: string): string {
  if (state !== "ready") return `\x1b[2m[preview] port ${port}: preview transport is ${state}\x1b[0m\r\n`;
  const url = previews.linkUrl(port);
  return `\x1b[2m[${copy.terminal.previewLabel}]\x1b[0m \x1b]8;;${url}\x07\x1b[4;36mlocalhost:${port}\x1b[0m\x1b]8;;\x07 \x1b[2m${copy.terminal.previewHint}\x1b[0m\r\n`;
}

/** Hard-wraps at spaces so banner lines never break mid-word; ANSI colour codes take no width. */
export function wrapWords(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    const candidate = line ? `${line} ${word}` : word;
    if (line && visibleLength(candidate) > width) {
      lines.push(line);
      line = word;
    } else line = candidate;
  }
  return lines.concat([line]);
}

/** Text width without SGR colour sequences (ESC [ ... m). */
export function visibleLength(text: string): number {
  return text.split("\x1b[").reduce((length, part, index) => length + (index === 0 ? part : part.replace(/^[0-9;]*m/, "")).length, 0);
}

/** Runs every cleanup, then rejects with whatever failed. */
/**
 * Whether the runtime's workspace was removed before it opened: its first operation fails ENOENT,
 * which a page-side mkdirp cannot cause itself. Every other failure propagates.
 */
async function workspaceRemoved(runtime: Runtime): Promise<boolean> {
  try {
    await runtime.filesystem.mkdirp("/tmp");
    return false;
  } catch (error) {
    if (hasErrno(error, Errno.ENOENT) || hasErrno(runtime.filesystem.state.error, Errno.ENOENT)) return true;
    throw error;
  }
}

async function disposeAll(cleanups: ReadonlyArray<() => unknown>, message: string): Promise<void> {
  const results = await Promise.allSettled(cleanups.map(async (cleanup) => { await cleanup(); }));
  const errors = results.filter((r): r is PromiseRejectedResult => r.status === "rejected").map((r) => r.reason);
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, message);
}

function warmFirstCommand(): void {
  for (const chunk of commandChunks()) void fetch(chunk, { priority: "low" }).then(response => response.arrayBuffer()).catch(() => {});
}

function whenIdle(run: () => void): void {
  if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: 2000 });
  else setTimeout(run, 200);
}
