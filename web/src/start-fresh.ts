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
