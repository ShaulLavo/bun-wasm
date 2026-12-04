import { expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';

// Every test here starts a Node process or copies a package. The limit only catches a hang, and a busy machine needs seconds.
setDefaultTimeout(120_000);

test('plain Node can consume the JS memory helper through the existing host adapters', () => {
  const source = `await import(${JSON.stringify(new URL('../scripts/node-process.ts', import.meta.url).href)});`;
  const result = spawnSync('node', ['--input-type=module', '-e', source], { encoding: 'utf8' });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
});

test('plain Node imports paired program and asset TypeScript sources without a resolver hook', () => {
  const program = new URL('../../src/quickjs-program.ts', import.meta.url).href;
  const assets = new URL('../../src/assets.ts', import.meta.url).href;
  const source = `const program = await import(${JSON.stringify(program)}); const assets = await import(${JSON.stringify(assets)}); if (typeof program.engineLinkPlan !== "function" || typeof assets.prepareProgram !== "function") throw new Error("Missing source entry");`;
  const result = spawnSync('node', ['--input-type=module', '-e', source], { encoding: 'utf8' });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
});

test('module-preparation benchmark links its actual Node host before creating fixtures', () => {
  const result = spawnSync('node', [new URL('../../scripts/bench-module-preparation.mjs', import.meta.url).pathname, '--check'], { encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
});

test('browser memory gate source assets still exist after runtime extraction', async () => {
  const { readFileSync, existsSync } = await import('node:fs');
  const script = new URL('./browser-memory.mjs', import.meta.url);
  const source = readFileSync(script, 'utf8');
  const assets = Array.from(source.matchAll(/readFileSync\(new URL\("([^"]+)", import\.meta\.url\)/g), match => match[1]);
  expect(assets.length).toBeGreaterThan(0);
  for (const path of assets) {
    if (!path) throw new Error("Missing captured source asset");
    expect(existsSync(new URL(path, script))).toBe(true);
  }
});

test('unbundled headless hosts load with their installed runtime package', async () => {
  const { copyFile, cp, mkdir, mkdtemp, rm } = await import('node:fs/promises');
  const { existsSync } = await import('node:fs');
  const { dirname, join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { fileURLToPath } = await import('node:url');
  const { resolveRuntimePackage } = await import('../../scripts/browser-build');
  const base = process.env.RUNNER_TEMP ?? process.env.SCRATCH ?? process.env.TMPDIR ?? tmpdir();
  const dir = await mkdtemp(join(base, 'bun-wasm-node-clean-'));
  try {
    for (const path of ['package.json', 'web/package.json', 'scripts/bash-web-guests.ts', 'scripts/bash-web-release-inputs.json', 'web/scripts/node-shell.ts',
      'web/src/native-wasm-lifetime.ts', 'web/src/wasm-call-trap.ts', 'web/src/host-crypto.ts', 'web/src/content-modules.ts', 'web/src/module-records.ts', 'web/src/promise-reactions.ts', 'web/src/stack-programs.ts', 'web/src/tick-scheduler.ts',
      'web/src/tool-command.ts', 'web/scripts/node-host.mjs', 'web/scripts/node-host.ts', 'web/scripts/async-context.ts', 'web/scripts/node-worker.ts', 'web/scripts/node-linked.ts', 'web/scripts/no-filesystem.ts', 'src/quickjs-program.ts', 'src/engine-kind.ts', 'web/scripts/node-signals.ts', 'web/scripts/node-stdio.ts', 'web/scripts/node-spawn.ts', 'web/scripts/node-process.ts', 'web/scripts/node-links.ts', 'web/scripts/node-probe.ts', 'web/scripts/node-install-net.ts', 'web/src/net/trampoline.ts', 'web/src/net/lookup.ts', 'web/src/net/package-fetch.ts', 'web/src/buffer-transfer.ts', 'web/src/engine-host.js', 'web/src/io-pump-gate.ts', 'web/src/engine-codec.ts', 'web/src/script-evaluation.ts', 'web/src/shared-objects/host.ts', 'web/src/shared-objects/protocol.ts', 'web/src/shared-objects/lane.ts', 'web/src/shared-objects/lane-overflow.ts', 'web/src/shared-objects/native.ts', 'web/src/shared-objects/realm.ts', 'web/src/native-stream-state.ts', 'web/src/native-direct-stream.ts', 'web/src/native-readable-iterator.ts']) {
      const target = join(dir, path);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(new URL(`../../${path}`, import.meta.url), target);
    }
    // Copy the installed package, including its generated Node modules, not a
    // sibling runtime checkout. Host modules must link through package exports.
    const installed = resolveRuntimePackage(fileURLToPath(new URL('../src/main.ts', import.meta.url))).path;
    await cp(installed, join(dir, 'node_modules/waffle'), {
      recursive: true, dereference: true,
      filter(source) { return source === installed || !source.slice(installed.length + 1).split('/').includes('node_modules'); },
    });
    expect(existsSync(join(dir, 'runtime'))).toBe(false);
    expect(existsSync(join(dir, 'node_modules/waffle/dist/core/memory-views.js'))).toBe(true);
    const imports = ['web/src/engine-host.js', 'web/scripts/node-spawn.ts', 'web/scripts/node-shell.ts', 'web/scripts/node-install-net.ts', 'web/scripts/node-stdio.ts', 'web/scripts/node-process.ts'];
    const load = spawnSync('node', ['--input-type=module', '-e', `for (const path of ${JSON.stringify(imports)}) await import('./' + path);`], { cwd: dir, encoding: 'utf8' });
    expect(load.stderr).toBe('');
    expect(load.status).toBe(0);
    // Stop deliberately at the missing guest: reaching this read proves the installed package and host imports linked.
    const missing = join(dir, 'missing-guest.wasm');
    const launch = spawnSync('node', [join(dir, 'web/scripts/node-host.mjs'), '--wasm', missing, '--', '--version'], { cwd: dir, encoding: 'utf8' });
    expect(launch.status).toBe(1);
    expect(launch.stderr).toContain('ENOENT');
    expect(launch.stderr).toContain(missing);
    expect(launch.stderr).not.toContain('ERR_MODULE_NOT_FOUND');
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 30_000);
