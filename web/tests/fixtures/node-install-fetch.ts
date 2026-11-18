import { installCliFetch } from "../../scripts/node-install-net.ts";

const HOST_CALL_FD = 0x7fffb0b0;
const AGAIN = -2;
const ERROR = -1;
const mode = process.argv[2];
const url = process.argv[3];
if (!mode || !url) throw new Error("mode and URL are required");

const memory = new WebAssembly.Memory({ initial: 1 });
const instance = { exports: { memory, bun_wasm_host_slots: () => 0 } };
const imports = { wasi_snapshot_preview1: { sock_send() { return 52; } } };
const wake = new Int32Array(new SharedArrayBuffer(4));
const adapter = installCliFetch(imports, () => instance, wake);
adapter.install();
const view = new DataView(memory.buffer);
const result = new Int32Array(memory.buffer, 32, 1);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function call(slot: number, a = 0, b = 0, c = 0, d = 0): number {
  view.setInt32(0, slot, true);
  view.setInt32(4, a, true);
  view.setInt32(8, b, true);
  view.setInt32(12, c, true);
  view.setInt32(16, d, true);
  imports.wasi_snapshot_preview1.sock_send(HOST_CALL_FD, 0, 20, 0, 32);
  return result[0] ?? 0;
}

function writeJson(pointer: number, value: unknown): number {
  const bytes = encoder.encode(JSON.stringify(value));
  new Uint8Array(memory.buffer, pointer, bytes.length).set(bytes);
  return bytes.length;
}

function startRequest(requestUrl: string): number {
  const metadata = writeJson(64, { url: requestUrl, method: "GET", headers: [], redirect: "follow", credentialPolicy: "package" });
  return call(1, 64, metadata, 0, 0);
}

function waitForHead(id: number): string {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    call(0, 250);
    const length = call(2, 4096, 8192);
    if (length > 0) return decoder.decode(new Uint8Array(memory.buffer, 4096, length));
  }
  throw new Error("timed out waiting for response head");
}

function readBody(id: number, capacity: number): { status: number; bytes: string } {
  const length = call(3, 12288, capacity);
  if (length === AGAIN) return { status: AGAIN, bytes: "" };
  if (length === ERROR) return { status: ERROR, bytes: "" };
  if (length === 0) return { status: 0, bytes: "" };
  return { status: length, bytes: decoder.decode(new Uint8Array(memory.buffer, 12288, length)) };
}

function close(id: number): void {
  call(5, id);
  adapter.dispose();
}

async function run(): Promise<void> {
  const id = startRequest(`${url}/${mode}`);
  await new Promise<void>(resolve => setTimeout(resolve, 250));
  if (mode === "close") {
    close(id);
    console.log("closed");
    return;
  }
  const head = waitForHead(id);
  console.log(`head:${head.includes("200") ? "ok" : "bad"}`);
  if (mode === "progress") {
    const first = readBody(id, 3);
    if (first.status <= 0) throw new Error(`first read returned ${first.status}`);
    console.log(`first-read:${first.bytes}`);
    while (true) {
      call(0, 250);
      const next = readBody(id, 64 * 1024);
      if (next.status === 0) break;
      if (next.status === ERROR) throw new Error("progress response failed");
      if (next.status === AGAIN) continue;
    }
    console.log("eof");
    close(id);
    return;
  }
  if (mode === "large") {
    const first = readBody(id, 64 * 1024);
    if (first.status !== 64 * 1024) throw new Error(`packet was ${first.status} bytes`);
    console.log(`first-packet:${first.status}`);
    let total = first.status;
    while (true) {
      call(0, 250);
      const next = readBody(id, 64 * 1024);
      if (next.status === 0) break;
      if (next.status === ERROR) throw new Error("large response failed");
      if (next.status === AGAIN) continue;
      total += next.status;
    }
    console.log(`total:${total}`);
    close(id);
    return;
  }
  if (mode === "error") {
    const first = readBody(id, 64 * 1024);
    if (first.status !== 3 || first.bytes !== "abc") throw new Error(`unexpected error prefix ${first.status}:${first.bytes}`);
    console.log("error-prefix:abc");
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      call(0, 250);
      const next = readBody(id, 64 * 1024);
      if (next.status === ERROR) {
        const errorLength = call(10, 16384, 2048);
        const error = decoder.decode(new Uint8Array(memory.buffer, 16384, errorLength));
        if (!error.includes("body failure")) throw new Error(`unexpected error ${error}`);
        console.log("error-after-buffer");
        close(id);
        return;
      }
    }
    throw new Error("timed out waiting for body error");
  }
  if (mode === "grow") {
    memory.grow(1);
    const next = readBody(id, 64 * 1024);
    if (next.status !== 3 || next.bytes !== "grow") throw new Error(`unexpected grown-memory read ${next.status}:${next.bytes}`);
    console.log("memory-growth");
    close(id);
    return;
  }
  throw new Error(`unknown mode ${mode}`);
}

try {
  await run();
} finally {
  adapter.dispose();
}
