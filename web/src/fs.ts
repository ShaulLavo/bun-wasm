// Direct memory backend for host unit tests and standalone non-worker consumers.
// Browser pages and guests use shared-fs.ts and the runtime filesystem client instead.
export { MemFS, normalize } from "waffle/adapter/worker";

const decoder = new TextDecoder();
export function decode(data: Uint8Array): string {
  return decoder.decode(data);
}
