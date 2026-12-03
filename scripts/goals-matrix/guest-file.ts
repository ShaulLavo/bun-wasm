type Closable = { close(): Promise<void> };
/** An open guest file: the calls a reader makes on `RootedFilesystem.open`'s result. */
export interface GuestFile extends Closable {
  stat(): Promise<{ readonly kind: string; readonly size: bigint }>;
  read(into: Uint8Array, options: { readonly offset: bigint }): Promise<number>;
}
export interface GuestRoot extends Closable {
  open(path: string, options: { readonly access: "read" }): Promise<GuestFile>;
}
/** The part of the page filesystem (`runtime.filesystem.root`) the readers use. */
export interface GuestRoots {
  root(path: string, options: { readonly symlinks: "reject" }): Promise<GuestRoot>;
}

export interface GuestFileRead {
  readonly bytes: Uint8Array;
  readonly size: number;
  readonly offset: number;
  /** The size once the read finished; a different value means the file changed during the read. */
  readonly sizeAfter: number;
}

/**
 * Reads bounded slices of guest files for diagnostics. Each file opens under a root at its parent
 * that refuses symlinks anywhere, the root path included, so no path component can redirect the
 * read; the open file then pins the checked inode. `close` cancels every pending call and releases
 * every root and file, including ones that finish opening afterwards.
 */
export class GuestFileReader {
  private readonly handles: Closable[] = [];
  private closed = false;
  private rejectCancelled: (reason: Error) => void = () => {};
  private readonly cancelled = new Promise<never>((_resolve, reject) => { this.rejectCancelled = reject; });

  constructor(private readonly fs: GuestRoots | undefined, private readonly active: () => void) {
    void this.cancelled.catch(() => {});
  }

  async read(path: string, limit: number, tail: boolean): Promise<GuestFileRead> {
    const slash = path.lastIndexOf("/");
    if (!path.startsWith("/") || slash === path.length - 1) throw new Error("Guest path must name a file");
    const fs = this.fs;
    if (!fs) throw new Error("Guest filesystem unavailable");
    const root = await this.open(() => fs.root(path.slice(0, slash) || "/", { symlinks: "reject" }));
    const file = await this.open(() => root.open(path.slice(slash + 1), { access: "read" }));
    const before = await this.call(() => file.stat());
    if (before.kind !== "file") throw new Error("Guest path is not a regular file");
    const size = Number(before.size);
    const offset = tail ? Math.max(0, size - limit) : 0;
    const buffer = new Uint8Array(limit);
    const count = await this.call(() => file.read(buffer, { offset: BigInt(offset) }));
    const after = await this.call(() => file.stat());
    return { bytes: buffer.subarray(0, count), size, offset, sizeAfter: Number(after.size) };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectCancelled(new Error("Guest file reader closed"));
    for (const handle of this.handles.splice(0)) void handle.close().catch(() => {});
  }

  private async call<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed) throw new Error("Guest file reader closed");
    this.active();
    return Promise.race([operation(), this.cancelled]);
  }

  private async open<T extends Closable>(operation: () => Promise<T>): Promise<T> {
    if (this.closed) throw new Error("Guest file reader closed");
    this.active();
    const pending = operation();
    void pending.then(handle => this.adopt(handle), () => {});
    return Promise.race([pending, this.cancelled]);
  }

  /** Keeps a handle for `close`; one that arrives after close is released at once. */
  private adopt(handle: Closable): void {
    if (!this.closed) { this.handles.push(handle); return; }
    void handle.close().catch(() => {});
  }
}
