import { Errno } from "waffle";
import type { WorkspaceRecord } from "./workspace-index";

export const IDLE_INSTALLS_KEPT = 1;
export const workspaceName = (template: string): string => `bun-wasm-sandbox-${template}`;

/** These paths belong to the shipped framework, never to an edited package manifest. */
const frameworkOutputs: Readonly<Record<string, readonly string[]>> = {
  next: [".next"],
  "next-app": [".next"],
  nuxt: [".nuxt", ".output"],
  sveltekit: [".svelte-kit"],
  astro: [".astro"],
  angular: [".angular"],
  solidstart: [".vinxi", ".output"],
  "tanstack-start": [".tanstack"],
  "react-router": [".react-router"],
};

export function regenerableOutputs(template: string): readonly string[] { return frameworkOutputs[template] ?? []; }

export function evictionOrder(records: readonly WorkspaceRecord[], stored: readonly string[], catalog: readonly string[], current: string): string[] {
  const present = new Set(stored);
  const opened = new Map(records.map(record => [record.template, record.lastOpened]));
  return catalog.filter(template => template !== current && present.has(workspaceName(template)))
    .sort((a, b) => (opened.get(a) ?? 0) - (opened.get(b) ?? 0) || a.localeCompare(b));
}

export function isStorageFull(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current !== undefined && !seen.has(current)) {
    seen.add(current);
    if (storageMessage(current)) return true;
    current = current && typeof current === "object" && "cause" in current ? current.cause : undefined;
  }
  return false;
}

/** WASI's ENOSPC, as a guest reports it; Waffle's kernel reports POSIX `Errno.ENOSPC`. */
const WASI_ENOSPC = 51;

/** Waffle's kernel errors, matched by name: the error may come from another copy of the package. */
const kernelErrno = (value: object): number | undefined =>
  "name" in value && value.name === "VfsErrnoError" && "errno" in value && typeof value.errno === "number" ? value.errno : undefined;

function storageMessage(value: unknown): boolean {
  if (typeof value === "string") return /QuotaExceededError|ENOSPC|errno\s+51\b|no space left on device/i.test(value);
  if (!value || typeof value !== "object") return false;
  const errno = kernelErrno(value);
  if (errno !== undefined) return errno === Errno.ENOSPC;
  return "name" in value && value.name === "QuotaExceededError"
    || "message" in value && typeof value.message === "string" && storageMessage(value.message)
    || "errno" in value && value.errno === WASI_ENOSPC;
}

/**
 * One shared reclaim for every caller that hit full storage. A failed write faults Waffle's disk
 * mount until it is reopened, so a retry first reopens it, and only after the reclaim freed space.
 */
export class StorageRecovery {
  private active?: Promise<boolean>;
  constructor(private readonly reclaim: () => Promise<boolean>) {}

  /** Reclaims once for all concurrent callers; resolves whether anything was freed. */
  recover(error: unknown): Promise<boolean> {
    if (!isStorageFull(error)) return Promise.reject(error);
    if (this.active) return this.active;
    const current = this.reclaim().finally(() => { if (this.active === current) this.active = undefined; });
    this.active = current;
    return current;
  }

  /**
   * Runs `operation`. When storage is full and the reclaim freed space, runs `reopen`, then
   * `operation` once more. The caller sees the quota error unless the retry fails with another
   * quota error; a retry that fails for another reason keeps the quota error as the one to show.
   */
  async retry<T>(operation: () => Promise<T>, reopen: () => Promise<void>): Promise<T> {
    let full: unknown;
    try { return await operation(); } catch (error) { full = error; }
    if (!await this.recover(full)) throw full;
    try {
      await reopen();
      return await operation();
    } catch (error) {
      throw isStorageFull(error) ? error : full;
    }
  }
}
