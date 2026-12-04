import { errorText } from "./startup";
import { removeWorkspace, type RemovalOutcome, type WorkspaceCatalog } from "./workspace-catalog";

/** Shown when the old workspace is still open somewhere; nothing was deleted. */
export const START_FRESH_BUSY = "This workspace is open in another tab. Close the other tabs, then press Start fresh again.";
/** Shown while the old workspace's catalog entry is gone but its storage is still being deleted. */
export const START_FRESH_PENDING = "Removal pending: the old workspace's storage is deleted once other tabs close it.";

/**
 * Shown once a pending removal settles. A page that opened a new workspace before then would
 * leave the old storage behind: WebKit drops a queued deletion when its page navigates away.
 */
export function removalSettledText(error: unknown, action: "Retry" | "Reload"): string {
  if (error === undefined) return `The old workspace was removed. ${action} to open a fresh workspace.`;
  return `Removing the old workspace's storage failed. ${action} to open a fresh workspace. ${errorText(error)}`;
}

/** What Start fresh reports instead of reloading; a pending removal also carries its deletion. */
export interface StartFreshProblem { readonly message: string; readonly removal?: Promise<void> }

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
export async function startFresh(dispose: () => Promise<unknown>, workspaceId: string | undefined, catalog?: WorkspaceCatalog): Promise<StartFreshProblem | undefined> {
  try { await dispose(); } catch (error) { console.warn("Start fresh: the failed runtime did not dispose cleanly", error); }
  let result: RemovalOutcome;
  try { result = workspaceId === undefined ? { status: "deleted" } : await removeWorkspace(workspaceId, catalog); } catch (error) { return { message: `Start fresh failed. ${errorText(error)}` }; }
  if (result.status === "busy") return { message: START_FRESH_BUSY };
  if (result.status === "pending") return { message: START_FRESH_PENDING, removal: result.settled };
  location.reload();
  return undefined;
}
