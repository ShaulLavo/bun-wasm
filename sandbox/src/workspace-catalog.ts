import { Errno, VfsErrnoError, workspaces as browserWorkspaces, type WorkspaceSession, type WorkspacesApi } from "waffle/workspaces";
import { settleQueuedDeletion } from "../../web/src/start-fresh";
import { workspaceName } from "./workspace-policy";
import type { SourceMetadata, SourceReader } from "./workspace-source";

/** The part of Waffle's workspace catalog the sandbox uses; tests pass their own. */
export type WorkspaceCatalog = Pick<WorkspacesApi, "list" | "create" | "open" | "remove">;
type RootedFilesystem = WorkspaceSession["filesystem"];

/** A stored workspace opened read-only while no tab holds it. `delete` closes it first. */
export interface IdleWorkspace extends SourceReader {
  delete(): Promise<void>;
  close(): Promise<void>;
}

const decoder = new TextDecoder();
const catalogLock = (name: string) => `bun-wasm-sandbox-catalog:${name}`;

/**
 * The catalog id of a template's workspace, created on first use. Opening the runtime with this id
 * as `filesystem.name` keeps the workspace listable, so idle ones can be found and removed. The
 * per-name lock keeps two tabs from creating two workspaces for one template.
 */
export function templateWorkspace(template: string, catalog: WorkspaceCatalog = browserWorkspaces): Promise<string> {
  const name = workspaceName(template);
  return navigator.locks.request(catalogLock(name), async () => {
    const found = (await catalog.list()).find(info => info.name === name);
    return (found ?? await catalog.create({ name })).id;
  });
}

/** Names of every stored sandbox workspace. */
export async function storedWorkspaceNames(catalog: WorkspaceCatalog = browserWorkspaces): Promise<string[]> {
  return Array.from(await catalog.list(), info => info.name);
}

/** Opens a stored workspace that no tab holds; "busy" when one does. */
export async function openIdleWorkspace(name: string, signal?: AbortSignal, catalog: WorkspaceCatalog = browserWorkspaces): Promise<IdleWorkspace | "busy" | "missing"> {
  const info = (await catalog.list()).find(entry => entry.name === name);
  if (!info) return "missing";
  let session: WorkspaceSession;
  try {
    session = await catalog.open(info.id, { writable: false, onBusy: "error", ...signal ? { signal } : {} });
  } catch (error) {
    if (hasErrno(error, Errno.EBUSY)) return "busy";
    if (hasErrno(error, Errno.ENOENT)) return "missing";
    throw error;
  }
  let closed: Promise<void> | undefined;
  const close = () => closed ??= session.close();
  return {
    walk: (path, options) => walkTree(session.filesystem, path, options),
    readFile: async (path, options) => {
      options.signal.throwIfAborted();
      return (await session.filesystem.readFile(path, { maxBytes: options.maxBytes })).bytes;
    },
    close,
    async delete() {
      // Removal takes the workspace's exclusive lock, which this read session holds until closed.
      await close();
      if (await removeWorkspace(info.id, catalog) === "busy") throw new Error("Workspace deletion is waiting for another connection to close it");
    },
  };
}

/**
 * Deletes a catalog workspace. "busy" means a tab holds it, or the browser queued the deletion
 * behind an open connection and did not finish it in time; it completes once that closes.
 */
export async function removeWorkspace(id: string, catalog: WorkspaceCatalog = browserWorkspaces): Promise<"deleted" | "busy"> {
  try {
    const removed = await catalog.remove(id);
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
          const path = directory === "/" ? `/${decoder.decode(entry.name)}` : `${directory}/${decoder.decode(entry.name)}`;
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
