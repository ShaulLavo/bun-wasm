import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "bun:test";

type Engine = "quickjs" | "jsc" | "spidermonkey" | "hermes";
const probes = {
  immediate: {
    source: `for (const name of ['missing', 'throws']) {
      try { require('./' + name + '.mjs'); }
      catch (e) { console.log(name, name === 'throws' ? e.constructor.name : !!e); }
    }`,
    expected: "missing true\nthrows Error\n",
  },
  delayed: {
    source: `try { require('./late.mjs'); } catch (e) { console.log('caught', e.constructor.name); }
      setTimeout(() => console.log('continued'), 20);`,
    expected: "caught TypeError\ncontinued\n",
  },
  pending: {
    source: `globalThis.q = new Promise((_, reject) => globalThis.rejectQ = reject);
      try { require('./then.mjs'); } catch (e) { console.log('caught', e.constructor.name); }
      setTimeout(() => { rejectQ(new Error('owned adoption')); console.log('continued'); }, 1);`,
    expected: "caught TypeError\ncontinued\n",
  },
  settled: {
    source: `globalThis.q = Promise.reject(new Error('owned adoption'));
      try { require('./then.mjs'); } catch (e) { console.log('caught', e.constructor.name); }
      console.log('continued');`,
    expected: "caught Error\ncontinued\n",
  },
  inspected: {
    source: `globalThis.q = new Promise((_, reject) => globalThis.rejectQ = reject);
      try { require('./then.mjs'); } catch (e) { console.log('caught', e.constructor.name); }
      setTimeout(() => {
        rejectQ(new Error('owned adoption'));
        Bun.peek(q); require('node:util').inspect(q); console.log('continued');
      }, 1);`,
    expected: "caught TypeError\ncontinued\n",
  },
} as const;

export function runOwnershipProbe(launcher: string, core: string, engine: Engine, tier = "interp"): void {
  for (const [name, probe] of Object.entries(probes)) {
    const scratch = mkdtempSync(join(tmpdir(), "bun-wasm-require-ownership-"));
    try {
      writeFileSync(join(scratch, "index.cts"), probe.source);
      writeFileSync(join(scratch, "throws.mjs"), "throw new Error('owned');");
      writeFileSync(join(scratch, "late.mjs"), "await new Promise(r => setTimeout(r, 1)); throw new Error('owned late');");
      writeFileSync(join(scratch, "then.mjs"), "export function then(resolve) { resolve(globalThis.q); }");
      const args = ["--wasm", resolve(core), "--dir", `${scratch}::/`, "--env", "PWD=/"];
      if (engine !== "hermes") args.push("--engine", `${engine}=${resolve(core)}`);
      if (engine === "spidermonkey") args.push("--env", `BUN_WASM_SPIDERMONKEY_TIER=${tier}`);
      const actual = spawnSync(launcher, args.concat(["run", "/index.cts"]), {
        cwd: scratch, env: process.env, encoding: "utf8", timeout: 60_000, maxBuffer: 1024 * 1024,
      });
      const label = `${engine}/${tier}/${name}`;
      assert.equal(actual.error, undefined, label);
      assert.equal(actual.status, 0, `${label}\n${actual.stderr}`);
      assert.equal(actual.stderr, "", label);
      assert.equal(actual.stdout, probe.expected, label);
      console.log(`ownership ${label} passed`);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}

if (import.meta.main) {
  const [launcher, core, engine, tier] = process.argv.slice(2);
  assert(launcher && core && (engine === "quickjs" || engine === "jsc" || engine === "spidermonkey" || engine === "hermes"), "Expected LAUNCHER CORE ENGINE [TIER]");
  runOwnershipProbe(launcher, core, engine, tier);
} else {
  test("require owns its result promises while inspection stays observational", () => {
    runOwnershipProbe(process.env.BUN_WASM_LAUNCHER ?? join(process.env.CARGO_TARGET_DIR ?? "/work/tmp/bun-wasm-target", "release/bun-wasm"), resolve("dist/bun.wasm"), "quickjs");
  }, 300_000);
}
