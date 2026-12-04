import { TypedEventTarget } from "@remix-run/component";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { createRuntime, type FilesystemWatchBatch, type FilesystemWatchHandle, type Runtime } from "waffle";
import { memoryGroupPolicy } from "../../web/src/host-memory-policy";
import { PAGE_INSTALL_ENV } from "../../web/src/install-cache";
import { clearEarlyStaging } from "../../web/src/install-staging";
import { parseMemoryProfile, type ProgramMemoryProfile } from "../../web/src/program-profile";
import { templateProfile } from "../../web/src/playground/program-profile";
import { installBunSharedObjects } from "../../src/shared-objects";
import { BrowserPrograms, ProvisionAbortedError, trackProvision, type ProvisioningStatus, type UncommittedProvision } from "../../web/src/browser-programs";
import { ENGINES, type Engine, WasmMissing, isEngine, loadEngineProgram, mb, registerModuleScope } from "../../web/src/engine-loader";
import { decode } from "../../web/src/fs";
import { HostedPreviews } from "../../web/src/hosted-previews";
import type { BunNetworkOptions, RuntimeNetworkHelper } from "../../web/src/net/helper";
import { Previews, type PreviewState } from "../../web/src/preview";
import { previewHostEnv, resolvePreviewOriginConfig, type PreviewOriginConfig } from "../../web/src/preview-origin/protocol";
import { RootPreviews } from "../../web/src/preview-origin/root-previews";
import { createPreviewIdentity, readPreviewIdentity } from "../../web/src/preview-origin/workspace-identity";
import type { Run, RunHooks, RunOptions, RunResult } from "../../web/src/runner";
import { OWNERSHIP_LOST_MESSAGE, RELOAD_GRACE_MS, WORKSPACE_BUSY_MESSAGE, pageMode, pageStorage, workspaceBusy, type PageMode } from "../../web/src/page-mode";
import { raceAbort, trackUnsettledPromise, withDeadline } from "../../web/src/settle";
import { removalSettledText, startFresh, unreadableWorkspace } from "../../web/src/start-fresh";
import { browserCatalog } from "../../web/src/workspace-catalog";
import { errorText, measureStartup } from "../../web/src/startup";
import { entryAssetUrl } from "../../web/src/entry-assets";
import { openTerminal } from "../../web/src/terminal-mount";
import { linkLocalUrls } from "../../web/src/terminal-links";
import { Editor } from "./editor";
import { StartupOutput } from "./startup-output";
import { fetchTemplateSources, loadTemplate, writeTemplateSources, type TemplateSources } from "./template";
import { defaultTemplate, selectTemplate, type Template } from "./template-catalog";
import { isStorageFull, workspaceName } from "./workspace-policy";
import { holdWorkspacePresence, openIdleWorkspace, storedWorkspaceNames, templateWorkspace } from "./workspace-catalog";
import type { EvictionReport } from "./workspace-eviction";
import { WorkspaceStorage } from "./workspace-storage";
import { previewOwnerText } from "./preview-owner";

type Filesystem = Runtime["filesystem"];
export type Status = { text: string; kind: "" | "ok" | "error" };
/** No state until startup reaches the dev server. */
export type ServerState = { state?: "starting" | "up" | "down"; text: string; url?: string };
/** Why Restart became Reload; any failure locks the workspace controls. */
export type Failure = "construction" | "startup" | "storage";

const HOME = "/home/user";
const APP = `${HOME}/app`;
const PORT = 5173;
const DEFAULT_ENGINE: Engine = "browser";
const STOP_WAIT_MS = 30_000;

interface WorkspaceRuntime {
  readonly runtime: Runtime;
  readonly fs: Filesystem;
  readonly sharedObjects: ReturnType<typeof installBunSharedObjects>;
  readonly browserPrograms: BrowserPrograms;
  readonly moduleScope: Promise<boolean>;
  launchInvalidated: boolean;
}

/** A save made against a template that a Reset has since replaced. */
class ResetInProgressError extends Error {
  constructor(message = "Workspace reset is in progress") {
    super(message);
    this.name = "ResetInProgressError";
  }
}

type RetireResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "pending-settlement"; readonly pending: Promise<unknown> }
  | { readonly ok: false; readonly reason: "other" };

interface RetireOptions {
  readonly mode: "teardown" | "reopen";
  /** What the terminal says ended a command this retirement stops, such as "resetting the template". */
  readonly stopReason: string;
  readonly timeoutMs: number;
}

interface Server {
  port: number;
  helper?: RuntimeNetworkHelper;
  token?: symbol;
}

export interface PreviewNavigation {
  server: Server;
  frame: HTMLIFrameElement;
  url: string;
  loaded: { document: Document | null; url: string } | null;
}

function runCleanup(fn: () => Promise<unknown> | void): Promise<void> {
  try { return Promise.resolve(fn()).then(() => {}); } catch (err) { return Promise.reject(err); }
}

/** One Waffle runtime installs the selected project and runs its dev script. */
export class Sandbox extends TypedEventTarget<{ change: Event }> {
  readonly tabId = crypto.randomUUID();
  get template(): Template["id"] { return this.project.id; }
  readonly engine: Engine;
  readonly profile: ProgramMemoryProfile;
  failure?: Failure;
  unreadable = false;
  /** Start fresh removed the workspace, and the browser has not finished deleting its storage. */
  removalPending = false;
  resetting = false;
  navigating = false;
  workspaceInitialized = false;
  files: string[] = [];
  serverState: ServerState = { text: "starting dev server…" };
  previewLink = "#";

  private readonly params: URLSearchParams;
  private readonly project: Template;
  private readonly fit = new FitAddon();
  private terminalOpened!: () => void;
  private readonly terminalOpen = new Promise<void>((resolve) => { this.terminalOpened = resolve; });
  private message: Status = { text: "", kind: "" };
  private started = false;
  private disposed = false;
  private teardownRequested = false;
  private ownershipLostFlag = false;
  private editorMounted = false;
  private localResetting = false;
  private runtimeRetiredCleanly = false;
  private readonly mode: PageMode | "invalid";

  private workspace: WorkspaceRuntime | null = null;
  private provisionalReopen: WorkspaceRuntime | null = null;
  private editorInstance: Editor | undefined;
  private termInstance: Terminal | undefined;
  /** Persistent workspaces: the template's catalog workspace, and idle-workspace eviction with source restore. */
  private workspaceId?: string;
  /** Held from before the catalog id resolves until teardown, so eviction never deletes this page's workspace. */
  private releasePresence?: () => void;
  private storage?: WorkspaceStorage;
  /** A full disk faulted the open mount: every later write fails until a fresh runtime reopens it. */
  private storageFaulted = false;
  private reopening?: Promise<void>;
  /** Why idle workspaces were kept, shown beside the status. */
  storageNotice = "";
  private storageError = "";
  private startup?: Promise<void>;
  private frame?: HTMLIFrameElement;
  private filesRevision = 0;
  private previews!: Previews;
  private previewOrigins: PreviewOriginConfig | null = null;
  private stopFrameReports?: () => void;
  private watch: FilesystemWatchHandle | null = null;
  private watchController: AbortController | null = null;
  private readonly watchCallbacks = new Set<Promise<void>>();
  private workspaceEpoch = 0;
  private readonly watchDisposals = new Set<Promise<void>>();
  private disposePreviewRecovery?: () => void;
  private wasm: Awaited<ReturnType<typeof loadEngineProgram>> | null = null;
  private engineLoading?: Promise<void>;
  private firstStart = true;

  private run: Run | null = null;
  /** Which script `run` is: a watch reconcile may restart the dev server, never the install. */
  private runScript: "install" | "dev" | null = null;
  /** Why `stopDevServer` ended a run, printed when that run's `command()` returns. */
  private readonly stopReasons = new WeakMap<Run, string>();
  /** `listenerRevision` when `run` started: a later listener means the run is serving. */
  private runListenerRevision = 0;
  /** A file listing waited for a busy command; it runs once that command exits or serves. */
  private listingDeferred = false;
  /** `serverRevision` currently handing off from a successful install through flush into `dev`. */
  private devHandoffRevision: number | null = null;
  private readonly stopping = new Set<StoppingRun>();
  private server: Server | null = null;
  private preview: PreviewNavigation | null = null;
  private serverRevision = 0;
  private listenerRevision = 0;
  private serverTiming = { started: 0, visibleStart: 0 };
  private refreshFilesThrottleTimer: ReturnType<typeof setTimeout> | null = null;

  // Lifecycle and teardown tracking.
  private readonly admittedPageReads = new Set<Promise<void>>();
  private readonly admittedPageWrites = new Set<Promise<void>>();
  private readonly localStartupPhases = new Set<{ controller: AbortController; done: Promise<void> }>();
  private readonly uncommittedProvisions = new Set<UncommittedProvision>();
  private readonly provisioningState = new Map<"base" | "bun", ProvisioningStatus>();
  private readonly unsettledDisposals = new Set<Promise<void>>();
  private readonly terminalDisposalFailures: unknown[] = [];
  private readonly intentionallyDisposedRuntimes = new WeakSet<Runtime>();

  private lifecycleTransition: Promise<void> | null = null;
  private runtimeRecycling: { promise: Promise<void>; resolve: () => void } | null = null;
  private provisionalBoot: { controller: AbortController; promise: Promise<void> } | null = null;
  private teardownPromise: Promise<void> | null = null;
  private teardownContinuation: Promise<void> | null = null;
  private readonly pagehideHandler = (event: PageTransitionEvent) => {
    if (event.persisted) return;
    void this.teardown();
  };

