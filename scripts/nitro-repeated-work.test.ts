import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { promises as fs } from "node:fs";
import { join, resolve } from "node:path";
import { createNitroWorkScope } from "../crates/bunwasm-runtime/src/adapters/nitro_repeated_work.ts";

let scratch = "";
afterAll(() => {
  if (!scratch) return;
  rmSync(scratch, { recursive: true, force: true });
  expect(existsSync(scratch)).toBe(false);
  if (process.env.BUNWASM_NITRO_RESULT) writeFileSync(process.env.BUNWASM_NITRO_RESULT, JSON.stringify({ scratch, scratchAbsent: !existsSync(scratch) }, null, 2));
});
const digest = (source: string | Uint8Array) => createHash("sha256").update(source).digest("hex");
const originalHash = "4eeadbd64176685d33641e7b0c57df55235d7aed2c74321a727cb8b148f06f83";
let source = "";
let original = "";
let binary = "";

function command(args: string[]): string {
  const result = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe", timeout: 90_000 });
  if (result.exitCode !== 0) throw new Error(`${args[0]} failed: ${result.stderr}`);
  return result.stdout.toString();
}

function adapt(path = original): string {
  const output = join(scratch, "adapted.mjs");
  command([binary, path, output]);
  return readFileSync(output, "utf8");
}

beforeAll(async () => {
  scratch = mkdtempSync(join(process.env.TMPDIR ?? "/work/tmp", "bun-wasm-nitro-work-test-"));
  const archive = join(scratch, "nitropack.tgz");
  const retained = process.env.BUNWASM_NITRO_ARCHIVE;
  if (retained) copyFileSync(retained, archive);
  else {
    const response = await fetch("https://registry.npmjs.org/nitropack/-/nitropack-2.12.6.tgz", { signal: AbortSignal.timeout(30_000) });
    expect(response.ok).toBe(true);
    writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
  }
  expect(digest(readFileSync(archive))).toBe("ef181a2502534dfc841c0820cbf30ac888ca08a1cad3dc3dcaa4868b96c5d082");
  const packageDir = join(scratch, "node_modules/nitropack");
  mkdirSync(packageDir, { recursive: true });
  command(["tar", "-xzf", archive, "--strip-components=1", "-C", packageDir, "package/dist/rollup/index.mjs"]);
  original = join(packageDir, "dist/rollup/index.mjs");
  source = readFileSync(original, "utf8");
  expect(digest(source)).toBe(originalHash);
  const fixture = resolve(import.meta.dir, "fixtures/nitro-repeated-work-adapter.rs");
  writeFileSync(join(scratch, "Cargo.toml"), `[package]\nname = "nitro-work-check"\nversion = "0.0.0"\nedition = "2024"\n[workspace]\n[dependencies]\nsha2 = "=0.10.9"\n[[bin]]\nname = "nitro-work-check"\npath = ${JSON.stringify(fixture)}\n`);
  command(["cargo", "build", "--quiet", "-j", "4", "--manifest-path", join(scratch, "Cargo.toml"), "--target-dir", join(scratch, "target")]);
  binary = join(scratch, "target/debug/nitro-work-check");
}, 120_000);

test("exact modern Nitro source is the only adapter target and generated helper is current", () => {
  command(["bun", resolve(import.meta.dir, "generate-nitro-repeated-work.ts"), "--check"]);
  const adapted = adapt();
  expect(adapted).not.toBe(source);
  const factory = readFileSync(resolve(import.meta.dir, "../crates/bunwasm-runtime/src/adapters/nitro_repeated_work.inc"), "utf8").trimEnd();
  const expected = source.replace("      const usedAliases = {};", `      const usedAliases = {}; const _bunwasmWork = (${factory})(promises);`)
    .replace("          await promises.mkdir(dirname(dst), { recursive: true });\n          await promises.copyFile(src, dst);", "          await _bunwasmWork.mkdir(dirname(dst));\n          await promises.copyFile(src, dst);");
  expect(adapted).toBe(expected);
  expect(adapted.split("\n").length).toBe(source.split("\n").length);
  expect(adapted).toContain('const _resolveTracedPath = (p) => promises.realpath(resolve(opts.traceOptions?.base || ".", p));');
  expect(adapted.split("await promises.copyFile(src, dst);")).toHaveLength(source.split("await promises.copyFile(src, dst);").length);
  expect(adapted.slice(adapted.indexOf("function externals(opts)"))).toBe(source.slice(source.indexOf("function externals(opts)")));
  writeFileSync(original, source + "\n");
  expect(adapt()).toBe(source + "\n");
  writeFileSync(original, source);
  const unrelated = join(scratch, "index.mjs");
  writeFileSync(unrelated, source);
  expect(adapt(unrelated)).toBe(source);
  writeFileSync(original, adapted);
  expect(adapt()).toBe(adapted);
  writeFileSync(original, source);
});

