import { Errno, VfsErrnoError } from "waffle";
import type { WorkspaceSession, WorkspacesApi } from "waffle/workspaces";
import { settleQueuedDeletion } from "../../web/src/start-fresh";
import { workspaceName } from "./workspace-policy";
import { PreservationRefused, type SourceMetadata, type SourceReader } from "./workspace-source";

/** The part of Waffle's workspace catalog the sandbox uses; tests pass their own. */
export type WorkspaceCatalog = Pick<WorkspacesApi, "list" | "create" | "open" | "remove">;
type RootedFilesystem = WorkspaceSession["filesystem"];

/** A stored workspace opened read-only while no tab holds it. `delete` closes it first. */
export interface IdleWorkspace extends SourceReader {
  delete(): Promise<void>;
  close(): Promise<void>;
}

/** Loads once and shares the result; a failed load is forgotten, so the next call tries again. */
export function retryableLoad<T>(load: () => Promise<T>): () => Promise<T> {
  let loaded: Promise<T> | undefined;
  return () => loaded ??= load().catch((error: unknown) => { loaded = undefined; throw error; });
}

/**
 * Waffle's browser catalog, loaded on first use. It carries the diskfs engine the page runs to
 * create and remove workspaces, which a memory-mode page never needs and startup can fetch beside
 * the engine instead of in the page's first script.
 */
export const browserCatalog = retryableLoad<WorkspaceCatalog>(() => import("waffle/workspaces").then(module => module.workspaces));

/** Keeps a leading U+FEFF and refuses bytes that are not UTF-8, so a decoded name re-encodes to the stored bytes. */
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const catalogLock = (name: string) => `bun-wasm-sandbox-catalog:${name}`;
const presenceLock = (name: string) => `bun-wasm-sandbox-presence:${name}`;
type Locks = Pick<LockManager, "request">;

/**
 * Takes a Web Lock and keeps it until the returned release runs; null when `ifAvailable` finds it
 * held. Rejects when `signal` aborts the wait.
 */
async function holdLock(locks: Locks, name: string, options: LockOptions): Promise<(() => void) | null> {
  const granted = Promise.withResolvers<(() => void) | null>();
  const released = Promise.withResolvers<void>();
  const request = locks.request(name, options, lock => {
    granted.resolve(lock ? released.resolve : null);
    return released.promise;
  });
  request.catch(granted.reject);
  return granted.promise;
}

/**
 * Marks a template's workspace as in use by this page until the returned release runs. Every page
 * holds it shared while its runtime may open the workspace, and resolves the catalog id only after
 * taking it, so eviction's exclusive hold covers the whole preserve-then-delete pass.
 */
export async function holdWorkspacePresence(template: string, signal?: AbortSignal, locks: Locks = navigator.locks): Promise<() => void> {
  const release = await holdLock(locks, presenceLock(workspaceName(template)), { mode: "shared", ...signal ? { signal } : {} });
  if (!release) throw new Error("A shared workspace presence lock was refused");
  return release;
}

/**
 * The catalog id of a template's workspace, created on first use. Opening the runtime with this id
 * as `filesystem.name` keeps the workspace listable, so idle ones can be found and removed. The
 * per-name lock keeps two tabs from creating two workspaces for one template.
 */
export function templateWorkspace(template: string, catalog?: WorkspaceCatalog): Promise<string> {
  const name = workspaceName(template);
  return navigator.locks.request(catalogLock(name), async () => {
    const api = catalog ?? await browserCatalog();
    const found = (await api.list()).find(info => info.name === name);
    return (found ?? await api.create({ name })).id;
  });
}

/** Names of every stored sandbox workspace. */
export async function storedWorkspaceNames(catalog?: WorkspaceCatalog): Promise<string[]> {
  return Array.from(await (catalog ?? await browserCatalog()).list(), info => info.name);
}

/**
 * Opens a stored workspace that no page holds; "busy" when one does. The handle keeps the
 * template's presence lock exclusively until `close`, so no page can open, save and close the
 * workspace between the snapshot and `delete`.
 */
export async function openIdleWorkspace(name: string, signal?: AbortSignal, catalog?: WorkspaceCatalog, locks: Locks = navigator.locks): Promise<IdleWorkspace | "busy" | "missing"> {
  const api = catalog ?? await browserCatalog();
  const release = await holdLock(locks, presenceLock(name), { mode: "exclusive", ifAvailable: true });
  if (!release) return "busy";
  try {
    const opened = await openSession(name, signal, api);
    if (typeof opened === "string") release();
    else return idleWorkspace(opened.id, opened.session, api, release);
    return opened;
  } catch (error) {
    release();
    throw error;
  }
}