  private readonly network: BunNetworkOptions = {
    listening: (port, helper) => {
      if (this.disposed || this.teardownRequested) return;
      this.listenerRevision++;
      const token = this.previews.registerListener(port, helper);
      const server: Server = { port, helper, token };
      this.server = server;
      // The dev run now serves, so listings that waited for it can run.
      if (this.listingDeferred && this.runScript === "dev") this.runDeferredListing();
      measureStartup("dev-server", this.serverTiming.started, { port });
      void this.showPreview(server, this.serverTiming.visibleStart).catch(this.report);
    },
    stopped: (port, helper) => {
      performance.mark("bunwasm:listener-stopped", { detail: { port } });
      if (this.server?.helper === helper && this.server.token) {
        this.previews.unregisterListener(port, this.server.token);
      } else {
        this.previews.unregister(port, helper);
      }
      if (this.server?.helper !== helper) return;
      this.server = null;
      this.setServerState("down", "dev server stopped · press Restart");
    },
  };

  constructor(search: string) {
    super();
    this.params = new URLSearchParams(search);
    this.project = selectTemplate(this.params.get("template"));
    const requested = this.params.get("engine");
    if (requested !== null && !isEngine(requested)) throw new TypeError(`Unknown Bun engine: ${requested}`);
    this.engine = requested ?? DEFAULT_ENGINE;
    const profile = this.params.get("profile");
    this.profile = templateProfile(this.engine, this.project.id, profile === null ? undefined : parseMemoryProfile(profile));

    this.mode = this.safeMode();
    const previewRoute = this.persistent ? `ws-${workspaceName(this.template)}` : `mem-${this.tabId}`;
    this.previewOrigins = resolvePreviewOriginConfig(location, Reflect.get(globalThis, "__bunwasmPreviewOrigin"));
    this.previews = this.createPreviews(previewRoute);

    this.disposePreviewRecovery = this.previews.onWorkerRecovered(() => {
      if (this.disposed) return;
      if (this.server?.token && this.isLivePreviewTarget(this.server)) {
        void this.showPreview(this.server, this.serverTiming.visibleStart).catch(this.report);
      }
    });
  }

  /** Preview origins when configured, else previews mounted under this page's `/__preview/`. */
  private createPreviews(route: string): Previews {
    if (this.params.has("root-previews")) {
      return new HostedPreviews(() => {
        if (!this.workspace) throw new Error("Sandbox runtime unavailable");
        return this.workspace.runtime;
      }, location.href, { managePageHide: false, deferBind: true });
    }
    if (!this.previewOrigins) return new Previews({ baseURL: location.href, prefix: "__preview", route });
    return new RootPreviews({ config: this.previewOrigins, identity: () => this.previewIdentity(), persistCookies: this.persistent });
  }

  /**
   * What this workspace's preview hostnames derive from. A persistent workspace keeps it in a
   * file, so a reload keeps its origins and a recreated workspace starts over; a memory workspace
   * is its own tab.
   */
  private previewIdentity(): Promise<string> {
    if (!this.persistent) return Promise.resolve(`mem-${this.tabId}`);
    return this.withAdmittedPageOp(async (ws) => {
      return await readPreviewIdentity(ws.fs, HOME) ?? await createPreviewIdentity(ws.fs, HOME);
    }, { write: true });
  }

  private safeMode(): PageMode | "invalid" {
    try { return pageMode(this.params); } catch { return "invalid"; }
  }

  private get persistent(): boolean {
    return this.mode === "fast";
  }

  get term(): Terminal | undefined { return this.termInstance; }
  get editor(): Editor | undefined { return this.editorMounted || this.workspace || this.ownershipLostFlag ? this.editorInstance : undefined; }

  get status(): Status {
    if (this.ownershipLostFlag || this.workspace?.fs.ownershipLost) return { text: OWNERSHIP_LOST_MESSAGE, kind: "error" };
    if (this.storageError) return { text: this.storageError, kind: "error" };
    return this.message;
  }

  private isWorkspaceUsable(ws: WorkspaceRuntime | null): ws is WorkspaceRuntime {
    return (
      ws !== null &&
      !ws.runtime.disposed &&
      !ws.fs.ownershipLost &&
      ws.fs.state.status !== "failed" &&
      ws.fs.state.status !== "disposed"
    );
  }

  private hasRollbackFailure(): boolean {
    for (const s of this.provisioningState.values()) {
      if (s === "rollback-failed") return true;
    }
    return false;
  }

  private trackUnsettled(promise: Promise<void>): Promise<void> {
    return trackUnsettledPromise(promise, this.unsettledDisposals, this.terminalDisposalFailures);
  }

  private trackDurableWrite<T>(fn: () => Promise<T>): Promise<T> {
    let done!: () => void;
    const marker = new Promise<void>((res) => { done = res; });
    this.admittedPageWrites.add(marker);
    return fn().finally(() => {
      this.admittedPageWrites.delete(marker);
      done();
    });
  }

  private ensurePageUI(): void {
    if (!this.termInstance) {
      this.termInstance = createTerminal();
      this.termInstance.loadAddon(this.fit);
      linkLocalUrls(this.termInstance, this.previews);
    }
    if (!this.editorInstance) {
      this.editorInstance = new Editor({
        app: APP,
        readFile: (path, signal) => this.readEditorFile(path, signal),
        listFiles: (signal) => this.listProjectFiles(signal),
        deferListing: () => this.deferListing(),
        save: (path, text, revision) => this.save(path, text, revision),
        checkpoint: (signal) => this.checkpointWorkspace(signal),
        isResetting: () => this.resetting || this.localResetting,
        changed: () => this.changed(),
      });
    }
  }

  private publishGlobalSandbox(): void {
    const api: Record<string, unknown> = {
      restart: () => this.restart(),
      dispose: () => this.teardown(),
      server: () => this.server,
      preview: () => this.preview,
      status: () => this.status,
      started: () => this.started,
      engine: this.engine,
      profile: this.profile,
      template: this.template,
      /** Waffle's workspace catalog, where tests find the database behind each template's workspace. */
      workspaces: browserCatalog,
    };
    Object.defineProperties(api, {
      runtime: { get: () => this.workspace?.runtime, enumerable: true },
      sharedObjects: { get: () => this.workspace?.sharedObjects, enumerable: true },
      fs: { get: () => this.workspace?.fs, enumerable: true },
      editor: { get: () => this.editorMounted || this.workspace || this.ownershipLostFlag ? this.editorInstance : undefined, enumerable: true },
      term: { get: () => this.termInstance, enumerable: true },
      previews: { get: () => this.previews, enumerable: true },
    });
    Object.assign(globalThis, { sandbox: api });
  }

  private createWorkspaceRuntime(): WorkspaceRuntime {
    let runtime: Runtime | null = null;
    let sharedObjects: ReturnType<typeof installBunSharedObjects> | null = null;
    let browserPrograms: BrowserPrograms | null = null;

    try {
      runtime = createRuntime({
        filesystem: {
          storage: pageStorage(pageMode(this.params)),
          ...this.persistent ? { name: this.catalogWorkspace() } : {},
          onBusy: "error",
          workspaceOwnership: { reloadGraceMs: RELOAD_GRACE_MS },
        },
        workers: { fs: entryAssetUrl("./fs-worker.js") },
        memoryGroups: memoryGroupPolicy(this.engine, navigator.userAgent),
      });
      sharedObjects = installBunSharedObjects(runtime);
      const createdRuntime = runtime;
      browserPrograms = new BrowserPrograms(
        createdRuntime,
        {
          worker: entryAssetUrl("./preview1-worker.js"),
          shell: new URL("./programs/shell-engine.wasm", location.href),
          shellWorker: entryAssetUrl("./shell-worker.js"),
        },
        {
          runTransaction: (fn) => this.admitProvision(createdRuntime, fn),
          onStateChange: (state) => { this.provisioningState.set("base", state); },
        },
      );
      browserPrograms.preload();
      for (const pending of [createdRuntime.processes(), import("../../web/src/runner")]) pending.catch(() => {});

      const fs = createdRuntime.filesystem;
      fs.onOwnershipLost = () => {
        this.ownershipLostFlag = true;
        this.fail("startup", "");
        void this.teardown();
      };
      fs.onStateChange = (state) => {
        if (state.status === "disposed" && !this.intentionallyDisposedRuntimes.has(createdRuntime)) {
          void this.teardown();
        }
      };

      return { runtime: createdRuntime, fs, sharedObjects, browserPrograms, moduleScope: registerModuleScope(), launchInvalidated: false };
    } catch (error) {
      if (runtime === null && sharedObjects === null && browserPrograms === null) {
        if (this.workspace === null && this.provisionalReopen === null && this.unsettledDisposals.size === 0 && this.terminalDisposalFailures.length === 0) {
          this.runtimeRetiredCleanly = true;
        }
        throw error;
      }
      if (runtime) this.intentionallyDisposedRuntimes.add(runtime);
      this.runtimeRetiredCleanly = false;
      const r = runtime;
      const s = sharedObjects;
      const b = browserPrograms;
      const partialCleanup = Promise.allSettled([
        runCleanup(() => { s?.close(); }),
        runCleanup(() => r ? r.dispose() : Promise.resolve()),
        runCleanup(() => b ? b.dispose() : Promise.resolve()),
      ]).then((results) => {
        const errs = results
          .filter((res): res is PromiseRejectedResult => res.status === "rejected")
          .map((res) => res.reason);
        if (errs.length > 0) {
          throw errs.length === 1 ? errs[0] : new AggregateError(errs, "Partial workspace runtime cleanup failed");
        }
        if (this.workspace === null && this.provisionalReopen === null && this.terminalDisposalFailures.length === 0) {
          this.runtimeRetiredCleanly = true;
        }
      });
      this.trackUnsettled(partialCleanup);
      throw error;
    }
  }

  private admitProvision<T>(runtime: Runtime, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (
      this.workspace?.runtime !== runtime ||
      runtime.disposed ||
      this.disposed ||
      this.teardownRequested ||
      this.runtimeRecycling !== null ||
      this.localResetting
    ) {
      return Promise.reject(new ProvisionAbortedError());
    }
    return trackProvision(this.uncommittedProvisions, fn);
  }

