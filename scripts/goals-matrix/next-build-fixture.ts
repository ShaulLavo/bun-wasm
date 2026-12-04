import { guestFilesystemFixture } from "./guest-filesystem-fixture";
import type { nextBuildFiles } from "./next-build-files";

export const privatePath = "/home/user/private.txt";

/** Next's build output beside a private file, on Waffle's real in-process kernel. */
export async function nextBuildFilesystem() {
  const fs = await guestFilesystemFixture();
  await fs.mkdir("/home/user/.next/diagnostics");
  await fs.write({ [privatePath]: "PRIVATE MUST NOT BE READ" });
  return {
    ...fs,
    write: (files: Partial<Record<typeof nextBuildFiles[number]["path"], string>>) => fs.write(files as Record<string, string>),
    /** Replaces `path`, file or directory, with a symlink at the private file. */
    symlink: (path: string) => fs.symlink(path, privatePath),
    /** Swaps `replaced`, file or directory, for a symlink at the private file right after the reader opens `opened`. */
    replaceAfterOpen: (opened: string, replaced: string) => fs.afterOpen(opened, ({ symlink }) => symlink(replaced, privatePath)),
  };
}
