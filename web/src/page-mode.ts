import { VfsError, type StorageKind } from "waffle";

/**
 * A page's `?mode=` picks its filesystem root. `fast`, the default, is the persistent IndexedDB
 * workspace; `memory` disappears with the page.
 */
export type PageMode = "fast" | "memory";

export function pageMode(params: URLSearchParams): PageMode {
  const selected = params.get("mode") ?? "fast";
  if (selected === "fast" || selected === "memory") return selected;
  throw new VfsError("INVALID_VFS_SETTINGS", selected, `Unsupported filesystem mode: ${selected}`);
}

export function pageStorage(mode: PageMode): Extract<StorageKind, "indexeddb" | "memory"> {
  return mode === "memory" ? "memory" : "indexeddb";
}

/** How long a reloading page waits for the previous document to release its workspace. */
export const RELOAD_GRACE_MS = 3000;

/** Shown when another tab owns the workspace. Waffle has one owner per workspace. */
export const WORKSPACE_BUSY_MESSAGE = "This workspace is open in another tab. Close it there, then reload.";

export function workspaceBusy(error: unknown): boolean {
  return error instanceof VfsError && error.code === "WORKSPACE_BUSY";
}
/** Another tab took the workspace over, or this tab's filesystem worker stopped. */
export const OWNERSHIP_LOST_MESSAGE = "This tab no longer has the workspace open. Unsaved changes in this tab are lost. Reload to open it again.";
