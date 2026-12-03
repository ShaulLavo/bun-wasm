/** Shown when the old workspace is still open somewhere; nothing was deleted. */
export const START_FRESH_BUSY = "This workspace is open in another tab. Close the other tabs, then press Start fresh again.";

type FilesystemState = { readonly status: string; readonly error?: unknown };

/**
 * Whether startup failed because the stored workspace uses a format Waffle no longer reads
 * (UNSUPPORTED_FORMAT). Every other failure (a worker script that did not load, a busy workspace,
 * full storage, running out of memory) can pass on a retry with the same workspace, so it keeps
 * the Retry path and gets no Start fresh.
 */
export function unreadableWorkspace(error: unknown, state: FilesystemState | undefined): boolean {
  return codes(error).includes("UNSUPPORTED_FORMAT") || codes(state?.error).includes("UNSUPPORTED_FORMAT");
}

/** The VfsError codes along an error's cause chain. Errors cross the filesystem worker as VfsError. */
function codes(error: unknown): string[] {
  const found: string[] = [];
  const seen = new Set<unknown>();
  for (let current = error; current && typeof current === "object" && !seen.has(current); current = "cause" in current ? current.cause : undefined) {
    seen.add(current);
    if ("code" in current && typeof current.code === "string") found.push(current.code);
  }
  return found;
}

export const DEFAULT_QUEUED_DELETION_TIMEOUT_MS = 1_500;

export interface StartFreshOptions {
  /** The IndexedDB factory holding the workspace; tests pass their own. */
  databases?: Pick<IDBFactory, "deleteDatabase">;
  /** How long a deletion another open connection blocks may take before Start fresh reports busy. */
  queuedDeletionTimeoutMs?: number;
}

/**
 * Deletes the named workspace's old-format IndexedDB database so the page can open a fresh one.
 * Waffle reports UNSUPPORTED_FORMAT only for a database by that exact name in the format it no
 * longer reads, and never opens it again. The failed runtime is disposed first. "busy" means
 * another tab still has the database open; the browser deletes it once that tab closes it.
 */
export async function startFresh(
  dispose: (() => Promise<unknown>) | undefined,
  name: string,
  options: StartFreshOptions = {},
): Promise<"deleted" | "busy"> {
  try { await dispose?.(); } catch (error) { console.warn("Start fresh: the failed runtime did not dispose cleanly", error); }
  const databases = options.databases ?? indexedDB;
  const request = databases.deleteDatabase(name);
  const deleted = new Promise<"deleted">((resolve, reject) => {
    request.onsuccess = () => resolve("deleted");
    request.onerror = () => reject(request.error ?? new Error(`Could not delete ${name}`));
  });
  const blocked = new Promise<void>(resolve => { request.onblocked = () => resolve(); });
  const first = await Promise.race([deleted, blocked.then(() => "blocked" as const)]);
  if (first === "deleted") return first;
  return settleQueuedDeletion(deleted, options.queuedDeletionTimeoutMs ?? DEFAULT_QUEUED_DELETION_TIMEOUT_MS);
}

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