  private async withAdmittedPageOp<T>(
    fn: (ws: WorkspaceRuntime) => Promise<T>,
    options: { write: boolean; signal?: AbortSignal },
  ): Promise<T> {
    options.signal?.throwIfAborted();
    if (this.disposed || this.teardownRequested) throw new Error("Sandbox is disposed");
    if (options.write && this.localResetting) throw new ResetInProgressError();
    if (this.runtimeRecycling) {
      await raceAbort(this.runtimeRecycling.promise, options.signal);
    }
    options.signal?.throwIfAborted();
    const ws = this.workspace;
    if (!ws || this.disposed || this.teardownRequested || ws.runtime.disposed) {
      throw new Error("Workspace runtime is unavailable");
    }
    if (options.write && this.localResetting) throw new ResetInProgressError();

    const set = options.write ? this.admittedPageWrites : this.admittedPageReads;
    let done!: () => void;
    const marker = new Promise<void>((res) => { done = res; });
    set.add(marker);
    try {
      return await fn(ws);
    } finally {
      set.delete(marker);
      done();
    }
  }

  private async readEditorFile(relPath: string, signal?: AbortSignal): Promise<string | null> {
    return this.withAdmittedPageOp(
      async (ws) => {
        const data = await raceAbort(ws.fs.readFile(abs(relPath)), signal);
        signal?.throwIfAborted();
        return data ? decode(data) : null;
      },
      { write: false, signal },
    );
  }

  private async listProjectFiles(signal?: AbortSignal): Promise<string[]> {
    return this.withAdmittedPageOp(
      async (ws) => {
        const paths = await raceAbort(ws.fs.listFiles(APP), signal);
        signal?.throwIfAborted();
        return paths.map(rel).filter((p) => !p.split("/").some((part) => part.startsWith(".")));
      },
      { write: false, signal },
    );
  }

  private async checkpointWorkspace(signal?: AbortSignal): Promise<void> {
    await this.withAdmittedPageOp(
      async (ws) => {
        await this.guardStorage(() => ws.fs.flush());
      },
      { write: true, signal },
    );
  }

  private clearRefreshFilesThrottle(): void {
    if (this.refreshFilesThrottleTimer === null) return;
    clearTimeout(this.refreshFilesThrottleTimer);
    this.refreshFilesThrottleTimer = null;
  }

  private trackWatchCallback(work: Promise<void>): Promise<void> {
    this.watchCallbacks.add(work);
    return work.finally(() => {
      this.watchCallbacks.delete(work);
    });
  }

  private stopWatch(watch: FilesystemWatchHandle | null): Promise<void> {
    this.workspaceEpoch++;
    this.clearRefreshFilesThrottle();
    this.watchController?.abort();
    this.watchController = null;
    if (watch && this.watch === watch) this.watch = null;
    const pending: Promise<unknown>[] = Array.from(this.watchCallbacks);
    if (watch) {
      watch.close();
      pending.push(watch.closed);
    }
    if (pending.length === 0) return Promise.resolve();
    const disposal = Promise.allSettled(pending).then(() => {});
    this.watchDisposals.add(disposal);
    void disposal.finally(() => {
      this.watchDisposals.delete(disposal);
    });
    return disposal;
  }

  /** Keeps the file tree and open editor buffers in step with writes guests make under the app. */
  private startWorkspaceWatcher(ws: WorkspaceRuntime): FilesystemWatchHandle {
    void this.stopWatch(this.watch);
    const controller = new AbortController();
    this.watchController = controller;
    const watch: FilesystemWatchHandle = ws.fs.watch(APP, {
      recursive: true,
      onBatch: (batch) => {
        if (this.watch !== watch || batch.kind === "closed") return;
        const signal = this.watchController?.signal;
        if (!signal || signal.aborted) return;
        void this.trackWatchCallback(this.handleWatchBatch(batch, this.workspaceEpoch, signal)).catch(this.report);
      },
      onError: (error) => {
        if (!this.disposed && !this.teardownRequested && !ws.fs.ownershipLost) this.report(error);
      },
    });
    this.watch = watch;
    return watch;
  }

  /** A batch naming every changed path syncs those paths; an overflow or an unnamed event rereads all. */
  private handleWatchBatch(batch: FilesystemWatchBatch, epoch: number, signal: AbortSignal): Promise<void> {
    const names = batch.events.map((event) => event.name);
    if (batch.kind === "overflow" || names.includes(null)) return this.handleWatchReconcile("overflow", epoch, signal);
    const paths = Array.from(new Set(names.filter((name): name is string => name !== null)));
    return this.handleWatchedPaths(paths, epoch, signal);
  }

  private async handleWatchedPaths(
    paths: readonly string[],
    epoch: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (
      this.disposed ||
      signal?.aborted ||
      epoch !== this.workspaceEpoch ||
      this.resetting ||
      this.localResetting
    ) {
      return;
    }
    const meaningful = paths.filter(
      (p) => !p.startsWith("node_modules/") && !p.split("/").some((part) => part.startsWith(".")),
    );
    if (meaningful.length === 0) return;
    await this.editorInstance?.syncPaths(meaningful, signal).catch(() => {});
    if (this.disposed || signal?.aborted || epoch !== this.workspaceEpoch) return;
    if (this.refreshFilesThrottleTimer !== null) return;
    this.refreshFilesThrottleTimer = setTimeout(() => {
      this.refreshFilesThrottleTimer = null;
      if (this.disposed || signal?.aborted || epoch !== this.workspaceEpoch) return;
      void this.refreshFiles(signal).catch(() => {});
    }, 200);
  }

  /**
   * The run a watch reconcile may restart: the dev script once it serves, that is once it opened
   * a listener after it started. `bun install`, and install steps inside a script such as
   * `bun install && vite`, write thousands of files that overflow this watch; restarting them
   * killed the install and ran it again, with no message.
   */
  private restartableRun(): Run | null {
    if (this.runScript !== "dev" || !this.server || this.listenerRevision === this.runListenerRevision) return null;
    return this.run;
  }

  /**
   * True while a command runs but serves nothing yet (installing or starting). A file listing
   * walks every node_modules file, about 30,000 mid-install, in one filesystem task that stalls
   * the command's own calls, so it waits for runDeferredListing().
   */
  private deferListing(): boolean {
    if (!this.listingBlocked()) return false;
    this.listingDeferred = true;
    return true;
  }

  /** A command is installing or starting, a successful install is handing off to dev, a reset is
   * replacing the workspace, or a retirement has none usable yet. */
  private listingBlocked(): boolean {
    if (this.resetting || this.localResetting) return true;
    if (this.runtimeRecycling !== null || !this.isWorkspaceUsable(this.workspace)) return true;
    if (this.devHandoffRevision !== null && this.devHandoffRevision === this.serverRevision) return true;
    return this.run !== null && this.restartableRun() === null;
  }

  private clearDevHandoff(revision: number): void {
    if (this.devHandoffRevision !== revision) return;
    this.devHandoffRevision = null;
    this.runDeferredListing();
  }

  /**
   * Runs the deferred file-list refresh and editor fallback once, as soon as nothing blocks
   * them. Every end of a block reaches it: the command's exit (success, failure or stop), an
   * aborted install-to-dev handoff, the dev run starting to serve, and the change notification
   * each reset path sends after it clears its flags, whether the reset succeeded or gave up.
   */
  private runDeferredListing(retriedAfterReset = false): void {
    if (!this.listingDeferred || this.disposed || this.listingBlocked()) return;
    this.listingDeferred = false;
    let rearmed = false;
    const retryIfBlocked = (error: unknown) => {
      if (this.disposed || rearmed) return;
      if (this.listingBlocked()) {
        rearmed = true;
        this.listingDeferred = true;
      } else if (error instanceof ResetInProgressError) {
        rearmed = true;
        this.listingDeferred = true;
        if (!retriedAfterReset) this.runDeferredListing(true);
      }
    };
    void this.performRefreshFiles().catch(retryIfBlocked);
    void this.editorInstance?.chooseFallbackFile().catch(retryIfBlocked);
  }

