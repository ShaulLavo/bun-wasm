// Offset-sensitive payloads shared by the target fixture and the driver. Every 4-byte word is
// a bijection of its index, so a reordered, dropped or duplicated chunk changes the digest.
import { createHash } from "node:crypto";

const MULTIPLIER = 0x9e3779b1;

export function payload(size: number, seed: number): Uint8Array {
  const words = new Uint32Array(Math.ceil(size / 4));
  for (let index = 0; index < words.length; index++) words[index] = (Math.imul(index, MULTIPLIER) ^ seed) >>> 0;
  return new Uint8Array(words.buffer, 0, size);
}

export function payloadDigest(size: number, seed: number): string {
  return createHash("sha256").update(payload(size, seed)).digest("hex");
}
