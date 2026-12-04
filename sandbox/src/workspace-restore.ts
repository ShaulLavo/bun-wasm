import type { Runtime } from "waffle";
import type { WorkspaceIndexStore } from "./workspace-index";
import { APP, RESTORE_MARKER, SEED_MARKER, type SourceSnapshot } from "./workspace-source";
import { raceAbort } from "../../web/src/settle";

type Filesystem = Pick<Runtime["filesystem"], "lookup" | "remove" | "mkdirp" | "writeFile" | "readFile" | "flush">;
/** The runtime's mounts. Root entries that are mount points (`/dev`, `/proc`, `/tmp`) belong to it, not the workspace. */
type Mounts = Pick<Runtime["mounts"], "list">;

export interface RestoreSourceOptions {
  signal?: AbortSignal;
  beforeFirstMutation?: () => void;
}

const decoder = new TextDecoder();

/** Caller serializes restore and explicit reset with the template lock. */
export async function restoreSource(
  fs: Filesystem,
  mounts: Mounts,
  index: WorkspaceIndexStore,
  template: string,
  options: RestoreSourceOptions = {},
): Promise<void> {
  const { signal, beforeFirstMutation } = options;
  signal?.throwIfAborted();
  const snapshot = await raceAbort(index.source(template), signal);
  if (!snapshot) return;
  if (await raceAbort(fs.lookup(SEED_MARKER), signal)) {
    const restoredId = await raceAbort(fs.readFile(RESTORE_MARKER), signal);
    if (restoredId && decoder.decode(restoredId) === snapshot.id) {
      beforeFirstMutation?.();
      await acknowledge(fs, index, snapshot);
    }
    return;
  }
  const root = await raceAbort(fs.lookup("/"), signal);
  if (root?.kind !== "dir") throw new Error("Cannot restore source without a filesystem root");
  const mounted = new Set(Array.from(mounts.list(), mount => decoder.decode(mount.at)));
  const rootNames = Array.from(root.children.keys(), String).filter(name => !mounted.has(`/${name}`));
  signal?.throwIfAborted();
  beforeFirstMutation?.();
  await replaceTree(fs, snapshot, rootNames);
  await acknowledge(fs, index, snapshot);
}

async function replaceTree(fs: Filesystem, snapshot: SourceSnapshot, rootNames: readonly string[]): Promise<void> {
  for (const name of rootNames) await fs.remove(`/${name}`);
  const entries = snapshot.entries.toSorted((a, b) => a.path.split("/").length - b.path.split("/").length);
  for (const entry of entries) {
    if (entry.kind === "dir") await fs.mkdirp(entry.path);
    else await fs.writeFile(entry.path, entry.data);
  }
  await fs.mkdirp(APP);
  await fs.writeFile(RESTORE_MARKER, snapshot.id);
  await fs.mkdirp(SEED_MARKER);
}

async function acknowledge(fs: Filesystem, index: WorkspaceIndexStore, snapshot: SourceSnapshot): Promise<void> {
  await fs.flush();
  await index.restored(snapshot.template, snapshot.id, Date.now());
}
