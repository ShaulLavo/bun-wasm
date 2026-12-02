import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EditorState } from "@codemirror/state";
import * as stateModule from "@codemirror/state";
import * as viewModule from "@codemirror/view";
import { CommandStdioError, UNSAVED_CHANGES_LOST, VfsError, WORKSPACE_TAKEN_OVER, declareModuleMemory, pages, type FilesystemWatchHandle, type FilesystemWatchOptions, type Runtime, type RuntimeOptions } from "waffle";
import { MemoryBackend } from "waffle/adapter/host";
import { FilesystemService } from "waffle/adapter/host";
import { createFilesystemConnection, FilesystemError } from "waffle/adapter/host";
import { getVfsDescriptor } from "../src/shared-fs";
import * as engineLoader from "../src/engine-loader";
import { profileAsset } from "../src/program-profile";
import { appendCustomSection } from "../../src/engine-kind";
import type { Playground } from "../src/playground/playground";
import type { Sandbox } from "../../sandbox/src/sandbox";
import type { RunHooks, RunOptions, RunResult } from "../src/runner";
import { StorageRecovery } from "../../sandbox/src/workspace-policy";

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

class View {
  state: EditorState;
  constructor(options: { state?: EditorState } = {}) { this.state = options.state ?? EditorState.create(); }
  setState(state: EditorState) { this.state = state; }
  dispatch(spec: Parameters<EditorState["update"]>[0]) {
    const transaction = this.state.update(spec);
    this.state = transaction.state;
    for (const listener of this.state.facet(viewModule.EditorView.updateListener)) listener({ docChanged: transaction.docChanged } as Parameters<typeof listener>[0]);
  }
  focus() {}
}
Object.setPrototypeOf(View, viewModule.EditorView);

function unsupported(): never { throw new Error("Unexpected filesystem boundary call"); }

export function filesystemFixture() {
  const files = new Map<string, string>();
  const directories = new Set<string>();
  const reads = new Map<string, ReturnType<typeof deferred<Uint8Array | undefined>>>();
  const writes: { path: string; text: string; done: ReturnType<typeof deferred<void>> }[] = [];
  const checkpoints: ReturnType<typeof deferred<void>>[] = [];
  const services: FilesystemService[] = [];
  const ports: MessagePort[] = [];
  const control = { holdWrites: false, checkpoints: 0, beforeWrite: undefined as ((path: string) => void) | undefined };
  const watchers = new Set<{ path: string; options: FilesystemWatchOptions }>();
  const fs: Runtime["filesystem"] = {
    vfs: getVfsDescriptor("memory"), ownershipLost: false, workspace: undefined, machineId: undefined,
    state: { status: "ready" as const },
    ready: async () => {}, stat: unsupported, bindRoot: unsupported,
    watch(path: string, options: FilesystemWatchOptions): FilesystemWatchHandle {
      const entry = { path, options };
      watchers.add(entry);
      return {
        ready: Promise.resolve(),
        async rebind() {},
        async dispose() { watchers.delete(entry); },
      };
    },
    writeFileDurable: unsupported,
    directoryHandle: unsupported, createIdentity: unsupported, connect: unsupported,
    revoke: unsupported, reap: unsupported, quiesce: unsupported, drain: unsupported, move: unsupported,
    async resolvePath(path) {
      if (path === "/" || directories.has(path)) return { path, kind: "dir" };
      if (files.has(path)) return { path, kind: "file" };
    },
    fork() {
      const backend = new MemoryBackend();
      backend.execute = (operation, args, bytes) => filesystemOperation(fs, operation, args, bytes);
      const service = new FilesystemService(backend);
      const connection = createFilesystemConnection();
      services.push(service); ports.push(connection.client.port, connection.server.port);
      service.connect(connection.server);
      return connection.client;
    },
    onOwnershipLost: undefined as (() => void) | undefined,
    onStateChange: undefined as Runtime["filesystem"]["onStateChange"],
    async mkdirp(path: string) {
      const parts = path.split("/").filter(Boolean);
      for (let length = 1; length <= parts.length; length++) directories.add(`/${parts.slice(0, length).join("/")}`);
    },
    async lookup(path: string): ReturnType<Runtime["filesystem"]["lookup"]> { return directories.has(path) ? { kind: "dir", ino: 0, mtime: 0, ctime: 0, children: new Map() } : files.has(path) ? { kind: "file", ino: 0, mtime: 0, ctime: 0 } : undefined; },
    async readFile(path: string) { return reads.get(path)?.promise ?? (files.has(path) ? new TextEncoder().encode(files.get(path)) : undefined); },
    async readText(path: string) { const bytes = await fs.readFile(path); return bytes ? new TextDecoder().decode(bytes) : undefined; },
    async listFiles(root = "/") { return Array.from(files.keys()).filter(path => path.startsWith(root)); },
    async writeFile(path: string, contents: string | Uint8Array) {
      const text = typeof contents === "string" ? contents : new TextDecoder().decode(contents);
      control.beforeWrite?.(path);
      if (control.holdWrites) {
        const done = deferred<void>();
        writes.push({ path, text, done });
        await done.promise;
      }
      await fs.mkdirp(path.slice(0, path.lastIndexOf("/")));
      files.set(path, text);
    },
    async remove(path: string) {
      const existed = files.has(path) || directories.has(path);
      for (const key of files.keys()) if (key === path || key.startsWith(`${path}/`)) files.delete(key);
      for (const key of directories) if (key === path || key.startsWith(`${path}/`)) directories.delete(key);
      return existed;
    },
    async flush() { control.checkpoints++; await checkpoints.shift()?.promise; },
  };
  return { fs, files, directories, reads, writes, checkpoints, control,
    dispose() { for (const service of services) service.dispose(); for (const port of ports) port.close(); },
  };
}

