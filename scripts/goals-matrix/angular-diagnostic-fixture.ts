import { guestFilesystemFixture } from "./guest-filesystem-fixture";

export const diagnosticPath = "/tmp/ng-9kxMAf/angular-errors.log";
/** `replacement` swaps `path` for a symlink to private data right after the reader opens the diagnostic. */
export type DiagnosticFixture = { contents?: string; missing?: boolean; symlink?: string; stalled?: boolean; replacement?: string };
const PRIVATE = "PRIVATE FILE MUST NOT BE READ";

/** A symlink at the diagnostic's own path aims at a private file; one at a parent aims at a private directory tree. */
function privateTarget(path: string): string {
  return path === diagnosticPath ? "/home/user/private.txt" : "/home/user";
}

export async function diagnosticFilesystem(config: DiagnosticFixture) {
  const fs = await guestFilesystemFixture();
  const privateFiles = Object.fromEntries(["/home/user/private.txt", "/home/user/angular-errors.log", "/home/user/ng-9kxMAf/angular-errors.log"].map(path => [path, PRIVATE]));
  await fs.mkdir("/tmp/ng-9kxMAf");
  await fs.write(privateFiles);
  if (!config.missing) await fs.write({ [diagnosticPath]: config.contents ?? "RangeError: Maximum call stack size exceeded\n    at ajv/dist/compile/codegen/index.js:181:24" });
  const expected = await fs.inode(diagnosticPath) ?? -1n;
  if (config.symlink) await fs.symlink(config.symlink, privateTarget(config.symlink));
  let replaced = false;
  const replacement = config.replacement;
  if (replacement) fs.afterOpen(diagnosticPath, async ({ symlink }) => { await symlink(replacement, privateTarget(replacement)); replaced = true; });
  if (config.stalled) fs.stall();
  return {
    operations: fs.operations,
    readInodes: () => fs.reads.map(read => read.ino),
    ranges: () => fs.reads.map(read => [read.length, read.offset]),
    expected, replaced: () => replaced, disposed: fs.disposed,
    filesystem: fs.filesystem,
    close: fs.close,
  };
}