test("in-flight realpath caching fails an ordered symlink mutation and must stay disabled", async () => {
  const directory = join(scratch, "aliases");
  await fs.mkdir(directory);
  await fs.writeFile(join(directory, "one"), "one");
  await fs.writeFile(join(directory, "two"), "two");
  await fs.symlink("one", join(directory, "link"));
  const pending = new Map<string, Promise<string>>();
  function unsafeRealpath(path: string): Promise<string> {
    const previous = pending.get(path);
    if (previous) return previous;
    const operation = Promise.resolve(realpathSync(path)).finally(() => pending.delete(path));
    pending.set(path, operation);
    return operation;
  }
  const key = join(directory, "link");
  const first = unsafeRealpath(key);
  unlinkSync(key);
  symlinkSync("two", key);
  const stale = unsafeRealpath(key);
  const uncached = Promise.resolve(realpathSync(key));
  expect(await first).toBe(join(directory, "one"));
  expect(await stale).toBe(join(directory, "one"));
  expect(await uncached).toBe(join(directory, "two"));
});

test("separate output aliases and package versions retain their own directory keys", async () => {
  const directory = join(scratch, "versions");
  const first = join(directory, "v1/node_modules/pkg");
  const second = join(directory, "v2/node_modules/pkg");
  await fs.mkdir(first, { recursive: true });
  await fs.mkdir(second, { recursive: true });
  await fs.symlink(first, join(directory, "alias1"));
  await fs.symlink(first, join(directory, "alias2"));
  let calls = 0;
  const scope = createNitroWorkScope({ ...fs, mkdir(path, options) { calls++; return fs.mkdir(path, options); } });
  await Promise.all([scope.mkdir(first), scope.mkdir(second), scope.mkdir(join(directory, "alias1")), scope.mkdir(join(directory, "alias2"))]);
  expect(calls).toBe(4);
  await scope.mkdir(first);
  expect(calls).toBe(4);
});

test("successful directory reuse observes removal, replacement and errors", async () => {
  let calls = 0;
  const scope = createNitroWorkScope({ ...fs, mkdir(path, options) { calls++; return fs.mkdir(path, options); } });
  const directory = join(scratch, "output/nested");
  await Promise.all([scope.mkdir(directory), scope.mkdir(directory)]);
  await scope.mkdir(directory);
  expect(calls).toBe(1);
  await fs.rm(directory, { recursive: true });
  await scope.mkdir(directory);
  expect(calls).toBe(2);
  await fs.rm(directory, { recursive: true });
  await fs.writeFile(directory, "file at destination");
  await expect(scope.mkdir(directory)).rejects.toHaveProperty("code", "EEXIST");
  await fs.unlink(directory);
  await scope.mkdir(directory);
  expect(calls).toBe(4);
  const other = join(scratch, "other-output/nested");
  await scope.mkdir(other);
  expect(calls).toBe(5);
});

test("same-turn changes are visible before a prior mkdir promise has settled", async () => {
  const directory = join(scratch, "same-turn");
  let calls = 0;
  const scope = createNitroWorkScope({ ...fs, async mkdir(path, options) { calls++; return mkdirSync(path, options); } });
  const first = scope.mkdir(directory);
  rmSync(directory, { recursive: true });
  const second = scope.mkdir(directory);
  await Promise.all([first, second]);
  expect(calls).toBe(2);
  expect((await fs.stat(directory)).isDirectory()).toBe(true);
  const freshScope = createNitroWorkScope({ ...fs, async mkdir(path, options) { calls++; return mkdirSync(path, options); } });
  await freshScope.mkdir(directory);
  expect(calls).toBe(3);
});

test("a rejected mkdir promise preserves its error and cannot poison the next call", async () => {
  const directory = join(scratch, "failed-then-created");
  const error = new Error("injected mkdir failure");
  let calls = 0;
  const scope = createNitroWorkScope({ ...fs, async mkdir(path, options) {
    calls++;
    if (calls === 1) throw error;
    return fs.mkdir(path, options);
  } });
  const first = scope.mkdir(directory);
  const second = scope.mkdir(directory);
  await expect(first).rejects.toBe(error);
  await second;
  expect(calls).toBe(2);
  expect((await fs.stat(directory)).isDirectory()).toBe(true);
});

test("output symlink retargeting is checked again and non-directory errors stay visible", async () => {
  const directory = join(scratch, "output-links");
  await fs.mkdir(directory);
  await fs.mkdir(join(directory, "target"));
  await fs.writeFile(join(directory, "file"), "not a directory");
  const alias = join(directory, "alias");
  await fs.symlink("target", alias);
  const scope = createNitroWorkScope(fs);
  await scope.mkdir(alias);
  await fs.unlink(alias);
  await fs.symlink("file", alias);
  await expect(scope.mkdir(alias)).rejects.toHaveProperty("code", "EEXIST");
  await fs.unlink(alias);
  await fs.symlink("target", alias);
  await scope.mkdir(alias);
});

test("copying is always performed and reads source changes after classification", async () => {
  const directory = join(scratch, "copy-source");
  await fs.mkdir(directory);
  const input = join(directory, "source");
  const output = join(scratch, "copy-output/target");
  const scope = createNitroWorkScope(fs);
  await fs.writeFile(input, "before");
  expect(await fs.realpath(input)).toBe(input);
  await scope.mkdir(join(scratch, "copy-output"));
  await fs.copyFile(input, output);
  await fs.writeFile(input, "after");
  await scope.mkdir(join(scratch, "copy-output"));
  await fs.copyFile(input, output);
  expect(await fs.readFile(output, "utf8")).toBe("after");
  await fs.unlink(input);
  await expect(fs.copyFile(input, output)).rejects.toHaveProperty("code", "ENOENT");
});
