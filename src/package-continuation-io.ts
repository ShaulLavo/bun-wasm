import type { DescriptorTable, Resource } from "waffle/adapter/worker";
import { FilesystemClient } from "waffle/adapter/host";
import { shareFileResource, withFileOffset } from "waffle/adapter/worker";
import { CommandStdioError } from "waffle";

/** Restricted CommandStdio adaptation: one awaited stderr writer shares its process's FS client. */
export class ContinuationIO {
  constructor(private readonly table: DescriptorTable, readonly filesystem: FilesystemClient, private readonly abort: AbortSignal) {}

  check(): void { if (this.abort.aborted) throw new CommandStdioError("CANCELED"); }
  private resource(): Exclude<Resource, { kind: "directory" }> {
    this.check();
    const descriptor = this.table.get(2);
    if (!descriptor || !(descriptor.rightsBase & 64n) || descriptor.resource.kind === "directory") throw new CommandStdioError("EBADF");
    return descriptor.resource;
  }

  async write(text: string): Promise<void> {
    const bytes = new TextEncoder().encode(text);
    let offset = 0;
    while (offset < bytes.length) {
      const count = await this.transfer(bytes.subarray(offset, offset + 65536));
      if (!count) throw new CommandStdioError("EIO", "Output accepted no bytes");
      offset += count;
    }
    this.resource();
  }

  private async transfer(bytes: Uint8Array): Promise<number> {
    for (;;) {
      const resource = this.resource();
      if (resource.kind === "file") {
        if (resource.append) {
          const res = await this.filesystem.appendAsync(resource.handle, bytes);
          resource.offset = res.offset;
          return res.written;
        }
        const written = await this.filesystem.writeAsync(resource.handle, bytes, resource.offset);
        if (written > 0) resource.offset += written;
        return written;
      }
      const words = resource.notification ? [resource.notification] : [];
      const observed = words.map(word => Atomics.load(word, 0));
      const count = resource.tryWrite?.([bytes]);
      this.check();
      if (count === undefined) throw new CommandStdioError("EIO", "Nonblocking I/O is unavailable");
      if (count >= 0) return count;
      if (count !== -6) throw ioError(count);
      if (!words.length) throw new CommandStdioError("EIO", "I/O has no readiness notification");
      await this.ready(words, observed);
    }
  }

  private async ready(words: Int32Array[], observed: number[]): Promise<void> {
    this.check();
    const cancelled = Promise.withResolvers<void>();
    const cancel = () => { cancelled.resolve(); for (const word of words) Atomics.notify(word, 0); };
    this.abort.addEventListener("abort", cancel, { once: true });
    try {
      const waits: unknown[] = words.map((word, index) => Atomics.waitAsync(word, 0, observed[index] ?? 0).value);
      if (this.abort.aborted) cancel();
      await Promise.race(waits.concat([cancelled.promise]));
      for (const word of words) Atomics.notify(word, 0);
      this.check();
    } finally { this.abort.removeEventListener("abort", cancel); }
  }

  async settle(): Promise<void> {
    this.filesystem.dispose();
  }
}

function ioError(count: number): CommandStdioError {
  if (count === -64) return new CommandStdioError("EPIPE");
  if (count === -8 || count === -76) return new CommandStdioError("EBADF");
  if (count === -11) return new CommandStdioError("CANCELED");
  return new CommandStdioError("EIO", `I/O failed with errno ${-count}`);
}
