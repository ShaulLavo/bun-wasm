import fs from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

// A canonical path is bytes, as the link targets it follows are, and need not be UTF-8. The
// "buffer" encoding returns those bytes; a string decodes them, UTF-8 by default, as Node does.
const base = join(process.cwd(), "realpath-bytes");
fs.rmSync(base, { recursive: true, force: true });
fs.mkdirSync(base);
const prefix = fs.realpathSync.native(base, "buffer");
const raw = Buffer.concat([Buffer.from("raw"), Buffer.of(0xff), Buffer.from(".cjs")]);
// Raw 0xff and literal U+FFFD name different files.
fs.writeFileSync(Buffer.concat([Buffer.from(base + "/"), raw]), "module.exports = 'raw 0xff';");
fs.writeFileSync(join(base, "raw�.cjs"), "module.exports = 'U+FFFD';");
fs.symlinkSync(raw, join(base, "live.cjs"));
fs.symlinkSync(Buffer.of(0xff), join(base, "gone"));
const live = join(base, "live.cjs");
const gone = join(base, "gone");

/** The canonical path below `base`, as hex, or the error code. */
const below = (real: Buffer) => real.subarray(0, prefix.length).equals(prefix) ? real.subarray(prefix.length).toString("hex") : `outside ${real.toString("hex")}`;
const attempt = async (run: () => Buffer | Promise<Buffer>) => {
  try { return below(await run()); } catch (error) { return (error as NodeJS.ErrnoException).code; }
};
const callback = (path: string) => new Promise<Buffer>((resolve, reject) => {
  fs.realpath.native(path, "buffer", (error, real) => error ? reject(error) : resolve(real));
});
for (const [name, path] of [["live", live], ["gone", gone]]) {
  console.log(name, "native", await attempt(() => fs.realpathSync.native(path, "buffer")));
  console.log(name, "promises", await attempt(() => fs.promises.realpath(path, "buffer")));
  console.log(name, "callback", await attempt(() => callback(path)));
}
console.log("live string", JSON.stringify(fs.realpathSync.native(live).slice(prefix.length)));
console.log("live hex", fs.realpathSync.native(live, "hex") === Buffer.concat([prefix, Buffer.from("/"), raw]).toString("hex"));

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

// require through the link loads the file the link names. Bun and Node decode the canonical
// path as a string first, so they read raw�.cjs instead.
const require = createRequire(join(base, "index.cjs"));
try {
  console.log("require", require("./live.cjs"));
} catch (error) {
  console.log("require", (error as NodeJS.ErrnoException).code);
}

fs.rmSync(base, { recursive: true });
console.log("removed", fs.existsSync(base));
