import { createTestFilesystem } from "waffle/testing/filesystem";
import type { GuestFile, GuestRoot, GuestRoots } from "./guest-file";

type Kernel = Awaited<ReturnType<typeof createTestFilesystem>>;
type Rooted = Awaited<ReturnType<Kernel["root"]>>;
type Opened = Awaited<ReturnType<Rooted["open"]>>;

export interface ReadRecord { readonly path: string; readonly ino: bigint; readonly length: number; readonly offset: number }

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Waffle's real kernel (in process, memory root) behind the page's `root` call, recording what a
 * reader does. Setup writes queue in order and every page call waits for them, so a test that
 * writes and then lets a reader run never races its own setup. `afterOpen` runs a one-shot
 * mutation right after the reader opens a path, to prove the open file stays pinned.
 */
export async function guestFilesystemFixture() {
  const kernel = await createTestFilesystem();
  const writer = await kernel.root("/");
  let queue: Promise<void> = Promise.resolve();
  const operations: string[] = [];
  const reads: ReadRecord[] = [];
  const handles: { closed: boolean }[] = [];
  const stalls: (() => void)[] = [];
  const opened = new Map<string, () => Promise<void>>();
  let stalled = false, stalledReads = 0, pending = 0, delivering = false;

  function enqueue(action: (root: Rooted) => Promise<void>): Promise<void> {
    queue = queue.then(() => action(writer));
    return queue;
  }
  /** Counts a page call until its result has reached the reader and the reader's next turn ran. */
  async function tracked<T>(call: () => Promise<T>): Promise<T> {
    pending++;
    try { return await call(); }
    finally {
      pending--;
      delivering = true;
      setTimeout(() => { delivering = false; }, 0);
    }
  }
  function file(path: string, real: Opened, ino: bigint): GuestFile {
    const handle = { closed: false };
    handles.push(handle);
    const stall = Promise.withResolvers<never>();
    void stall.promise.catch(() => {});
    return {
      stat: () => tracked(() => { operations.push("stat"); return real.stat(); }),
      read: (into, options) => tracked(async () => {
        operations.push("read");
        reads.push({ path, ino, length: into.length, offset: Number(options.offset) });
        if (stalled) { stalledReads++; stalls.push(() => stall.reject(new Error("stalled read released"))); return stall.promise; }
        // The reader's buffer may come from another realm; copy through one of ours.
        const bytes = new Uint8Array(into.length);
        const count = await real.read(bytes, options);
        into.set(bytes.subarray(0, count));
        return count;
      }),
      close: async () => { handle.closed = true; stall.reject(new Error("file closed")); await real.close(); },
    };
  }
  function root(directory: string, real: Rooted): GuestRoot {
    const handle = { closed: false };
    handles.push(handle);
    return {
      open: (name, options) => tracked(async () => {
        const path = `${directory === "/" ? "" : directory}/${name}`;
        operations.push(`open ${path}`);
        const openFile = await real.open(name, options);
        const { ino } = await openFile.stat();
        await afterOpen(path);
        return file(path, openFile, ino);
      }),
      close: async () => { handle.closed = true; await real.close(); },
    };
  }
  async function afterOpen(path: string): Promise<void> {
    const action = opened.get(path);
    if (!action) return;
    opened.delete(path);
    await action();
  }

  const filesystem: GuestRoots = {
    root: (path, options) => tracked(async () => {
      await queue;
      operations.push(`root ${path}`);
      return root(path, await kernel.root(path, options));
    }),
  };
  return {
    filesystem, operations, reads,
    write(files: Record<string, string>): Promise<void> {
      return enqueue(async fs => { for (const [path, text] of Object.entries(files)) await writeFile(fs, path, text); });
    },
    mkdir(path: string): Promise<void> { return enqueue(fs => fs.mkdir(path, { recursive: true })); },
    remove(path: string): Promise<void> { return enqueue(fs => removeTree(fs, path)); },
    /** Replaces `path`, file or directory, with a symlink to `target`. */
    symlink(path: string, target: string): Promise<void> {
      return enqueue(async fs => { await removeTree(fs, path); await fs.symlink(target, path); });
    },
    async inode(path: string): Promise<bigint | undefined> {
      await queue;
      return writer.stat(path, { follow: false }).then(stat => stat.ino, () => undefined);
    },
    async text(path: string): Promise<string> {
      await queue;
      return decoder.decode((await writer.readFile(path)).bytes);
    },
    afterOpen(path: string, action: (fixture: { symlink(path: string, target: string): Promise<void> }) => Promise<void>): void {
      opened.set(path, () => action({ symlink: async (at, target) => { await removeTree(writer, at); await writer.symlink(target, at); } }));
    },
    pendingAfterOpen: () => opened.size,
    stall(): void { stalled = true; },
    stalledReads: () => stalledReads,
    /** True once `count` reads have started, every page call has answered and the reader's next turn has run. */
    readsSettled: (count: number) => reads.length >= count && pending === 0 && !delivering,
    /** Every root and file the page opened is closed. */
    disposed: () => handles.every(handle => handle.closed),
    async close(): Promise<void> {
      for (const release of stalls.splice(0)) release();
      await queue.catch(() => {});
      await writer.close();
      await kernel.dispose();
    },
  };
}

async function writeFile(fs: Rooted, path: string, text: string): Promise<void> {
  const parent = path.slice(0, path.lastIndexOf("/"));
  if (parent) await fs.mkdir(parent, { recursive: true });
  const file = await fs.open(path, { access: "write", create: true, truncate: true });
  try { await file.write(encoder.encode(text)); }
  finally { await file.close(); }
}

async function removeTree(fs: Rooted, path: string): Promise<void> {
  const stat = await fs.stat(path, { follow: false }).catch(() => undefined);
  if (!stat) return;
  if (stat.kind !== "directory") { await fs.unlink(path); return; }
  const names: string[] = [];
  for await (const page of fs.readdir(path)) for (const entry of page) names.push(decoder.decode(entry.name));
  for (const name of names.filter(name => name !== "." && name !== "..")) await removeTree(fs, `${path}/${name}`);
  await fs.rmdir(path);
}
