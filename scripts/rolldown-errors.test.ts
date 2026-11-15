import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";

const scratch = mkdtempSync(join(process.env.TMPDIR ?? "/work/tmp", "bun-wasm-rolldown-errors-"));
const directory = join(scratch, "node_modules/rolldown");
const loader = join(directory, "dist/shared/binding-BXYS21Tf.mjs");
const binary = join(scratch, "target/release/rolldown-errors-check");
const output = join(scratch, "adapted.mjs");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function command(args: string[]): string {
  const result = Bun.spawnSync(args, { cwd: scratch, stdout: "pipe", stderr: "pipe", timeout: 120_000 });
  if (result.exitCode !== 0) throw new Error(`${args[0]} failed: ${result.stderr}`);
  return result.stdout.toString();
}
function adapt(path = loader): string {
  command([binary, path, output]);
  return readFileSync(output, "utf8");
}

beforeAll(async () => {
  const fixture = resolve(import.meta.dir, "fixtures/rolldown-errors-adapter.rs");
  writeFileSync(join(scratch, "Cargo.toml"), `[package]\nname = "rolldown-errors-check"\nversion = "0.0.0"\nedition = "2024"\n[workspace]\n[dependencies]\nsha2 = "=0.10.9"\n[[bin]]\nname = "rolldown-errors-check"\npath = ${JSON.stringify(fixture)}\n`);
  command(["cargo", "build", "--quiet", "--release", "--manifest-path", join(scratch, "Cargo.toml"), "--target-dir", join(scratch, "target")]);
  const response = await fetch("https://registry.npmjs.org/rolldown/-/rolldown-1.2.16.tgz", { signal: AbortSignal.timeout(30_000) });
  expect(response.ok).toBe(true);
  const archive = join(scratch, "rolldown.tgz");
  writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
  mkdirSync(directory, { recursive: true });
  command(["tar", "-xzf", archive, "--strip-components=1", "-C", directory]);
  expect(createHash("sha256").update(readFileSync(loader)).digest("hex")).toBe("87ce0808ad14e6d75ce2a7a38caa766da88f31569572b6966d19185e4df46cec");
}, 180_000);

function loadErrorChain(source: string, errors: unknown[]): unknown {
  const begin = source.indexOf("function createLoadErrorChain(errors) {");
  const end = source.indexOf("\n\tconst __napiWasiFlavors", begin);
  expect(begin).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(begin);
  return runInNewContext(`${source.slice(begin, end)}; createLoadErrorChain(errors)`, { errors, AggregateError });
}

test("the real loader preserves original binding error identities, stacks and causes", () => {
  const inner = new Error("allocation owner");
  const memory = new RangeError("Out of memory", { cause: inner });
  const thread = Object.assign(new Error("thread initialization failed"), { code: "EWORKER" });
  const errors = [memory, thread, null, "non-Error rejection"];
  const originalStack = memory.stack;
  const source = readFileSync(loader, "utf8");
  const stock = loadErrorChain(source, errors);
  expect(stock).not.toBeInstanceOf(AggregateError);
  const result = loadErrorChain(adapt(), errors);
  expect(result).toBeInstanceOf(AggregateError);
  if (!(result instanceof AggregateError)) throw new Error("Missing error aggregate");
  expect(result.errors).toEqual(errors);
  expect(result.errors[0]).toBe(memory);
  expect(result.errors[1]).toBe(thread);
  expect(memory.stack).toBe(originalStack);
  expect(memory.cause).toBe(inner);
  expect(thread.code).toBe("EWORKER");
  expect(readFileSync(loader, "utf8")).toBe(source);
});

test("only the byte-identified published loader is adapted", () => {
  const source = readFileSync(loader, "utf8");
  writeFileSync(loader, source + "\n");
  expect(adapt()).toBe(source + "\n");
  writeFileSync(loader, source);
  const other = join(directory, "binding-BXYS21Tf.mjs");
  writeFileSync(other, source);
  expect(adapt(other)).toBe(source);
  expect(adapt()).not.toBe(source);
});
