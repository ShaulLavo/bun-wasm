import { Errno, VfsErrnoError } from "waffle";
import type { WorkspacesApi } from "waffle/workspaces";

/** The part of Waffle's workspace catalog the pages use; tests pass their own. */
export type WorkspaceCatalog = Pick<WorkspacesApi, "list" | "create" | "open" | "remove">;

/** Loads once and shares the result; a failed load is forgotten, so the next call tries again. */
export function retryableLoad<T>(load: () => Promise<T>): () => Promise<T> {
  let loaded: Promise<T> | undefined;
  return () => loaded ??= load().catch((error: unknown) => { loaded = undefined; throw error; });
}

/**
 * Waffle's browser catalog, loaded on first use. Only a page that opens or removes a stored
 * workspace needs it; a memory-mode page never loads it, and it stays out of the first script.
 */
export const browserCatalog = retryableLoad<WorkspaceCatalog>(() => import("waffle/workspaces").then(module => module.workspaces));

const catalogLock = (name: string) => `bun-wasm-catalog:${name}`;

/**
 * The catalog id of the workspace named `name`, created on first use. A runtime opens it with
 * this id as `filesystem.name`, so Start fresh and eviction can remove it through the catalog.
 * The per-name lock keeps two tabs from creating two workspaces with one name.
 */
export function catalogWorkspace(name: string, catalog?: WorkspaceCatalog): Promise<string> {
  return navigator.locks.request(catalogLock(name), async () => {
    const api = catalog ?? await browserCatalog();
    const found = (await api.list()).find(info => info.name === name);
    return (found ?? await api.create({ name })).id;
  });
}

/**
 * How a removal ended. "busy": a runtime holds the workspace, and nothing changed. "pending":
 * Waffle removed the catalog entry, and the browser finishes deleting its database once other
 * connections close it; `settled` resolves then, or rejects if the deletion failed. A workspace
 * created afterwards gets a new id.
 */
export type RemovalOutcome =
  | { readonly status: "deleted" | "busy" }
  | { readonly status: "pending"; readonly settled: Promise<void> };

const DELETED: RemovalOutcome = { status: "deleted" };
const BUSY: RemovalOutcome = { status: "busy" };

/** Deletes a catalog workspace. A workspace that is already gone counts as deleted. */
export async function removeWorkspace(id: string, catalog?: WorkspaceCatalog): Promise<RemovalOutcome> {
  const api = catalog ?? await browserCatalog();
  try {
    const removed = await api.remove(id);
    if (removed.status === "deleted") return DELETED;
    const settled = removed.settled;
    if (await settleQueuedDeletion(settled.then(() => "deleted" as const)) === "deleted") return DELETED;
    return { status: "pending", settled };
  } catch (error) {
    if (hasErrno(error, Errno.EBUSY)) return BUSY;
    if (hasErrno(error, Errno.ENOENT)) return DELETED;
    throw error;
  }
}

export function hasErrno(error: unknown, errno: number): boolean {
  return error instanceof VfsErrnoError && error.errno === errno;
}

const DEFAULT_QUEUED_DELETION_TIMEOUT_MS = 1_500;

/** Waits up to `timeoutMs` for a deletion an open connection blocks, then reports busy. */
export async function settleQueuedDeletion(settled: Promise<"deleted">, timeoutMs = DEFAULT_QUEUED_DELETION_TIMEOUT_MS): Promise<"deleted" | "busy"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const busy = new Promise<"busy">(resolve => { timer = setTimeout(() => resolve("busy"), timeoutMs); });
  try {
    const result = await Promise.race([settled, busy]);
    if (result === "busy") void settled.catch(() => {});
    return result;
  } finally { clearTimeout(timer); }
}