async function openSession(name: string, signal: AbortSignal | undefined, catalog: WorkspaceCatalog): Promise<{ id: string; session: WorkspaceSession } | "busy" | "missing"> {
  const info = (await catalog.list()).find(entry => entry.name === name);
  if (!info) return "missing";
  try {
    return { id: info.id, session: await catalog.open(info.id, { writable: false, onBusy: "error", ...signal ? { signal } : {} }) };
  } catch (error) {
    if (hasErrno(error, Errno.EBUSY)) return "busy";
    if (hasErrno(error, Errno.ENOENT)) return "missing";
    throw error;
  }
}

function idleWorkspace(id: string, session: WorkspaceSession, catalog: WorkspaceCatalog, releasePresence: () => void): IdleWorkspace {
  let sessionClosed: Promise<void> | undefined;
  const closeSession = () => sessionClosed ??= session.close();
  let closed: Promise<void> | undefined;
  return {
    walk: (path, options) => walkTree(session.filesystem, path, options),
    readFile: async (path, options) => {
      options.signal.throwIfAborted();
      return (await session.filesystem.readFile(path, { maxBytes: options.maxBytes })).bytes;
    },
    close: () => closed ??= closeSession().finally(releasePresence),
    async delete() {
      // Removal takes the workspace's exclusive Waffle lock, which this read session holds until
      // closed. The presence lock stays held across both, so the snapshot is still current.
      await closeSession();
      if (await removeWorkspace(id, catalog) === "busy") throw new Error("Workspace deletion is waiting for another connection to close it");
    },
  };
}

/**
 * Deletes a catalog workspace. "busy" means a tab holds it, or the browser queued the deletion
 * behind an open connection and did not finish it in time; it completes once that closes.
 */
export async function removeWorkspace(id: string, catalog?: WorkspaceCatalog): Promise<"deleted" | "busy"> {
  const api = catalog ?? await browserCatalog();
  try {
    const removed = await api.remove(id);
    if (removed.status === "deleted") return "deleted";
    return await settleQueuedDeletion(removed.settled.then(() => "deleted" as const));
  } catch (error) {
    if (hasErrno(error, Errno.EBUSY)) return "busy";
    if (hasErrno(error, Errno.ENOENT)) return "deleted";
    throw error;
  }
}

function hasErrno(error: unknown, errno: number): boolean {
  return error instanceof VfsErrnoError && error.errno === errno;
}

/** A directory entry's path; a name that is not UTF-8 refuses the snapshot, keeping the workspace. */
export function childPath(directory: string, name: Uint8Array): string {
  let text: string;
  try { text = decoder.decode(name); } catch { throw new PreservationRefused(`a name in ${directory} is not UTF-8`); }
  return directory === "/" ? `/${text}` : `${directory}/${text}`;
}

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

/** Breadth-first pages of one directory each, never descending into an ignored root. */
function walkTree(fs: RootedFilesystem, root: string, options: { signal: AbortSignal; ignoreRoots: readonly string[] }): ReturnType<SourceReader["walk"]> {
  const pending = [root];
  return {
    async next() {
      options.signal.throwIfAborted();
      const directory = pending.shift();
      if (directory === undefined) return { entries: [], done: true };
      const entries: SourceMetadata[] = [];
      for await (const page of fs.readdir(directory)) {
        for (const entry of page) {
          options.signal.throwIfAborted();
          const path = childPath(directory, entry.name);
          if (options.ignoreRoots.some(ignored => within(path, ignored))) continue;
          const metadata = await describe(fs, path);
          entries.push(metadata);
          if (metadata.kind === "dir") pending.push(path);
        }
      }
      return { entries, done: pending.length === 0 };
    },
    async close() {},
  };
}

async function describe(fs: RootedFilesystem, path: string): Promise<SourceMetadata> {
  const stat = await fs.stat(path, { follow: false });
  return {
    path,
    kind: sourceKind(stat.kind),
    size: Number(stat.size),
    mode: stat.mode & 0o7777,
    mtime: Number(stat.mtimeNs / 1_000_000n),
    nlink: Number(stat.nlink),
  };
}

function sourceKind(kind: string): SourceMetadata["kind"] {
  if (kind === "file") return "file";
  if (kind === "directory") return "dir";
  if (kind === "symlink") return "symlink";
  return "other";
}
