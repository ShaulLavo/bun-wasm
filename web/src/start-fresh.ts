import { deleteWorkspace, openIdleWorkspace } from "waffle/workspaces";
import { acquireLockHandle, presenceLockName } from "./workspace-claims";

/** Shown when another tab still holds the workspace; Waffle then deletes nothing. */
export const START_FRESH_BUSY = "This workspace is open in another tab. Close the other tabs, then press Start fresh again.";

type FilesystemState = { readonly status: string; readonly error?: unknown };

const UNREADABLE_FORMAT_MESSAGE =
  /Incompatible (?:IndexedDB|OPFS) (?:database version|database schema|filesystem format identity|metadata layout)|Invalid persisted filesystem metadata|Existing (?:filesystem|OPFS filesystem) storage is corrupt|Unrecognized OPFS workspace without a snapshot|Invalid filesystem payload chunks|Invalid required staged commit head/;

/**
 * Whether startup failed because Waffle cannot read the stored workspace's format
 * (INVALID_VFS_FORMAT, including MultiTabReleaseError wrapping an incompatible format).
 * Every other failure (a worker script that did not load, a lost IndexedDB connection,
 * full storage, running out of memory) can pass on a retry with the same workspace, so
 * it keeps the Retry path and gets no Start fresh.
 */
export function unreadableWorkspace(error: unknown, state: FilesystemState | undefined): boolean {
  return (
    codes(error).includes("INVALID_VFS_FORMAT") ||
    codes(state?.error).includes("INVALID_VFS_FORMAT") ||
    isWrappedUnreadableFormat(error) ||
    isWrappedUnreadableFormat(state?.error)
  );
}

function isWrappedUnreadableFormat(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let current = error; current && typeof current === "object" && !seen.has(current); current = "cause" in current ? current.cause : undefined) {
    seen.add(current);
    const name = "name" in current && typeof current.name === "string" ? current.name : "";
    const message = "message" in current && typeof current.message === "string" ? current.message : "";
    if ((name === "MultiTabReleaseError" || message.includes("MultiTabReleaseError:")) && UNREADABLE_FORMAT_MESSAGE.test(message)) {
      return true;
    }
  }
  return false;
}

/** The VfsError codes along an error's cause chain. Errors cross the filesystem worker as VfsError. */
function codes(error: unknown): string[] {
  const found: string[] = [];
  const seen = new Set<unknown>();
  for (let current = error; current && typeof current === "object" && !seen.has(current); current = "cause" in current ? current.cause : undefined) {
    seen.add(current);
    if ("name" in current && current.name === "VfsError" && "code" in current && typeof current.code === "string") found.push(current.code);
  }
  return found;
}

const waffle = { open: openIdleWorkspace, remove: deleteWorkspace };

export const DEFAULT_QUEUED_DELETION_TIMEOUT_MS = 1_500;

export interface StartFreshOptions {
  /** Optional custom Web Locks manager for deterministic tests. */
  locks?: Pick<LockManager, "request">;
  /** Set false to bypass presenceLock (only for non-WebLocks legacy tests). Default true when navigator.locks exists. */
  usePresenceLock?: boolean;
  /** Maximum time to wait for a browser-blocked IndexedDB deletion before reporting busy. */
  queuedDeletionTimeoutMs?: number;
}

function raceQueuedTimeout(
  timeoutMs: number,
  signal: AbortSignal | undefined,
  onDetach: () => void,
): { promise: Promise<"busy">; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const promise = new Promise<"busy">((resolve, reject) => {
    timer = setTimeout(() => {
      onDetach();
      resolve("busy");
    }, timeoutMs);
    if (!signal) return;
    onAbort = () => {
      onDetach();
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  };
  return { promise, cancel };
}

export async function settleQueuedDeletion<T extends "deleted" | "missing">(
  settled: Promise<T>,
  timeoutMs = DEFAULT_QUEUED_DELETION_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<T | "busy"> {
  if (signal?.aborted) {
    void settled.catch(() => {});
    throw signal.reason;
  }
  let detached = false;
  const waiter = raceQueuedTimeout(timeoutMs, signal, () => {
    detached = true;
  });
  try {
    return await Promise.race([settled, waiter.promise]);
  } finally {
    waiter.cancel();
    if (detached) void settled.catch(() => {});
  }
}

/**
 * Deletes the named fast-mode workspace, but only while it still cannot be opened, so the page
 * can open it fresh. Disposes the failed runtime first (releasing its own shared presenceLock),
 * then acquires `presenceLock` exclusively (`ifAvailable: true`) continuously across BOTH
 * `openIdleWorkspace` (`INVALID_VFS_FORMAT`) AND `deleteWorkspace` to prevent TOCTOU races.
 */
export async function startFresh(
  dispose: (() => Promise<unknown>) | undefined,
  name: string,
  storage = waffle,
  options: StartFreshOptions = {},
): Promise<"deleted" | "missing" | "busy" | "readable"> {
  try { await dispose?.(); } catch (error) { console.warn("Start fresh: the failed runtime did not dispose cleanly", error); }

  const locks = options.locks ?? (typeof navigator !== "undefined" ? navigator.locks : undefined);
  const usePresence = (options.usePresenceLock ?? true) && locks !== undefined;

  let presenceHandle: { release(): void } | null = null;
  if (usePresence) {
    presenceHandle = await acquireLockHandle(presenceLockName(name), {
      mode: "exclusive",
      ifAvailable: true,
      locks,
    });
    if (!presenceHandle) return "busy";
  }

  try {
    const selection = { mode: "fast", name } as const;
    const queuedTimeoutMs = options.queuedDeletionTimeoutMs ?? DEFAULT_QUEUED_DELETION_TIMEOUT_MS;
    const removeUnreadable = async (): Promise<"deleted" | "missing" | "busy"> => {
      const removed = await storage.remove(selection);
      if (typeof removed === "object") return await settleQueuedDeletion(removed.settled, queuedTimeoutMs);
      return removed;
    };
    let opened: Awaited<ReturnType<typeof openIdleWorkspace>>;
    try { opened = await storage.open(selection); } catch (error) {
      if (!codes(error).includes("INVALID_VFS_FORMAT")) throw error;
      return await removeUnreadable();
    }
    if (opened === "busy" || opened === "missing") return opened;
    if (opened === "exists") return "readable";
    if ("status" in opened && opened.status === "unreadable") {
      if (!codes(opened.error).includes("INVALID_VFS_FORMAT")) throw opened.error;
      return await removeUnreadable();
    }
    await opened.close();
    return "readable";
  } finally {
    presenceHandle?.release();
  }
}
