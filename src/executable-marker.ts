import type { Runtime } from "waffle";

/** The page filesystem calls an installer needs; each reports its own failure. */
export type InstallerFilesystem = Pick<Runtime["filesystem"], "lookup" | "readFile" | "writeFile" | "remove">;

export class BunWasmExecutableConflictError extends Error {
  readonly code = "BUN_WASM_EXECUTABLE_CONFLICT";
  constructor(readonly path: string) {
    super(`Cannot install Bun: a different filesystem entry already exists at ${path}`);
    this.name = "BunWasmExecutableConflictError";
  }
}

/** WASI's EEXIST, which Waffle's page filesystem reports for an exclusive create over an entry. */
const ERRNO_EXIST = 20;
const executableMarker = new TextEncoder().encode("bun-wasm registered executable\n");
const matchesMarker = (bytes: Uint8Array | undefined): boolean => bytes !== undefined
  && bytes.length === executableMarker.length && bytes.every((byte, index) => byte === executableMarker[index]);

/** Throws unless `name` is absent or already holds the marker. */
export async function checkExecutable(filesystem: InstallerFilesystem, name: string): Promise<void> {
  const entry = await filesystem.lookup(name);
  if (!entry) return;
  if (entry.kind === "file" && matchesMarker(await filesystem.readFile(name))) return;
  throw new BunWasmExecutableConflictError(name);
}

export async function createExecutable(filesystem: InstallerFilesystem, name: string): Promise<boolean> {
  try {
    await filesystem.writeFile(name, executableMarker, "exclusive");
    return true;
  } catch (error) {
    if (!await exists(filesystem, name, error)) throw error;
    if (matchesMarker(await filesystem.readFile(name))) return false;
    throw new BunWasmExecutableConflictError(name);
  }
}

/**
 * Whether an exclusive create failed because a file is already at `name`. The caller's runtime may
 * come from another Waffle copy, so this matches the errno, not the class. Errno 20 is also POSIX
 * ENOTDIR, which the kernel reports when a parent is a file, so the entry must really exist.
 */
async function exists(filesystem: InstallerFilesystem, name: string, error: unknown): Promise<boolean> {
  if (!error || typeof error !== "object" || !("errno" in error) || error.errno !== ERRNO_EXIST) return false;
  const entry = await filesystem.lookup(name).catch(() => undefined);
  if (!entry) return false;
  if (entry.kind !== "file") throw new BunWasmExecutableConflictError(name);
  return true;
}

export async function rollbackExecutables(filesystem: InstallerFilesystem, created: string[]): Promise<void> {
  const results = await Promise.allSettled(
    Array.from(created).reverse().map((name) => filesystem.remove(name, { ifContent: executableMarker })),
  );
  const errors = results
    .filter((r): r is PromiseRejectedResult => r.status === "rejected")
    .map((r) => r.reason);
  if (errors.length > 0) {
    throw errors.length === 1 ? errors[0] : new AggregateError(errors, "Executable marker rollback failed");
  }
}