  /** Rereads the file list and every open buffer after a watch overflow or a retirement that kept the workspace. */
  private async handleWatchReconcile(
    reason: "overflow" | "ui-reconcile",
    epoch = this.workspaceEpoch,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.disposed || signal?.aborted || epoch !== this.workspaceEpoch || this.resetting || this.localResetting) return;
    if (reason === "ui-reconcile") await this.performRefreshFiles(signal).catch(() => {});
    else await this.refreshFiles(signal).catch(() => {});
    if (this.disposed || signal?.aborted || epoch !== this.workspaceEpoch) return;
    await this.editorInstance?.syncFromFs(signal).catch(() => {});
    if (this.disposed || signal?.aborted || epoch !== this.workspaceEpoch) return;
    if (reason === "ui-reconcile" && this.serverState.state === "starting" && !this.run) {
      this.setServerState("down", "dev server stopped · press Restart");
    }
  }

  /** Builds the page's runtime, then starts the workspace and dev server in the background. */
  start(): void {
    if (this.startup) return;
    if (typeof addEventListener === "function") {
      addEventListener("pagehide", this.pagehideHandler);
    }
    try {
      if (pageMode(this.params) === "fast") {
        this.ensurePageUI();
        this.launchPersistent();
        return;
      }
      this.startWorkspace();
    } catch (error) { console.error(error); this.fail("construction", error); }
  }

  private startWorkspace(): void {
    try {
      this.workspace = this.createWorkspaceRuntime();
      this.ensurePageUI();
      this.editorMounted = true;
      if (this.previews instanceof HostedPreviews) this.previews.attachRuntime(this.workspace.runtime);
      this.publishGlobalSandbox();
    } catch (error) {
      console.error(error);
      this.fail("construction", error);
      return;
    }
    this.changed();
    const controller = new AbortController();
    const promise = this.boot(controller.signal).catch((error) => {
      if (controller.signal.aborted || this.disposed) return;
      this.fail("startup", error);
      this.report(error);
    }).finally(() => {
      if (this.provisionalBoot?.controller === controller) this.provisionalBoot = null;
    });
    this.provisionalBoot = { controller, promise };
  }

  private launchPersistent(): void {
    const controller = new AbortController();
    const pending = this.startPersistent(controller.signal).catch(error => {
      if (controller.signal.aborted || this.disposed) return;
      // A tab that holds no open workspace must not keep an idle one from eviction; Retry takes
      // presence again before it opens the workspace.
      if (!this.isWorkspaceUsable(this.workspace)) this.dropPresence();
      if (this.workspace?.fs.ownershipLost) {
        this.fail("startup", error);
      } else if (workspaceBusy(error) || workspaceBusy(this.workspace?.fs.state.error)) {
        this.failure = "startup";
        this.storageError = WORKSPACE_BUSY_MESSAGE;
        this.serverState = { state: "down", text: "workspace open in another tab · press Reload" };
        this.changed();
      } else {
        this.persistentStartupFailed(error);
      }
      this.term?.write(`\x1b[31m${String(error)}\x1b[0m\r\n`);
    }).finally(() => {
      if (this.startup === pending) this.startup = undefined;
      if (this.provisionalBoot?.controller === controller) this.provisionalBoot = null;
    });
    this.startup = pending;
    this.provisionalBoot = { controller, promise: pending };
  }

  private persistentStartupFailed(error: unknown): void {
    this.failure = "storage";
    this.unreadable = !this.started && unreadableWorkspace(error, this.workspace?.fs.state);
    const action = this.canReloadStartup() ? "Retry reloads this page." : "Keep this page open and retry.";
    this.storageError = this.unreadable
      ? `This browser's saved copy of the workspace cannot be opened. Start fresh deletes it and opens the template again. ${errorText(error)}`
      : `Browser storage could not be opened or saved. Your workspace was kept. ${action} ${errorText(error)}`;
    if (!this.started || !this.server) {
      this.serverState = {
        state: "down",
        text: this.unreadable ? "saved workspace unreadable · press Start fresh" : "storage unavailable · press Retry",
      };
    }
    this.changed();
  }

  private async startPersistent(signal: AbortSignal): Promise<void> {
    const engine = this.wasm ? Promise.resolve() : this.loadEngine();
    this.setStatus("checking stored projects…");
    this.releasePresence ??= await holdWorkspacePresence(this.template, signal);
    if (this.disposed) {
      // Teardown ran while the lock was pending, and released nothing; release it here.
      this.dropPresence();
      signal.throwIfAborted();
      throw new Error("The sandbox closed while opening its workspace");
    }
    this.storage ??= await WorkspaceStorage.open({
      stored: () => storedWorkspaceNames(),
      openIdle: (name, sig) => openIdleWorkspace(name, sig),
    }, this.template, report => this.storageResult(report));
    stage("storage-open");
    // Creating a cold workspace writes its database. A full origin reclaims idle installs first;
    // nothing is mounted yet, so the create simply runs again.
    this.workspaceId ??= await this.storage.recovery.retry(() => templateWorkspace(this.template), async () => {});
    await this.storage.prepare();
    stage("storage-prepared");
    if (!this.workspace) {
      this.workspace = this.createWorkspaceRuntime();
      this.editorMounted = true;
      if (this.previews instanceof HostedPreviews) this.previews.attachRuntime(this.workspace.runtime);
      this.publishGlobalSandbox();
    }
    this.changed();
    await this.boot(signal, engine);
  }

  /** The catalog id a persistent runtime opens; startPersistent resolves it first. */
  private catalogWorkspace(): string {
    if (this.workspaceId === undefined) throw new Error("The template's workspace is not resolved yet");
    return this.workspaceId;
  }

  private storageResult(report: EvictionReport): void {
    this.storageNotice = report.kept.map(item => {
      const label = item.template === this.project.id ? this.project.label : item.template;
      const reason = item.error instanceof DOMException ? `${item.error.name}${item.error.message ? `: ${item.error.message}` : ""}` : errorText(item.error);
      return `${label}: ${reason}`;
    }).join("; ");
    if (this.storageNotice) this.storageNotice = `Some idle installs were kept. ${this.storageNotice}`;
    this.changed();
  }

  openTerminal(term: Terminal, node: HTMLElement, signal: AbortSignal): void {
    openTerminal(term, this.fit, node, signal);
    this.terminalOpened();
  }

  attachPreview(frame: HTMLIFrameElement): void {
    this.frame = frame;
  }

  /** Lists the project again for the file tree and file menu. Dotfiles stay hidden. */
  async refreshFiles(signal?: AbortSignal): Promise<void> {
    if (!this.workspace || this.disposed || signal?.aborted) return;
    if (this.deferListing()) return;
    try {
      await this.performRefreshFiles(signal);
    } catch (error) {
      if (!this.disposed && !signal?.aborted && (this.listingBlocked() || error instanceof ResetInProgressError)) {
        this.listingDeferred = true;
        if (!this.listingBlocked()) this.runDeferredListing(true);
        return;
      }
      throw error;
    }
  }

  private async performRefreshFiles(signal?: AbortSignal): Promise<void> {
    if (!this.workspace || this.disposed) return;
    const revision = ++this.filesRevision;
    const paths = await this.listProjectFiles(signal);
    if (revision !== this.filesRevision || signal?.aborted || this.disposed) return;
    this.files = paths;
    this.changed();
  }

  /** Flushes debounced edits before leaving; a failed save keeps this page open. */
  async navigate(param: "engine" | "template", value: string): Promise<void> {
    if (this.navigating || this.teardownRequested || this.disposed) return;
    this.navigating = true;
    this.editorInstance?.setNavigationLock(true);
    this.changed();
    try {
      await this.editorInstance?.flushAll();
      if (this.editorInstance?.hasUnsavedChanges()) {
        throw new Error("Save or resolve unsaved editor changes before switching engine or template.");
      }
      await this.teardown();
      const next = new URL(location.href);
      const fallback = param === "engine" ? DEFAULT_ENGINE : defaultTemplate.id;
      if (value === fallback) next.searchParams.delete(param);
      else next.searchParams.set(param, value);
      if (param === "engine") next.searchParams.delete("wasm");
      location.assign(next);
    } catch (error) {
      if (!this.teardownRequested && !this.disposed) {
        this.navigating = false;
        this.editorInstance?.setNavigationLock(false);
        this.changed();
      }
      throw error;
    }
  }

  restart(): void {
    if (this.failure === "storage") {
      this.retryStorageFailure();
      return;
    }
    if (this.failure) { location.reload(); return; }
    if (!this.started || this.resetting || this.localResetting) return;
    this.term?.write("\r\n");
    void this.startLocalDevServer().catch(this.report);
  }

  private retryStorageFailure(): void {
    if (this.startup || this.reopening || this.removalPending) return;
    // Start fresh disposed the page's runtime: only a new page opens a workspace again.
    if (this.unreadable || this.disposed) { location.reload(); return; }
    if (!this.started && this.workspace?.fs.state.status === "failed") {
      if (this.canReloadStartup()) location.reload();
      return;
    }
    if (!this.storageFaulted) { this.resumeAfterStorageFailure(true); return; }
    // The faulted mount refuses every write, so Retry reopens it before anything runs again;
    // a started sandbox's reopen launches the dev server itself.
    void this.reopenStorage().then(
      () => this.resumeAfterStorageFailure(false),
      (error: unknown) => this.setStatus(errorText(error), "error"),
    );
  }

  private resumeAfterStorageFailure(launchServer: boolean): void {
    this.failure = undefined;
    if (!this.started) this.serverState = { state: "starting", text: "starting…" };
    if (!this.started && this.persistent) this.launchPersistent();
    else if (!this.started) this.startWorkspace();
    else if (launchServer) void this.startLocalDevServer().catch(this.report);
    this.changed();
  }

  private canReloadStartup(): boolean {
    const workspace = this.workspace;
    const editor = this.editorInstance;
    return !this.started && !!workspace && workspace.fs.state.status === "failed"
      && (!editor || (editor.path === "" && !editor.hasPending && editor.view.state.doc.length === 0));
  }

  /** Deletes a workspace that cannot be opened, then reloads into a fresh one. */
  async startFresh(): Promise<void> {
    if (!this.unreadable || this.resetting) return;
    this.resetting = true;
    this.changed();
    const problem = await startFresh(() => this.teardown(), this.workspaceId);
    if (problem === undefined) return;
    this.storageError = problem.message;
    if (problem.removal) this.awaitRemoval(problem.removal);
    this.resetting = false;
    this.changed();
  }

  /**
   * The removal finishes once other tabs let go. Retry stays unavailable until then: a page that
   * opened a fresh workspace first would leave the old storage behind in WebKit.
   */
  private awaitRemoval(removal: Promise<void>): void {
    this.unreadable = false;
    this.removalPending = true;
    this.serverState = { state: "down", text: "old workspace removal pending · close its other tabs" };
    const settle = (error?: unknown) => {
      this.removalPending = false;
      this.storageError = removalSettledText(error, "Retry");
      this.serverState = { state: "down", text: "press Retry to open a fresh workspace" };
      this.changed();
    };
    removal.then(() => settle(), settle);
  }

  async reset(): Promise<void> {
    if (this.disposed || this.teardownRequested) return;
    if (!this.workspace || this.resetting || this.localResetting) return;
    this.localResetting = true;
    this.resetting = true;
    this.serverRevision++;
    this.stopDevServer("resetting the template");
    this.editorInstance?.suspendAutosaveForReset();
    this.changed();

    const deadline = performance.now() + STOP_WAIT_MS;
    const resetAbort = new AbortController();
    const timer = setTimeout(() => resetAbort.abort(new DOMException("Reset timed out", "AbortError")), STOP_WAIT_MS);
    try {
      // Wait for any already-stopped guest runs first without disposing the old runtime.
      if (this.stopping.size > 0) {
        await Promise.allSettled(Array.from(this.stopping, (s) => s.ended));
      }
      if (this.disposed || this.teardownRequested) return;
      // Pre-fetch & validate replacement template BEFORE disposing the old runtime.
      let files: TemplateSources;
      try {
        files = await fetchTemplateSources(this.project.file, { signal: resetAbort.signal });
      } catch (error) {
        this.localResetting = false;
        this.resetting = false;
        this.editorInstance?.resumeAfterReset();
        this.report(error);
        this.changed();
        return;
      }

      const retired = await this.retireRuntime({
        mode: "reopen",
        stopReason: "resetting the template",
        timeoutMs: Math.max(1, deadline - performance.now()),
      });
      if (!retired.ok) {
        this.localResetting = false;
        this.resetting = false;
        if (this.workspace && !this.workspace.runtime.disposed) {
          this.editorInstance?.resumeAfterReset();
        }
        this.report(new Error("Reset failed to retire runtime cleanly"));
        this.changed();
        return;
      }

      if (this.disposed || this.teardownRequested || !this.workspace) return;
      const ws = this.workspace;
      try {
        const replace = async () => {
          await ws.fs.mkdirp("/tmp");
          await writeTemplateSources(ws.fs, APP, files, true);
        };
        // A reset also drops source saved by an earlier eviction, so it is never restored over the template.
        await this.trackDurableWrite(() => this.guardStorage(() => this.storage ? this.storage.reset(replace) : replace()));
      } catch (error) {
        if (this.disposed || this.teardownRequested) return;
        this.editorInstance?.invalidatePendingLoads();
        this.editorInstance?.markAllOpenConflicted();
        this.localResetting = false;
        this.resetting = false;
        if (this.workspace && !this.workspace.runtime.disposed) {
          this.editorInstance?.resumeAfterReset();
          void this.performRefreshFiles().catch(() => {});
        }
        this.report(error);
        this.changed();
        return;
      }

      if (this.disposed || this.teardownRequested) return;
      this.editorInstance?.discard();
      this.localResetting = false;
      this.resetting = false;
      this.editorInstance?.resumeAfterReset();
      this.changed();
      await this.performRefreshFiles();
      const startFile = this.project.editorFile;
      const openTarget = (await ws.fs.lookup(abs(startFile))) ? startFile : ((await ws.fs.listFiles(APP)).map(rel)[0] ?? startFile);
      await this.editorInstance?.open(openTarget);
      if (this.wasm) void this.startLocalDevServer().catch(this.report);
    } finally {
      clearTimeout(timer);
    }
  }

  readonly report = (error: unknown): void => {
    if (isStorageFull(error)) {
      this.failure = "storage";
      this.storageError = `Browser storage could not be saved. Keep this page open and copy any unsaved text. ${errorText(error)}`;
    }
    if (!this.server) {
      this.serverState = {
        state: "down",
        text: this.failure === "storage" ? "storage unavailable · press Retry" : "startup failed · press Restart",
      };
    }
    this.setStatus(errorText(error), "error");
    this.term?.write(`\x1b[31m${String(error)}\x1b[0m\r\n`);
  };

  private changed(): void {
    this.runDeferredListing();
    this.dispatchEvent(new Event("change"));
  }

  private setStatus(text: string, kind: Status["kind"] = ""): void {
    performance.mark("bunwasm:status", { detail: text });
    this.message = { text, kind };
    this.changed();
  }

  private fail(failure: Failure, error: unknown): void {
    this.failure = failure;
    const lost = this.ownershipLostFlag || this.workspace?.fs.ownershipLost;
    if (lost) this.stopDevServer("this tab lost the workspace");
    if (!this.started || lost || !this.server) {
      this.serverState = {
        state: "down",
        text: lost
          ? "this tab lost the workspace · press Reload"
          : "startup failed · press Reload",
      };
    }
    this.setStatus(errorText(error), "error");
  }

  /** Who serves the running preview: this tab, on its engine. */
  get previewOwner(): string | undefined {
    if (this.serverState.state !== "up" || !this.server) return undefined;
    return previewOwnerText(ENGINES[this.engine].name);
  }

  private setServerState(state: NonNullable<ServerState["state"]>, text: string, url?: string): void {
    this.serverState = { state, text, url };
    if (url) this.previewLink = this.previews.linkFor(url);
    this.changed();
  }

  private async boot(signal: AbortSignal, engine = this.loadEngine()): Promise<void> {
    await this.terminalOpen;
    stage("terminal-open");
    signal.throwIfAborted();
    const ws = this.workspace;
    if (!ws) throw new Error("Workspace runtime not constructed");

    if (!this.server) this.setServerState("starting", "loading…");
    if (!globalThis.crossOriginIsolated) {
      this.setStatus("this page is not cross-origin isolated: the dev server can't serve previews", "error");
    }

    await this.guardStorage(() => ws.fs.mkdirp("/tmp"));
    await this.guardStorage(() => clearEarlyStaging(ws.fs));
    stage("filesystem-open");
    await Promise.all([
      this.guardStorage(() => this.initializeWorkspace(ws, signal)).then(() => stage("workspace-ready")),
      engine,
    ]);
    this.storageError = "";
    if (this.resetting || this.disposed || signal.aborted) return;
    this.startWorkspaceWatcher(ws);
    await this.performRefreshFiles(signal);
    const startFile = this.project.editorFile;
    await this.editorInstance!.open(
      (await ws.fs.lookup(abs(startFile))) ? startFile : ((await ws.fs.listFiles(APP)).map(rel)[0] ?? startFile),
      signal,
    );
    stage("editor-open");
    this.workspaceInitialized = true;
    if (!this.failure) this.started = true;
    this.startup = undefined;
    this.changed();
    if (!this.wasm) return;
    this.setStatus(`starting the dev server on ${ENGINES[this.engine].name}…`);
    await this.startLocalDevServer();
  }

  private disposeWorkspaceBundle(target: WorkspaceRuntime, options: { rollbackFailed: boolean }): Promise<void> {
    this.intentionallyDisposedRuntimes.add(target.runtime);
    const p0 = runCleanup(() => { target.sharedObjects.close(); });
    const p1 = runCleanup(() => target.runtime.dispose());
    const p2 = runCleanup(() => target.browserPrograms.dispose());
    const bundle = Promise.allSettled([p0, p1, p2]).then(async (results) => {
      const errs = results
        .filter((r): r is PromiseRejectedResult => r.status === "rejected")
        .map((r) => r.reason);
      if (errs.length > 0) {
        throw errs.length === 1 ? errs[0] : new AggregateError(errs, "Runtime disposal failed");
      }
      if (options.rollbackFailed || this.terminalDisposalFailures.length > 0) {
        this.runtimeRetiredCleanly = false;
        return;
      }
      if (this.workspace === null && this.provisionalReopen === null && this.terminalDisposalFailures.length === 0) {
        this.runtimeRetiredCleanly = true;
      }
    });
    return this.trackUnsettled(bundle);
  }

  private async drainPendingActivities(
    options: RetireOptions,
    deadline: number,
  ): Promise<{ ok: true; cleanupFailed: boolean } | { ok: false; result: RetireResult }> {
    const pendingDrain = Promise.allSettled(Array.from(this.localStartupPhases, (p) => p.done).concat(Array.from(this.admittedPageWrites)));
    const drainRes = await withDeadline(pendingDrain, deadline);
    if (drainRes.timedOut) return { ok: false, result: { ok: false, reason: "pending-settlement", pending: pendingDrain } };

    if (options.mode === "reopen") {
      const pendingReads = Promise.allSettled(Array.from(this.admittedPageReads));
      const readRes = await withDeadline(pendingReads, deadline);
      if (readRes.timedOut) return { ok: false, result: { ok: false, reason: "pending-settlement", pending: pendingReads } };
    }

    const pendingProvisions = Promise.allSettled(Array.from(this.uncommittedProvisions, (p) => p.settled));
    const provRes = await withDeadline(pendingProvisions, deadline);
    if (provRes.timedOut) return { ok: false, result: { ok: false, reason: "pending-settlement", pending: pendingProvisions } };

    if (!this.hasRollbackFailure()) return { ok: true, cleanupFailed: false };
    if (options.mode === "reopen") return { ok: false, result: { ok: false, reason: "other" } };
    return { ok: true, cleanupFailed: true };
  }

  private async settleTeardownHostedPreviews(deadline: number): Promise<RetireResult | null> {
    if (
      !(this.previews instanceof HostedPreviews) ||
      this.previews.hasActiveConsumer() ||
      this.unsettledDisposals.size > 0 ||
      this.terminalDisposalFailures.length > 0
    ) {
      return null;
    }
    const prevRes = await withDeadline(this.trackUnsettled(this.previews.dispose()), deadline);
    if (!prevRes.timedOut) return null;
    return { ok: false, reason: "pending-settlement", pending: Promise.allSettled(Array.from(this.unsettledDisposals)) };
  }

  private async drainUnsettledDisposals(deadline: number): Promise<RetireResult | null> {
    if (this.unsettledDisposals.size === 0) return null;
    const res = await withDeadline(Promise.allSettled(Array.from(this.unsettledDisposals)), deadline);
    if (res.timedOut || this.unsettledDisposals.size > 0) {
      return { ok: false, reason: "pending-settlement", pending: Promise.allSettled(Array.from(this.unsettledDisposals)) };
    }
    return null;
  }

  private pendingDisposals(): RetireResult {
    return { ok: false, reason: "pending-settlement", pending: Promise.allSettled(Array.from(this.unsettledDisposals)) };
  }

  /** Teardown with no workspace left: settle a stale reopen and earlier disposals, then report. */
  private async finishWithoutWorkspace(options: RetireOptions, cleanupFailed: boolean, deadline: number): Promise<RetireResult | null> {
    if (this.provisionalReopen !== null) {
      const stale = this.provisionalReopen;
      this.provisionalReopen = null;
      const staleRes = await withDeadline(this.disposeWorkspaceBundle(stale, { rollbackFailed: false }), deadline);
      if (staleRes.timedOut) return this.pendingDisposals();
    }
    if (options.mode === "reopen") return null;
    const pending = await this.drainUnsettledDisposals(deadline) ?? await this.settleTeardownHostedPreviews(deadline);
    if (pending) return pending;
    const ok = !cleanupFailed && this.runtimeRetiredCleanly && this.terminalDisposalFailures.length === 0 && this.provisionalReopen === null;
    return ok ? { ok: true } : { ok: false, reason: "other" };
  }

  private async disposeCurrentOrStaleWorkspace(
    options: RetireOptions,
    cleanupFailed: boolean,
    deadline: number,
  ): Promise<{ done: true; result: RetireResult; disposalStarted: boolean } | { done: false; disposalStarted: boolean }> {
    if (this.workspace === null) {
      const result = await this.finishWithoutWorkspace(options, cleanupFailed, deadline);
      return result ? { done: true, result, disposalStarted: false } : { done: false, disposalStarted: false };
    }
    if (options.mode === "reopen" && (this.teardownRequested || this.disposed)) {
      return { done: true, result: { ok: false, reason: "other" }, disposalStarted: false };
    }
    const retiring = this.workspace;
    this.workspace = null;
    this.runtimeRetiredCleanly = false;
    this.editorInstance?.invalidatePendingLoads();
    const dispRes = await withDeadline(this.disposeWorkspaceBundle(retiring, { rollbackFailed: cleanupFailed }), deadline);
    if (dispRes.timedOut) return { done: true, result: this.pendingDisposals(), disposalStarted: true };
    if (dispRes.rejected) return { done: true, result: { ok: false, reason: "other" }, disposalStarted: true };
    if (options.mode === "reopen") {
      if (this.teardownRequested || this.disposed) return { done: true, result: { ok: false, reason: "other" }, disposalStarted: true };
      return { done: false, disposalStarted: true };
    }
    const pending = await this.settleTeardownHostedPreviews(deadline) ?? await this.drainUnsettledDisposals(deadline);
    if (pending) return { done: true, result: pending, disposalStarted: true };
    const ok = !cleanupFailed && this.runtimeRetiredCleanly && this.terminalDisposalFailures.length === 0;
    return { done: true, result: ok ? { ok: true } : { ok: false, reason: "other" }, disposalStarted: true };
  }

  private async openProvisionalWorkspace(deadline: number): Promise<RetireResult> {
    if (this.terminalDisposalFailures.length > 0) return { ok: false, reason: "other" };
    const unsettled = await this.drainUnsettledDisposals(deadline);
    if (unsettled) return unsettled;
    if (this.teardownRequested || this.disposed || this.terminalDisposalFailures.length > 0 || this.provisionalReopen !== null) {
      return { ok: false, reason: "other" };
    }

    let provisional: WorkspaceRuntime;
    try {
      provisional = this.createWorkspaceRuntime();
    } catch {
      return { ok: false, reason: "other" };
    }
    this.provisionalReopen = provisional;

    const setupRes = await withDeadline(provisional.fs.ready(), deadline);
    if (setupRes.timedOut || setupRes.rejected || !this.isWorkspaceUsable(provisional) || this.teardownRequested || this.disposed) {
      this.provisionalReopen = null;
      this.disposeWorkspaceBundle(provisional, { rollbackFailed: false });
      return { ok: false, reason: "other" };
    }

    this.workspace = provisional;
    this.editorMounted = true;
    this.provisionalReopen = null;
    this.runtimeRetiredCleanly = false;
    if (this.previews instanceof HostedPreviews) this.previews.attachRuntime(provisional.runtime);
    this.startWorkspaceWatcher(provisional);
    return { ok: true };
  }

  private restoreWatchIfUnretired(initialWorkspace: WorkspaceRuntime | null, watchAborted: boolean, disposalStarted: boolean, adoptedFresh: boolean): void {
    if (
      !watchAborted ||
      disposalStarted ||
      adoptedFresh ||
      this.disposed ||
      this.teardownRequested ||
      initialWorkspace === null ||
      this.workspace !== initialWorkspace ||
      initialWorkspace.runtime.disposed
    ) {
      return;
    }
    this.startWorkspaceWatcher(initialWorkspace);
    void this.handleWatchReconcile("ui-reconcile");
  }

  /** Serialized, bounded runtime retirement, then for a reopen a fresh runtime on the same workspace. */
  async retireRuntime(options: RetireOptions): Promise<RetireResult> {
    const deadline = performance.now() + options.timeoutMs;
    if (options.mode === "teardown") this.teardownRequested = true;

    while (this.lifecycleTransition) {
      const previous = this.lifecycleTransition;
      const waited = await withDeadline(previous.catch(() => {}), deadline);
      if (waited.timedOut) return { ok: false, reason: "pending-settlement", pending: previous.catch(() => {}) };
    }

    let releaseSlot!: () => void;
    const slotPromise = new Promise<void>((res) => { releaseSlot = res; });
    this.lifecycleTransition = slotPromise;

    try {
      if (options.mode === "reopen" && (this.teardownRequested || this.disposed)) return { ok: false, reason: "other" };

      const initialWorkspace = this.workspace;
      let watchAborted = false;
      let disposalStarted = false;
      let adoptedFreshWorkspace = false;
      let resolveRecycling!: () => void;
      const recyclingPromise = new Promise<void>((res) => { resolveRecycling = res; });
      this.runtimeRecycling = { promise: recyclingPromise, resolve: resolveRecycling };

      try {
        this.serverRevision++;
        if (this.workspace) this.workspace.launchInvalidated = true;
        this.stopDevServer(options.stopReason);
        this.server = null;
        if (this.watch) {
          void this.stopWatch(this.watch);
          watchAborted = true;
        }
        for (const phase of this.localStartupPhases) phase.controller.abort();
        for (const prov of this.uncommittedProvisions) prov.controller.abort();

        if (this.watchDisposals.size > 0) {
          await withDeadline(Promise.allSettled(Array.from(this.watchDisposals)), deadline);
        }

        const drained = await this.drainPendingActivities(options, deadline);
        if (!drained.ok) return drained.result;

        const disposed = await this.disposeCurrentOrStaleWorkspace(options, drained.cleanupFailed, deadline);
        disposalStarted = disposed.disposalStarted;
        if (disposed.done) return disposed.result;

        const opened = await this.openProvisionalWorkspace(deadline);
        if (opened.ok) adoptedFreshWorkspace = true;
        return opened;
      } finally {
        const rec = this.runtimeRecycling;
        this.runtimeRecycling = null;
        rec?.resolve();
        if (options.mode === "reopen") {
          this.restoreWatchIfUnretired(initialWorkspace, watchAborted, disposalStarted, adoptedFreshWorkspace);
        }
      }
    } finally {
      if (this.lifecycleTransition === slotPromise) this.lifecycleTransition = null;
      releaseSlot();
      // Listings that waited for a usable workspace run once retirement leaves one.
      this.runDeferredListing();
    }
  }

  private withLocalLaunchPhase<T>(revision: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    if (revision !== this.serverRevision || this.localResetting || this.disposed) {
      return Promise.resolve(undefined);
    }
    const controller = new AbortController();
    let resolveDone!: () => void;
    const done = new Promise<void>((res) => { resolveDone = res; });
    const entry = { controller, done };
    this.localStartupPhases.add(entry);
    return (async () => {
      try {
        if (revision !== this.serverRevision || this.localResetting || this.disposed || controller.signal.aborted) {
          return undefined;
        }
        return await fn(controller.signal);
      } catch (error) {
        if (controller.signal.aborted || revision !== this.serverRevision || this.localResetting || this.disposed) {
          return undefined;
        }
        throw error;
      } finally {
        this.localStartupPhases.delete(entry);
        resolveDone();
      }
    })();
  }

  private async startLocalDevServer(): Promise<void> {
    if (this.localResetting || this.disposed) return;
    this.stopDevServer("restarting");
    const revision = this.serverRevision;
    const ws = this.workspace;
    if (!this.wasm || !ws) return;
    const { runtime, fs, browserPrograms } = ws;
    const term = this.termInstance!;
    const editor = this.editorInstance!;

    if (this.stopping.size) {
      const ended = await Promise.all(Array.from(this.stopping, (run) => run.ended));
      if (revision !== this.serverRevision || this.localResetting || this.disposed) return;
      if (ended.includes(false)) term.write(`\x1b[33mThe previous dev server did not stop within ${STOP_WAIT_MS / 1000} s; starting anyway.\x1b[0m\r\n`);
    }

    const prepared = await this.withLocalLaunchPhase(revision, async (sig) => {
      await editor.flushAll(sig);
      if (revision !== this.serverRevision || this.localResetting || sig.aborted) return undefined;
      const visibleStart = this.firstStart ? 0 : performance.now();
      this.firstStart = false;
      this.setStatus("waiting for module service worker…");
      const programsInstalled = this.launchStorage(() => fs.flush())
        .then(() => {
          stage("flushed");
          return this.launchStorage(() => raceAbort(browserPrograms.ready(), sig));
        })
        .then((value) => { stage("programs-ready"); return value; });
      const [scoped, programs] = await Promise.all([
        raceAbort(ws.moduleScope, sig).then((value) => { stage("module-scope-ready"); return value; }),
        programsInstalled,
        raceAbort(runtime.processes(), sig).then(() => stage("processes-ready")),
      ]);
      if (revision !== this.serverRevision || this.localResetting || sig.aborted) return undefined;
      return { visibleStart, scoped, programs };
    });
    if (!prepared || !this.wasm || revision !== this.serverRevision || this.localResetting) return;

    const env = this.buildDevEnv(prepared.programs.path, term);
    const options = { engine: this.engine, profile: this.profile, module: this.wasm.module, env, runtime, moduleScope: prepared.scoped, network: this.network };
    try {
      const result = await this.launchStorage(async () => {
        if (revision !== this.serverRevision || this.localResetting || this.disposed) return undefined;
        return this.command("install", options, prepared.visibleStart, revision, true);
      }).catch((error: unknown) => {
        // A storage reopen stopped this launch and starts the dev server again.
        if (revision !== this.serverRevision) return undefined;
        throw error;
      });
      if (!result || result.code !== 0 || result.error || revision !== this.serverRevision || this.localResetting) return;

      const flushed = await this.withLocalLaunchPhase(revision, async (sig) => {
        await this.launchStorage(() => fs.flush());
        if (revision !== this.serverRevision || this.localResetting || sig.aborted) return false;
        this.storageError = "";
        return true;
      });
      if (!flushed || revision !== this.serverRevision || this.localResetting) return;
      await this.command("dev", options, prepared.visibleStart, revision);
    } finally {
      this.clearDevHandoff(revision);
    }
  }

  private buildDevEnv(programsPath: string, term: Terminal): Record<string, string> {
    return {
      HOME,
      PWD: APP,
      USER: "user",
      PATH: programsPath,
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      COLUMNS: String(term.cols),
      LINES: String(term.rows),
      TMPDIR: "/tmp",
      PORT: String(PORT),
      ...PAGE_INSTALL_ENV,
      BUN_WASM_STARTUP: "1",
      CI: "true",
      ...previewHostEnv(this.previewOrigins),
    };
  }

  private async command(
    script: "install" | "dev",
    options: Omit<RunOptions, "args">,
    visibleStart: number,
    revision: number,
    handoffToDev = false,
  ): Promise<RunResult | undefined> {
    const { startRun } = await import("../../web/src/runner");
    stage(`${script}-start`);
    if (revision !== this.serverRevision || this.disposed) return;
    const term = this.termInstance!;
    const args = script === "install" ? ["install"] : ["run", "dev"];
    const message = script === "install" ? "installing dependencies…" : "starting dev server…";
    this.setStatus(message);
    this.setServerState("starting", message);
    term.write(`\x1b[2m$\x1b[0m bun ${args.join(" ")} \x1b[2m(${ENGINES[this.engine].name})\x1b[0m\r\n`);
    this.serverTiming = { started: performance.now(), visibleStart };
    let diagnostic = "";
    let storageFailed = false;
    const output = new StartupOutput(text => {
      diagnostic = (diagnostic + text).slice(-8192);
      storageFailed ||= isStorageFull(diagnostic);
      term.write(text);
    }, startupRecord);
    const hooks: RunHooks = { stdout: data => output.write(data), stderr: data => output.write(data) };
    const listenerRevision = this.listenerRevision;
    const current = startRun({ ...options, args }, hooks);
    this.run = current;
    this.runScript = script;
    this.runListenerRevision = listenerRevision;
    if (script === "dev" && this.devHandoffRevision === revision) {
      this.devHandoffRevision = null;
      this.runDeferredListing();
    }
    const result = await current.done;
    stage(`${script}-done`);
    output.flush();
    if (result.error) term.write(`\x1b[31m${result.error}\x1b[0m\r\n`);
    if (this.run !== current) {
      // Say why the run ended, so a restart is never silent.
      const reason = this.stopReasons.get(current) ?? "replaced by a newer run";
      if (!this.disposed && !this.teardownRequested) term.write(`\x1b[2m[${script} stopped: ${reason}]\x1b[0m\r\n`);
      if (this.run === null) this.runDeferredListing();
      return;
    }
    this.run = null;
    this.runScript = null;
    if (script === "install" && (storageFailed || isStorageFull(result.error))) {
      this.runDeferredListing();
      throw new Error("Dependency installation ran out of storage", { cause: `ENOSPC\n${result.error ?? ""}\n${diagnostic}` });
    }
    if (script === "install" && result.code === 0 && !result.error) {
      if (handoffToDev && revision === this.serverRevision) {
        this.devHandoffRevision = revision;
      } else {
        this.runDeferredListing();
      }
      return result;
    }
    this.runDeferredListing();
    const missingServer = script === "dev" && this.listenerRevision === listenerRevision;
    if (missingServer) {
      const text = `Dev server stopped before it was ready (exit ${result.code}). Check the terminal output, then press Restart.`;
      this.setStatus(text, "error");
      if (result.code === 0 && !result.error) term.write(`\x1b[31m${text}\x1b[0m\r\n`);
    }
    if (!missingServer || result.code !== 0 || result.error) term.write(`\x1b[2m[${script} exited with code ${result.code}]\x1b[0m\r\n`);
    const downText = missingServer ? "dev server failed to start · press Restart" : `${script} stopped (exit ${result.code}) · press Restart`;
    this.setServerState("down", downText);
    return result;
  }

  /**
   * Runs a storage operation. A full disk faults the mount until it is reopened, so a refused
   * operation is never retried on it: the fault is recorded, idle installs are reclaimed, and the
   * error is thrown for the page to show. Retry reopens the mount first.
   */
  private async guardStorage<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      await this.storageRefused(error);
      throw error;
    }
  }

  /** Records a full-disk fault and reclaims once; resolves whether the reclaim freed space. */
  private storageRefused(error: unknown): Promise<boolean> {
    if (!this.storage || !isStorageFull(error)) return Promise.resolve(false);
    this.storageFaulted = true;
    return this.storage.recovery.recover(error).catch(() => false);
  }

  /**
   * A dev-server launch step. When it filled the disk and the reclaim freed space, the mount is
   * reopened at once: the reopen stops this launch, whose error is then dropped, and launches the
   * dev server again. Otherwise the error stands and the page offers Retry.
   */
  private async launchStorage<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (await this.storageRefused(error) && this.started) void this.reopenStorage().catch(() => this.report(error));
      throw error;
    }
  }

  /**
   * Reopens a mount a full disk faulted, on a fresh runtime for the same workspace. Concurrent
   * callers share one reopen. A started sandbox then launches its dev server again, which saves
   * the editor's pending text first.
   */
  private reopenStorage(): Promise<void> {
    if (!this.storageFaulted) return Promise.resolve();
    // Invalidate the running launch now, so its errors are dropped even if retirement waits.
    if (!this.reopening) this.serverRevision++;
    this.reopening ??= this.retireRuntime({ mode: "reopen", stopReason: "reopening browser storage", timeoutMs: STOP_WAIT_MS })
      .then((result) => {
        if (!result.ok) throw new Error("Browser storage could not be reopened. Reload the page.");
        this.storageFaulted = false;
        if (this.started) void this.startLocalDevServer().catch(this.report);
      })
      .finally(() => { this.reopening = undefined; });
    return this.reopening;
  }

  /** Seeds the template; a persistent workspace first restores source saved when it was evicted. */
  private initializeWorkspace(ws: WorkspaceRuntime, signal: AbortSignal): Promise<void> {
    const seed = async () => { await loadTemplate(ws.fs, APP, this.project.file, false, { signal }); };
    return this.storage ? this.storage.initialize(ws.fs, ws.runtime.mounts, seed, { signal }) : seed();
  }

  private loadEngine(): Promise<void> {
    if (this.wasm) return Promise.resolve();
    return this.engineLoading ??= this.downloadEngine().finally(() => { this.engineLoading = undefined; });
  }

  private async downloadEngine(): Promise<void> {
    try {
      this.wasm = await loadEngineProgram(this.engine, this.profile, (text) => this.setStatus(text), this.params.get("wasm") ?? undefined);
      stage("engine-ready");
    } catch (err) {
      const missing = err instanceof WasmMissing;
      this.setStatus(missing ? `${ENGINES[this.engine].wasm} is not in this build` : `could not load bun.wasm: ${String(err)}`, "error");
      this.setServerState("down", "no engine");
    }
  }

  private stopDevServer(reason: string): void {
    this.serverRevision++;
    const current = this.run;
    const hadHandoff = this.devHandoffRevision !== null;
    this.run = null;
    this.runScript = null;
    this.devHandoffRevision = null;
    this.server = null;
    if (!current) {
      if (hadHandoff) this.runDeferredListing();
      return;
    }
    this.stopReasons.set(current, reason);
    current.kill(9);
    const stopping = stoppingRun(current.done, STOP_WAIT_MS);
    this.stopping.add(stopping);
    void stopping.ended.then(() => { this.stopping.delete(stopping); });
  }

  private isLivePreviewTarget(target: Server): boolean {
    return (
      this.server === target &&
      !this.disposed &&
      !this.workspace?.fs.ownershipLost &&
      target.token !== undefined &&
      this.previews.hasListener(target.port, target.token)
    );
  }

  private publishPreviewDown(target: Server, state: PreviewState): void {
    if (!this.isLivePreviewTarget(target)) return;
    const text = `previews need a service worker (${state} here)`;
    this.setServerState("down", text);
  }

  private publishPreviewUp(target: Server, visibleStart: number): void {
    if (!this.isLivePreviewTarget(target)) return;
    const url = this.previews.url(target.port, "/");
    this.setServerState("up", `localhost:${target.port}/`, url);
    this.navigatePreviewFrame(target, url, visibleStart);
  }

  private async showPreview(target: Server, visibleStart: number): Promise<void> {
    if (!target.token) return;
    while (true) {
      const state = await this.previews.waitUntilRegistered(target.port, target.token);
      if (!this.isLivePreviewTarget(target)) return;
      if (state !== "ready") {
        this.publishPreviewDown(target, state);
        return;
      }
      if (!this.previews.isListenerReady(target.port, target.token)) continue;
      this.publishPreviewUp(target, visibleStart);
      return;
    }
  }

  private navigatePreviewFrame(target: Server, url: string, visibleStart: number): void {
    this.setStatus("loading preview…");
    const previewStarted = performance.now();
    const { frame } = this;
    if (!frame) return;
    let previous: Document | null = null;
    // A frame that shows another origin has no document to compare with, and WebKit reports the attempt as an error.
    const showsOtherOrigin = Boolean(frame.src) && new URL(frame.src, location.href).origin !== new URL(location.href).origin;
    if (!showsOtherOrigin) {
      try { previous = frame.contentDocument; } catch { previous = null; }
    }
    const requested = new URL(url, location.href);
    const requestedHref = requested.href;
    const crossOrigin = requested.origin !== location.origin;
    const navigation: PreviewNavigation = this.preview = { server: target, frame, url: requestedHref, loaded: null };
    let errorRetries = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const isTransientPreviewError = (doc: Document): boolean => {
      if (!doc.contentType.startsWith("text/plain")) return false;
      const body = doc.body?.textContent ?? "";
      return body.startsWith("No bun.wasm server is listening on port ") || body.startsWith("bun.wasm server error:");
    };
    const isUnusablePreviewError = (doc: Document): boolean =>
      doc.contentType.startsWith("text/plain") && (doc.body?.textContent ?? "").startsWith("bun.wasm server sent an unusable response (");
    const markReady = (document: Document | null, loadedUrl: string) => {
      clearTimeout(retryTimer);
      frame.removeEventListener("load", loaded);
      navigation.loaded = { document, url: loadedUrl };
      measureStartup("preview", previewStarted);
      this.setStatus(`dev server ready in ${((performance.now() - visibleStart) / 1000).toFixed(1)} s · ${ENGINES[this.engine].name} · ${mb(this.wasm?.size ?? 0)}`, "ok");
    };
    const retryTransientPreview = (document: Document | null) => {
      if (errorRetries < 4) {
        previous = document ?? previous;
        const delay = 250 * ++errorRetries;
        clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
          if (this.preview !== navigation || this.server !== target || this.frame !== frame || this.workspace?.fs.ownershipLost) return;
          frame.src = requestedHref;
        }, delay);
        return;
      }
      clearTimeout(retryTimer);
      frame.removeEventListener("load", loaded);
      this.setStatus("preview failed to load · press Restart", "error");
    };
    const loaded = (event: Event) => {
      if (this.preview !== navigation || this.server !== target || this.frame !== frame || this.workspace?.fs.ownershipLost) {
        clearTimeout(retryTimer);
        frame.removeEventListener("load", loaded);
        return;
      }
      if (!event.isTrusted || frame.src !== requestedHref) return;
      let document: Document | null;
      try { document = frame.contentDocument; } catch { document = null; }
      if (crossOrigin && !document) {
        markReady(null, requestedHref);
        return;
      }
      if (!document || document === previous || document.readyState !== "complete") return;
      const final = new URL(document.URL);
      const isExpiredLoading = final.origin === requested.origin
        && final.pathname.includes("/__preview/.loading/")
        && (document.body?.textContent ?? "").includes("Preview request is no longer available.");
      if (isExpiredLoading) {
        retryTransientPreview(document);
        return;
      }
      if (final.origin !== requested.origin || !final.pathname.startsWith(requested.pathname)) return;
      if (isUnusablePreviewError(document)) {
        clearTimeout(retryTimer);
        frame.removeEventListener("load", loaded);
        this.setStatus("preview failed · server sent an unusable response", "error");
        return;
      }
      if (isTransientPreviewError(document)) {
        retryTransientPreview(document);
        return;
      }
      markReady(document, final.href);
    };
    this.stopFrameReports?.();
    this.stopFrameReports = undefined;
    if (crossOrigin && this.previews instanceof RootPreviews) {
      this.stopFrameReports = this.watchPreviewOrigin(navigation, target, markReady, retryTransientPreview);
      frame.src = requestedHref;
      return;
    }
    frame.addEventListener("load", loaded);
    frame.src = requestedHref;
  }

  /**
   * A cross-origin frame's `load` event fires for error pages too and shows nothing of the
   * document, so a preview origin's document reports for itself (preview-origin/page-shim.ts).
   */
  private watchPreviewOrigin(
    navigation: PreviewNavigation,
    target: Server,
    markReady: (document: Document | null, url: string) => void,
    retry: (document: Document | null) => void,
  ): () => void {
    if (!(this.previews instanceof RootPreviews)) return () => {};
    const current = () => this.preview === navigation && this.server === target && this.frame === navigation.frame && !this.workspace?.fs.ownershipLost;
    const stop = this.previews.watchFrame(navigation.frame, {
      // A document without the shim (plain text, a page whose policy keeps the shim out) gives no address.
      loaded: (href) => {
        if (!current()) { stop(); return; }
        if (!navigation.loaded) { markReady(null, href ?? navigation.url); return; }
        if (href) navigation.loaded = { document: null, url: href };
      },
      failed: (transient) => {
        if (!current()) { stop(); return; }
        if (transient) { retry(null); return; }
        this.setStatus("preview failed to load · press Restart", "error");
      },
    });
    return stop;
  }

  private async save(path: string, text: string, revision: number): Promise<void> {
    const write = () => this.withAdmittedPageOp(async (ws) => {
      await ws.fs.writeFile(abs(path), text);
      await ws.fs.flush(abs(path));
    }, { write: true }).catch((error: unknown) => {
      if (this.storage && isStorageFull(error)) this.storageFaulted = true;
      throw error;
    });
    try {
      // The reopen runs outside the admitted write: retiring the runtime drains admitted writes.
      await (this.storage ? this.storage.recovery.retry(write, () => this.reopenStorage()) : write());
    } catch (error) {
      this.report(error);
      throw error;
    }
    if (this.editorInstance?.settle(revision, { text: "saved", kind: "ok" })) {
      const wasStorageFailure = this.storageError !== "" || this.failure === "storage";
      this.storageError = "";
      if (this.failure === "storage") this.failure = undefined;
      if (wasStorageFailure) this.changed();
    }
  }

  teardown(): Promise<void> {
    if (this.teardownPromise) return this.teardownPromise;
    this.teardownPromise = this.runTeardown();
    return this.teardownPromise;
  }

  private async runTeardown(): Promise<void> {
    const teardownDeadline = performance.now() + STOP_WAIT_MS;
    this.disposed = true;
    this.teardownRequested = true;
    this.serverRevision++;
    if (this.refreshFilesThrottleTimer !== null) {
      clearTimeout(this.refreshFilesThrottleTimer);
      this.refreshFilesThrottleTimer = null;
    }
    this.disposePreviewRecovery?.();
    this.disposePreviewRecovery = undefined;
    this.stopFrameReports?.();
    this.stopFrameReports = undefined;
    for (const phase of this.localStartupPhases) phase.controller.abort();
    void this.stopWatch(this.watch);
    this.provisionalBoot?.controller.abort();

    if (this.previews instanceof HostedPreviews) {
      this.previews.revoke();
    } else {
      void this.previews.dispose();
    }
    try { await this.retireForTeardown(teardownDeadline); } finally {
      this.storage?.close();
      this.storage = undefined;
      this.dropPresence();
    }
  }

  private dropPresence(): void {
    this.releasePresence?.();
    this.releasePresence = undefined;
  }

  /** Retires the runtime; whatever outlives the deadline retires it again once it settles. */
  private async retireForTeardown(deadline: number): Promise<void> {
    const retireResult = await this.retireRuntime({
      mode: "teardown",
      stopReason: "the tab is closing",
      timeoutMs: Math.max(1, deadline - performance.now()),
    });
    const bootPromise = this.provisionalBoot?.promise ?? null;
    const bootJoinRes = await withDeadline(bootPromise ?? Promise.resolve(), deadline);
    const pending: Promise<unknown>[] = [];
    if (!retireResult.ok && retireResult.reason === "pending-settlement") pending.push(retireResult.pending);
    if (bootJoinRes.timedOut && bootPromise) pending.push(bootPromise.catch(() => {}));
    if (this.unsettledDisposals.size > 0) pending.push(Promise.allSettled(Array.from(this.unsettledDisposals)));
    if (pending.length === 0) return;
    this.teardownContinuation ??= Promise.allSettled(pending).then(() => {
      this.teardownContinuation = null;
      return this.retireForTeardown(performance.now() + STOP_WAIT_MS);
    });
  }
}

