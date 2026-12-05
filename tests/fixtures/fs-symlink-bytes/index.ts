import fs from "node:fs";
import { join, relative } from "node:path";

// A link target is bytes, as the kernel stores it, and need not be UTF-8. A Buffer readlink
// returns those bytes unchanged; a string readlink decodes them, UTF-8 by default, as Node does.
// `seed` makes link-bytes/from/lost\xff on the host: the target exists, but its name is no
// string a guest could pass.
const base = join(process.cwd(), "link-bytes");
fs.mkdirSync(join(base, "from"), { recursive: true });
const target = Buffer.concat([Buffer.from("lost"), Buffer.of(0xff)]);
const link = join(base, "from/link");
fs.symlinkSync(target, link);

const same = (bytes: Buffer) => `${Buffer.isBuffer(bytes)} ${bytes.toString("hex")} ${bytes.equals(target)}`;
console.log("sync buffer", same(fs.readlinkSync(link, { encoding: "buffer" })));
console.log("sync buffer string option", same(fs.readlinkSync(link, "buffer")));
console.log("promises buffer", same(await fs.promises.readlink(link, { encoding: "buffer" })));
const callback = await new Promise<Buffer>((resolve, reject) => {
  fs.readlink(link, { encoding: "buffer" }, (error, bytes) => error ? reject(error) : resolve(bytes));
});
console.log("callback buffer", same(callback));

const text = fs.readlinkSync(link);
console.log("default", typeof text, JSON.stringify(text), Buffer.from(text).toString("hex"));
console.log("hex", fs.readlinkSync(link, "hex"), "latin1", JSON.stringify(fs.readlinkSync(link, { encoding: "latin1" })));
console.log("lstat", fs.lstatSync(link).isSymbolicLink(), fs.lstatSync(link).size);
// Bun checks the path, then the encoding, then looks the link up, so a bad encoding fails even
// for a missing link, and a bad path fails before a bad encoding (Node checks the encoding first).
try { fs.readlinkSync(join(base, "missing"), "bogus" as BufferEncoding); } catch (error) { console.log("bad encoding", (error as NodeJS.ErrnoException).code); }
try { fs.readlinkSync(42 as unknown as string, "bogus" as BufferEncoding); } catch (error) { console.log("bad path first", (error as NodeJS.ErrnoException).code); }

// cp reads the target as a string, as Bun and Node do, so a byte that is not UTF-8 becomes
// U+FFFD in the copy. A relative target resolves against the link's directory unless verbatim.
// The target exists, as Node's cp fails on a dangling link where Bun's copies it.
console.log("resolves", fs.statSync(link).isFile());
fs.cpSync(link, join(base, "verbatim"), { verbatimSymlinks: true });
console.log("cp verbatim", fs.readlinkSync(join(base, "verbatim"), "hex"));
fs.cpSync(link, join(base, "resolved"));
console.log("cp resolved", JSON.stringify(relative(base, fs.readlinkSync(join(base, "resolved")))));