async function filesystemOperation(fs: Runtime["filesystem"], operation: string, args: unknown[], bytes: Uint8Array): Promise<unknown> {
  const path = args[0];
  if (typeof path !== "string") throw new Error("Missing filesystem path");
  switch (operation) {
    case "mkdirp": return fs.mkdirp(path);
    case "lookup": return fs.lookup(path);
    case "resolvePath": return fs.resolvePath(path);
    case "readFile": return fs.readFile(path);
    case "remove": return fs.remove(path);
    case "writeFile":
      if (args[2] === true && await fs.lookup(path)) throw new FilesystemError(20);
      return fs.writeFile(path, bytes);
    default: throw new Error(`Unexpected filesystem operation: ${operation}`);
  }
}

type FilesystemFixture = ReturnType<typeof filesystemFixture>;
type PromptOptions = Parameters<typeof import("bash-web/prompt").createPrompt>[0];
type SessionOptions = Pick<import("bash-web/session").SessionOptions, "runtime" | "prompt" | "env" | "lineEditor">;
export function filesystem(fixture: FilesystemFixture): Runtime["filesystem"] { return fixture.fs; }

class TerminalFixture {
  cols = 80;
  rows = 24;
  loadAddon() {}
  open() {}
  write() {}
  writeln() {}
  readonly dataListeners: ((data: string) => void)[] = [];
  onData(listener: (data: string) => void) { this.dataListeners.push(listener); }
  onResize() {}
  registerLinkProvider() { return { dispose() {} }; }
}

let identity = 0;
function fixtureWasm(url = "") {
  const bytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
  return { module: new WebAssembly.Module(url.startsWith("profiles/shared-group/") ? appendCustomSection(bytes, "dylink.0", new Uint8Array()) : bytes), size: 8, build: null };
}