interface StoppingRun {
  readonly ended: Promise<boolean>;
}

function stoppingRun(done: Promise<unknown>, ms: number): StoppingRun {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<boolean>((resolve) => { timer = setTimeout(resolve, ms, false); });
  const settled = done.then(() => true, () => true);
  void settled.then(() => clearTimeout(timer));
  return { ended: Promise.race([settled, expired]) };
}

const stage = (name: string) => { performance.mark(`bunwasm:stage:${name}`); };
const rel = (path: string) => path.slice(APP.length + 1);
const abs = (relPath: string) => `${APP}/${relPath}`;

function createTerminal(): Terminal {
  return new Terminal({
    convertEol: true,
    disableStdin: true,
    cursorBlink: false,
    fontFamily: 'ui-monospace, "SF Mono", Menlo, "Cascadia Mono", Consolas, monospace',
    fontSize: typeof window !== "undefined" && window.matchMedia("(max-width: 800px)").matches ? 11 : 13,
    scrollback: 5000,
    theme: { background: "#14151a", foreground: "#e6e6e6", cursor: "#14151a", selectionBackground: "#3a3d4a" },
  });
}

function startupRecord(line: string): boolean {
  let event: unknown;
  try { event = JSON.parse(line); } catch { return false; }
  if (!event || typeof event !== "object" || !("phase" in event) || !("duration" in event)) return false;
  if (typeof event.phase !== "string" || typeof event.duration !== "number") return false;
  measureStartup(event.phase, performance.now() - event.duration);
  return true;
}
