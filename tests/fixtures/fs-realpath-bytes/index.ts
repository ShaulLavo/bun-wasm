import fs from "node:fs";
import { join } from "node:path";

// A canonical path is bytes, as the link targets it follows are. A link whose target is a
// byte that is not UTF-8 and names nothing is dangling: every realpath form fails with ENOENT,
// as on Linux, and never answers with the link's own name.
const base = join(process.cwd(), "realpath-bytes");
fs.rmSync(base, { recursive: true, force: true });
fs.mkdirSync(base);
const gone = join(base, "gone");
fs.symlinkSync(Buffer.of(0xff), gone);
const attempt = async (run: () => unknown) => {
  try { return `resolved ${String(await run())}`; } catch (error) { return (error as NodeJS.ErrnoException).code; }
};
console.log("native", await attempt(() => fs.realpathSync.native(gone, "buffer")));
console.log("native string", await attempt(() => fs.realpathSync.native(gone)));
console.log("promises", await attempt(() => fs.promises.realpath(gone, "buffer")));
console.log("callback", await attempt(() => new Promise((resolve, reject) => {
  fs.realpath.native(gone, "buffer", (error, real) => error ? reject(error) : resolve(real));
})));
console.log("readlink", fs.readlinkSync(gone, "hex"));

// A link target given as a DataView or an ArrayBuffer is stored as its bytes, as Bun does, and a
// NUL among them is rejected. Node takes only strings, Buffers and URLs.
const view = Uint8Array.of(0x00, 0x61, 0xff, 0x00);
const targets: [string, DataView | ArrayBuffer][] = [
  ["dataview", new DataView(view.buffer, 1, 2)],
  ["arraybuffer", Uint8Array.of(0x61, 0xff).buffer],
  ["dataview nul", new DataView(view.buffer, 1, 3)],
  ["arraybuffer nul", Uint8Array.of(0x61, 0x00, 0x62).buffer],
];
for (const [name, target] of targets) {
  const at = join(base, name.replace(" ", "-"));
  try {
    fs.symlinkSync(target as unknown as string, at);
    console.log(name, fs.readlinkSync(at, "hex"));
  } catch (error) {
    console.log(name, (error as NodeJS.ErrnoException).code, fs.existsSync(at));
  }
}

fs.rmSync(base, { recursive: true });
console.log("removed", fs.existsSync(base));
