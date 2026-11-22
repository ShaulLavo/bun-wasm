import * as fs from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

const root = "fs-cp-and-modes-work";
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(root);

try {
  // 1. mkdirSync honors mode bits above 0o777 and masks lower bits by umask.
  const stickyDir = join(root, "sticky");
  fs.mkdirSync(stickyDir, { mode: 0o1777 });
  const stickyMode = fs.statSync(stickyDir).mode;
  assert.equal(stickyMode & 0o777, 0o777 & ~process.umask());
  assert.equal(stickyMode & 0o7000, 0o1000);

  // 2. chmodSync and fchmodSync apply numeric and octal string modes above 0o777.
  const chmodDir = join(root, "chmod-dir");
  fs.mkdirSync(chmodDir);
  fs.chmodSync(chmodDir, 0o1777);
  assert.equal(fs.statSync(chmodDir).mode & 0o7777, 0o1777);
  fs.chmodSync(chmodDir, "1755");
  assert.equal(fs.statSync(chmodDir).mode & 0o7777, 0o1755);

  const fchmodFile = join(root, "fchmod-file");
  fs.writeFileSync(fchmodFile, "x");
  const fd = fs.openSync(fchmodFile, "r+");
  try {
    fs.fchmodSync(fd, 0o640);
    assert.equal(fs.fstatSync(fd).mode & 0o777, 0o640);
  } finally {
    fs.closeSync(fd);
  }

  // 3. cpSync / promises.cp error paths and conflict checks.
  const srcFile = join(root, "src.txt");
  const dstFile = join(root, "dst.txt");
  fs.writeFileSync(srcFile, "src");
  fs.writeFileSync(dstFile, "dst");
  assert.throws(
    () => fs.cpSync(srcFile, dstFile, { force: false, errorOnExist: true }),
    (err: NodeJS.ErrnoException) => err.code === "ERR_FS_CP_EEXIST" && err.path === dstFile,
  );
  await assert.rejects(
    fs.promises.cp(srcFile, dstFile, { force: false, errorOnExist: true }),
    (err: NodeJS.ErrnoException) => err.code === "ERR_FS_CP_EEXIST" && err.path === dstFile,
  );

  const srcDir = join(root, "src-dir");
  const dstDir = join(root, "dst-dir");
  fs.mkdirSync(join(srcDir, "d"), { recursive: true });
  fs.writeFileSync(join(srcDir, "d", "f.txt"), "hello");
  fs.chmodSync(join(srcDir, "d", "f.txt"), 0o600);
  fs.chmodSync(join(srcDir, "d"), 0o700);

  assert.throws(
    () => fs.cpSync(srcDir, dstDir),
    (err: NodeJS.ErrnoException) => err.code === "ERR_FS_EISDIR" && err.path === srcDir,
  );

  // Copying file onto existing directory rejects with ERR_FS_CP_NON_DIR_TO_DIR even with force: true.
  const conflictDst = join(root, "conflict-dst");
  fs.mkdirSync(join(conflictDst, "d", "f.txt"), { recursive: true });
  assert.throws(
    () => fs.cpSync(srcDir, conflictDst, { recursive: true }),
    { code: "ERR_FS_CP_NON_DIR_TO_DIR" },
  );
  await assert.rejects(
    fs.promises.cp(srcDir, conflictDst, { recursive: true }),
    { code: "ERR_FS_CP_NON_DIR_TO_DIR" },
  );

  // Copying directory onto existing file rejects with ERR_FS_CP_DIR_TO_NON_DIR.
  assert.throws(
    () => fs.cpSync(srcDir, dstFile, { recursive: true }),
    { code: "ERR_FS_CP_DIR_TO_NON_DIR" },
  );

  // 4. Recursive copy preserves file and directory modes into a fresh destination.
  const preservedSync = join(root, "preserved-sync");
  fs.cpSync(srcDir, preservedSync, { recursive: true });
  assert.equal(fs.statSync(join(preservedSync, "d")).mode & 0o777, 0o700);
  assert.equal(fs.statSync(join(preservedSync, "d", "f.txt")).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(join(preservedSync, "d", "f.txt"), "utf8"), "hello");

  const preservedAsync = join(root, "preserved-async");
  await fs.promises.cp(srcDir, preservedAsync, { recursive: true });
  assert.equal(fs.statSync(join(preservedAsync, "d")).mode & 0o777, 0o700);
  assert.equal(fs.statSync(join(preservedAsync, "d", "f.txt")).mode & 0o777, 0o600);

  // 5. Symlink verbatim and dereference options with relative targets.
  const linkBase = join(root, "links");
  fs.mkdirSync(linkBase);
  fs.writeFileSync(join(linkBase, "target.txt"), "linked");
  fs.symlinkSync("target.txt", join(linkBase, "rel-link"));
  fs.cpSync(join(linkBase, "rel-link"), join(linkBase, "verbatim-copy"), { verbatimSymlinks: true });
  assert.equal(fs.lstatSync(join(linkBase, "verbatim-copy")).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(join(linkBase, "verbatim-copy")), "target.txt");
  fs.cpSync(join(linkBase, "rel-link"), join(linkBase, "deref-copy"), { dereference: true });
  assert.equal(fs.lstatSync(join(linkBase, "deref-copy")).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(join(linkBase, "deref-copy"), "utf8"), "linked");

  console.log("fs cp and modes ok");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
