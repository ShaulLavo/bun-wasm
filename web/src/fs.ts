export { normalize } from "waffle/adapter/worker";

const decoder = new TextDecoder();
export function decode(data: Uint8Array): string {
  return decoder.decode(data);
}