export async function models(fixture = filesystemFixture(), sources: Record<string, string> = { "index.ts": "example", "deleted.ts": "delete me" }, engine?: (progress?: (text: string) => void) => Promise<ReturnType<typeof fixtureWasm>>) {
  const listeners: ((event: { persisted: boolean }) => void)[] = [];
  const loads: string[] = [];
  const runs: { args: string[]; env: Record<string, string>; network: RunOptions["network"]; hooks: RunHooks; done: ReturnType<typeof deferred<RunResult>>; kills: number[] }[] = [];
  const promptCreates: PromptOptions[] = [];
  const sessionCreates: SessionOptions[] = [];
  const storageEvents: string[] = [];
  let runtime = { filesystem: filesystem(fixture), disposed: false, dispose: async () => {}, processes: async () => {}, registerAdapter: () => () => {}, registerHostAdapter: () => () => {}, registerProgram: () => () => {} };
  const boundary = {
    ...stateModule, ...viewModule, EditorView: View, EditorState,
    ...engineLoader, CommandStdioError, UNSAVED_CHANGES_LOST, VfsError, WORKSPACE_TAKEN_OVER, getVfsDescriptor, declareModuleMemory, pages,
    FitAddon: class { fit() {} }, Terminal: TerminalFixture,
    createRuntime: (options?: RuntimeOptions) => boundary.onCreateRuntime(options),
    onCreateRuntime: (_options?: RuntimeOptions) => { storageEvents.push("runtime"); return runtime = { ...runtime }; },
    storedWorkspaces: async () => [],
    openIdleWorkspace: (selection: { name: string }) => { storageEvents.push(`open ${selection.name}`); return boundary.openIdle(); },
    openIdle: async (): Promise<"missing" | "busy" | { close(): Promise<void> }> => "missing",
    deleteUnreadableWorkspace: async (selection: { name: string }) => { storageEvents.push(`delete-unreadable ${selection.name}`); return boundary.deleteResult; },
    deleteResult: "deleted" as "deleted" | "missing" | "busy" | "readable",
    openStorage: async () => {}, prepareStorage: async () => {},
    WorkspaceStorage: class {
      readonly recovery = new StorageRecovery(async () => { storageEvents.push("recover"); });
      readonly index = {
        async source() { return null; },
        async restored() {},
        async readResetState() { return { resetGeneration: 0, resetInProgress: false }; },
        async beginResetTransaction() { return 1; },
        async completeResetTransaction() {},
      };
      static async open() { storageEvents.push("open"); await boundary.openStorage(); return new this(); }
      prepare() { storageEvents.push("prepare"); return boundary.prepareStorage(); }
      async initialize(_fs: unknown, seed: () => Promise<void>) { storageEvents.push("initialize"); await seed(); storageEvents.push("initialized"); }
      reset(replace: () => Promise<void>) { storageEvents.push("reset"); return replace(); }
      async readResetState() { return { resetGeneration: 0, resetInProgress: false }; }
      async beginResetTransaction() { return 1; }
      async completeResetTransaction() {}
      close() { storageEvents.push("close"); }
    },
    BrowserPrograms: class { preload() {} ready() { return boundary.programsReady(); } dispose() { return Promise.resolve(); } },
    ProvisionAbortedError: class extends Error { constructor(message = "Aborted") { super(message); this.name = "ProvisionAbortedError"; } },
    ProvisionRollbackError: class extends Error { constructor(message = "Rollback failed") { super(message); this.name = "ProvisionRollbackError"; } },
    programsReady: (): Promise<{ path: string }> => Promise.resolve({ path: "/bin" }),
    registerModuleScope: async () => true,
    loadWasm: async (url: string, progress?: (text: string) => void) => { loads.push(url); return engine ? engine(progress) : fixtureWasm(url); },
    loadEngineProgram: (engine: engineLoader.Engine, profile: Parameters<typeof engineLoader.loadEngineProgram>[1], progress: (text: string) => void, override?: string): ReturnType<typeof engineLoader.loadEngineProgram> => boundary.loadWasm(override ?? profileAsset(engineLoader.ENGINES[engine].wasm, profile), progress),
    Previews: class {
      ready = Promise.resolve("ready" as const);
      routePrefix = "/__preview/";
      private readonly active = new Map<number, symbol>();
      register() {}
      unregister() {}
      registerListener(port: number) { const token = Symbol(); this.active.set(port, token); return token; }
      unregisterListener(port: number, token: symbol) { if (this.active.get(port) === token) this.active.delete(port); }
      hasListener(port: number, token: symbol) { return this.active.get(port) === token; }
      isListenerReady(port: number, token: symbol) { return this.active.get(port) === token; }
      async waitUntilRegistered(port: number, token: symbol) {
        const state = await this.ready;
        return this.active.get(port) === token ? state : "failed";
      }
      onWorkerRecovered() { return () => {}; }
      serves(port: number) { return this.active.has(port); }
      url() { return "https://preview.test/"; }
      linkFor(url: string) { return url; }
      linkUrl() { return this.url(); }
      dispose() { this.active.clear(); }
    },
    // Chosen only with a configured preview domain, which these page models never have.
    RootPreviews: class {},
    HostedPreviews: class {
      ready = Promise.resolve("ready" as const);
      attachRuntime() {}
      revoke() {}
      hasActiveConsumer() { return false; }
      async dispose() {}
    },
    linkLocalUrls() {}, installPreviewLinks() { return () => {}; }, openTerminal() {},
    createPrompt: (options: PromptOptions) => {
      promptCreates.push(options);
      return { variables: [], prepare() {}, render: async (context: { readonly ps1: string }) => context.ps1 };
    },
    BrowserSession: class {
      static async create(options: SessionOptions & { onState(state: "ready"): void }) {
        sessionCreates.push(options);
        options.onState("ready");
        return { running: false, dispose: async () => {}, submit: async () => {}, input() {}, resize() {} };
      }
    },
    startRun: (options: Pick<RunOptions, "args" | "env" | "network">, hooks: RunHooks) => { const run = { args: options.args, env: options.env, network: options.network, hooks, done: deferred<RunResult>(), kills: [] as number[] }; runs.push(run); return { done: run.done.promise, kill: (signal: number) => run.kills.push(signal) }; },
    examples: sources, HOME: "/home/user",
    location: { href: "https://example.test/", reloads: 0, reload() { this.reloads++; }, assign(_url: string | URL) {} },
    requestIdleCallback: () => 0,
    window: { matchMedia: () => ({ matches: false }) },
    addEventListener: (type: string, listener: (event: { persisted: boolean }) => void) => { if (type === "pagehide") listeners.push(listener); },
    fetch: async () => new Response(JSON.stringify({ files: sources })),
  };
  const key = `bunwasm-ui-test-${identity++}`;
  Reflect.set(globalThis, key, boundary);
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const replacements: Record<string, string[]> = {
    "@codemirror/state": Object.keys(stateModule), "@codemirror/view": Object.keys(viewModule),
    "@xterm/addon-fit": ["FitAddon"], "@xterm/xterm": ["Terminal"],
    waffle: ["CommandStdioError", "UNSAVED_CHANGES_LOST", "VfsError", "WORKSPACE_TAKEN_OVER", "getVfsDescriptor", "createRuntime", "declareModuleMemory", "pages"],
    "waffle/workspaces": ["storedWorkspaces", "openIdleWorkspace", "deleteUnreadableWorkspace"],
    "browser-programs": ["BrowserPrograms", "ProvisionAbortedError", "ProvisionRollbackError"],
    "workspace-storage": ["WorkspaceStorage"],
    "engine-loader": ["ENGINES", "WasmMissing", "createPmLoader", "createToolsLoader", "engineBuildHint", "engineUnavailable", "isEngine", "loadEngineProgram", "loadWasm", "mb", "registerModuleScope"],
    "preview": ["Previews"], "hosted-previews": ["HostedPreviews"], "root-previews": ["RootPreviews"], "terminal-links": ["linkLocalUrls"],
    "terminal-mount": ["openTerminal"],
    "preview-links": ["installPreviewLinks"],
    "runner": ["startRun"], "bash-web/session": ["BrowserSession"], "bash-web/prompt": ["createPrompt"], "examples": ["examples", "HOME"],
  };
  const result = await Bun.build({
    entrypoints: ["ui-entry"], target: "bun", format: "esm",
    jsx: { importSource: "@remix-run/component", runtime: "automatic" },
    define: { location: "__boundary.location", window: "__boundary.window", addEventListener: "__boundary.addEventListener", fetch: "__boundary.fetch", requestIdleCallback: "__boundary.requestIdleCallback" },
    plugins: [{ name: "page-boundaries", setup(build) {
      build.onResolve({ filter: /^ui-entry$/ }, () => ({ path: "entry", namespace: "ui" }));
      build.onLoad({ filter: /.*/, namespace: "ui" }, () => ({ contents: `import { renderToString } from ${JSON.stringify(`${root}web/node_modules/@remix-run/component/dist/server.js`)};
import { App as PlaygroundApp } from ${JSON.stringify(`${root}web/src/playground/app.tsx`)};
import { App as SandboxApp } from ${JSON.stringify(`${root}sandbox/src/app.tsx`)};
export const renderPlayground = playground => renderToString(PlaygroundApp({ props: { playground }, signal: new AbortController().signal, update: async () => {} })());
export const renderSandbox = sandbox => renderToString(SandboxApp({ props: { sandbox }, signal: new AbortController().signal, update: async () => {} })());
export { Playground } from ${JSON.stringify(`${root}web/src/playground/playground.ts`)};
export { Sandbox } from ${JSON.stringify(`${root}sandbox/src/sandbox.ts`)};
export { Editor as PlaygroundEditor } from ${JSON.stringify(`${root}web/src/playground/editor.ts`)};
export { Editor as SandboxEditor } from ${JSON.stringify(`${root}sandbox/src/editor.ts`)};
export { loadTemplate } from ${JSON.stringify(`${root}sandbox/src/template.ts`)};
export { ResetInProgressError } from ${JSON.stringify(`${root}sandbox/src/dev-server-coordinator.ts`)};
export { runtimeSharedObjectRoute } from ${JSON.stringify(`${root}web/src/shared-objects/runtime.ts`)};`, loader: "ts", resolveDir: root }));
      build.onResolve({ filter: /.*/ }, args => {
        if (args.path.startsWith("@remix-run/component")) return { path: `${root}web/node_modules/@remix-run/component/dist/${(args.path.split("/")[2] ?? "index").replace("jsx-dev-runtime", "jsx-runtime")}.js` };
        const match = Object.keys(replacements).find(name => args.path === name || args.path.endsWith(`/${name}`));
        return match ? { path: match, namespace: "boundary" } : undefined;
      });
      build.onLoad({ filter: /.*/, namespace: "boundary" }, args => ({ contents: `export const { ${replacements[args.path]!.join(", ")} } = __boundary;`, loader: "ts" }));
    } }],
  });
  if (!result.success) throw new AggregateError(result.logs, "Page model build failed");
  const source = `const __boundary = globalThis[${JSON.stringify(key)}];\n${await result.outputs[0]!.text()}`;
  const scratch = await mkdtemp(join(tmpdir(), "bun-wasm-392-ui-model-"));
  const modulePath = `${scratch}/models.mjs`;
  await writeFile(modulePath, source);
  const loaded = await import(modulePath);
  const exports = loaded as {
    Playground: typeof Playground; Sandbox: typeof Sandbox;
    renderPlayground(model: Playground): Promise<string>; renderSandbox(model: Sandbox): Promise<string>;
    PlaygroundEditor: typeof import("../src/playground/editor").Editor;
    SandboxEditor: typeof import("../../sandbox/src/editor").Editor;
    loadTemplate: typeof import("../../sandbox/src/template").loadTemplate;
    ResetInProgressError: typeof import("../../sandbox/src/dev-server-coordinator").ResetInProgressError;
    runtimeSharedObjectRoute(runtime: Pick<Runtime, "filesystem" | "disposed">): ReturnType<typeof import("../src/shared-objects/runtime").runtimeSharedObjectRoute>;
  };
  return { ...exports, fixture, get runtime() { return runtime; }, listeners, loads, runs, promptCreates, sessionCreates, storageEvents, boundary, async cleanup() {
    try { for (const listener of listeners) listener({ persisted: false }); }
    finally {
      Reflect.deleteProperty(globalThis, key);
      for (const run of runs) run.done.resolve({ code: 0 });
      fixture.dispose();
      await rm(scratch, { recursive: true });
    }
  } };
}

export function method<T extends (...args: never[]) => unknown>(target: object, name: string): T {
  const value: unknown = Reflect.get(target, name);
  if (typeof value !== "function") throw new Error(`Missing model method ${name}`);
  return value.bind(target) as T;
}

export async function turn(): Promise<void> { await Bun.sleep(0); }
