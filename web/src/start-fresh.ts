import { errorText } from "./startup";
import { removeWorkspace, type RemovalOutcome, type WorkspaceCatalog } from "./workspace-catalog";

/** Shown when the old workspace is still open somewhere; nothing was deleted. */
export const START_FRESH_BUSY = "This workspace is open in another tab. Close the other tabs, then press Start fresh again.";
/** Shown when the old workspace was removed but its storage is still being deleted. */
export const START_FRESH_PENDING = "Removal pending: the old workspace's storage is deleted once other tabs close it. Reload to open a fresh workspace.";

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

/**
 * Start fresh: disposes the failed runtime, removes its catalog workspace, then reloads into a
 * fresh one. Resolves the message to show instead: the workspace is open in another tab or removal
 * failed (nothing was removed), or the removal is pending until other connections close its
 * storage. A page that never resolved an id has nothing stored.
 */
export async function startFresh(dispose: () => Promise<unknown>, workspaceId: string | undefined, catalog?: WorkspaceCatalog): Promise<string | undefined> {
  try { await dispose(); } catch (error) { console.warn("Start fresh: the failed runtime did not dispose cleanly", error); }
  let result: RemovalOutcome;
  try { result = workspaceId === undefined ? "deleted" : await removeWorkspace(workspaceId, catalog); } catch (error) { return `Start fresh failed. ${errorText(error)}`; }
  if (result === "busy") return START_FRESH_BUSY;
  if (result === "pending") return START_FRESH_PENDING;
  location.reload();
  return undefined;
}
