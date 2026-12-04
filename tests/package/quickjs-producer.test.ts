import { expect, test } from "bun:test";
import { chmod, copyFile, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseProgramReceipt, record } from "../../scripts/guest-core-receipt.ts";
import { hash } from "../../scripts/guest-source-manifest.ts";
import { fixtureGit, withCliReceiptFixture } from "./guest-receipt-fixture.ts";
import { quickjsPair } from "./quickjs-plan-fixture.ts";

async function executable(path: string, source: string) {
  await writeFile(path, `#!/bin/sh\nset -eu\n${source}\n`);
  await chmod(path, 0o700);
}

type ProducerOptions = {
  fetchStatus: number;
  tmpdir?: "proc-fd" | "working";
  fault?: "fetch-interrupt" | DirectoryFault;
};

type DirectoryFault = "scratch-interrupt" | "probe-interrupt" | "scratch-collision" | "probe-collision";

async function injectDirectoryFault(bin: string, fault: DirectoryFault) {
  const mkdir = Bun.which("mkdir");
  if (!mkdir) throw new Error("Missing mkdir");
  const prefix = fault.startsWith("probe-") ? "probe" : "build";
  for (const name of ["mkdir", "mktemp"]) {
    const command = Bun.which(name);
    if (!command) throw new Error(`Missing ${name}`);
    const interrupt = `
    created=$(${JSON.stringify(command)} "$@")
    printf '${prefix} directory created\\n' >> "$TRACE"
    kill -s TERM "$PRODUCER_PID"
    kill -s TERM "$$"
    if [ -n "$created" ]; then printf '%s\\n' "$created"; fi
    exit 0`;
    const collide = `
    ${JSON.stringify(mkdir)} -- "$path"
    printf '%s\\n' "$path" > "$FOREIGN_PATH"
    if [ "${prefix}" = build ]; then printf 'foreign scratch\\n' > "$path/sentinel"; fi
    exec ${JSON.stringify(mkdir)} -- "$path"`;
    await executable(join(bin, name), `
for path do :; done
case "$path" in
  */bun-quickjs-${prefix}-*) ${fault.endsWith("-interrupt") ? interrupt : collide};;
esac
exec ${JSON.stringify(command)} "$@"
`);
  }
}

async function producer({ fetchStatus, tmpdir, fault }: ProducerOptions) {
  return withCliReceiptFixture(async fixture => {
    const { root } = fixture;
    const bin = join(root, "sdk/bin");
    const sysroot = join(root, "private/toolchain");
    const trace = join(root, "private/trace");
    const workingTmpdir = join(await realpath(root), "private/tmp");
    const setup = ['export CC_wasm32_wasip1="$WASI_SDK_PATH/bin/clang"', "export PRODUCER_PID=$$"];
    if (tmpdir === "working") {
      await mkdir(workingTmpdir);
      setup.push('if [ "${0##*/}" = build-engine-quickjs.sh ]; then unset TMPDIR; TMPDIR=private/tmp; fi');
    }
    await writeFile(trace, "");
    await copyFile(new URL("../../scripts/build-engine-quickjs.sh", import.meta.url), join(root, "scripts/build-engine-quickjs.sh"));
    await mkdir(join(root, "scripts/src"), { recursive: true });
    await copyFile(new URL("../../scripts/src/transfer-fault.sh", import.meta.url), join(root, "scripts/src/transfer-fault.sh"));
    await writeFile(join(root, "env.sh"), setup.join("\n") + "\n");
    await writeFile(join(root, "private/quickjs.wasm"), quickjsPair().side);
    await executable(fixture.rustc, 'printf "compiler %s\\n" "$*" >> "$TRACE"\n' + (await readFile(fixture.rustc, "utf8")).replace(/^#![^\n]*\n/, "").replace('case "$2"', 'case "${2:-}"'));
    await executable(join(root, "fake-tool"), `
case "$1" in
  --version|-Vv) echo 'fixture tool 1'; exit 0;;
  fetch)
    printf 'cargo %s\\n' "$*" >> "$TRACE"
    printf 'tmpdir %s\\n' "$TMPDIR" >> "$TRACE"
    if [ -n "$INTERRUPT" ]; then kill -s "$INTERRUPT" "$PPID"; fi
    [ "$FETCH_STATUS" = 0 ] || exit "$FETCH_STATUS"
    touch "$PREPARED"; exit 0;;
  build)
    printf 'cargo %s\\n' "$*" >> "$TRACE"
    [ -f "$PREPARED" ] || { printf 'missing cold std dependency\\n' >&2; exit 101; }
    printf 'flags %s|%s\\n' "$CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS" "$CFLAGS_wasm32_wasip1" >> "$TRACE"
    # Dep-info as Cargo writes it under CARGO_BUILD_DEP_INFO_BASEDIR: the side's crate root, relative.
    release="$CARGO_TARGET_DIR/wasm32-wasip1/release"
    mkdir -p "$release"
    printf captured > "$release/libbunwasm_engine_quickjs.a"
    printf '%s: %s\\n' "$release/libbunwasm_engine_quickjs.a" "crates/bunwasm-engine-quickjs/src/lib.rs" > "$release/libbunwasm_engine_quickjs.d"
    exit 0;;
esac
printf '%s %s\\n' "\${0##*/}" "$*" >> "$TRACE"
while [ "$1" != -o ]; do shift; done
printf 'captured fixture compiler output\\n' > "$2"
`);
    await executable(fixture.node, `
if [ "$1" = -p ]; then echo '${fixture.node}'; exit 0; fi
if [ "$1" = --version ]; then echo 'fixture node 1'; exit 0; fi
printf 'node %s\\n' "$*" >> "$TRACE"
cp private/quickjs.wasm "$4"
`);
    const validator = await readFile(join(bin, "wasm-tools"), "utf8");
    await executable(join(bin, "wasm-tools"), 'printf "wasm-tools %s\\n" "$*" >> "$TRACE"\n' + validator.replace(/^#![^\n]*\n/, ""));
    await writeFile(join(root, "crates/bunwasm-engine-quickjs/src/lib.rs"), "QuickJS crate root fixture\n");
    fixtureGit(root, "add", "scripts", "env.sh", "crates");
    fixtureGit(root, "commit", "-m", "captured QuickJS producer with real receipt CLIs");
    const output = join(root, "private/out");
    if (fault && fault !== "fetch-interrupt") await injectDirectoryFault(bin, fault);
    const foreignPathRecord = join(root, "private/foreign-path");
    const result = Bun.spawnSync(["bash", join(root, "scripts/build-engine-quickjs.sh")], {
      cwd: root, stdin: "ignore",
      env: {
        ...fixture.env,
        TMPDIR: tmpdir === "proc-fd" ? "/proc/self/fd" : join(root, "private/missing-tmpdir"),
        QUICKJS_BUILD_DIR: output,
        QUICKJS_SMOKE_EXPORTS: "0",
        CARGO_BUILD_JOBS: "2",
        TRACE: trace,
        PREPARED: join(root, "private/prepared"),
        FETCH_STATUS: String(fetchStatus),
        INTERRUPT: fault === "fetch-interrupt" ? "TERM" : "",
        FOREIGN_PATH: foreignPathRecord,
      },
    });
    const scratchEntries = (await readdir(output)).filter(name => name.startsWith("bun-quickjs-build-"));
    const tmpEntries = tmpdir === "working" ? await readdir(workingTmpdir) : [];
    const foreignRecord = Bun.file(foreignPathRecord);
    const foreignPath = await foreignRecord.exists() ? (await foreignRecord.text()).trim() : "";
    const sentinel = foreignPath ? Bun.file(join(foreignPath, "sentinel")) : undefined;
    const foreignSentinel = sentinel && await sentinel.exists() ? await sentinel.text() : undefined;
    const calls = (await readFile(trace, "utf8")).trim().split("\n");
    const receiptPath = `${output}/engine.wasm.engine.json`;
    const receipt = await Bun.file(receiptPath).exists() ? parseProgramReceipt(await Bun.file(receiptPath).json()) : undefined;
    const identities = await Promise.all(([ ["rustc", fixture.rustc], ["cargo", join(root, "fake-tool")], ["node", fixture.node] ] as const).map(async ([name, path]) => ({ name, path, sha256: hash(await readFile(path)) })));
    return { scratchEntries, workingTmpdir, tmpEntries, foreignName: basename(foreignPath), foreignSentinel, exitCode: result.exitCode, stderr: result.stderr.toString(), calls, sysroot, receipt, identities, libc: fixture.env.BUN_WASM_SYSROOT };
  });
}

function producerCommands(calls: readonly string[]): string[] {
  return calls.filter(call => ["cargo fetch ", "cargo build ", "clang --target=", "wasm-ld --shared ", "node ", "wasm-tools validate "].some(prefix => call.startsWith(prefix)));
}

test("QuickJS producer prepares the selected compiler's locked std before the offline PIC build", async () => {
  const result = await producer({ fetchStatus: 0 });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.scratchEntries).toEqual([]);
  expect(result.stderr).toBe("");
  const calls = producerCommands(result.calls);
  const fetch = `cargo fetch --locked --offline --manifest-path ${result.sysroot}/lib/rustlib/src/rust/library/Cargo.toml --target wasm32-wasip1`;
  expect(result.calls[result.calls.indexOf(fetch) - 1]).toBe("compiler --print sysroot");
  expect(calls.slice(0, 2)).toEqual([fetch, "cargo build --locked --offline -Zbuild-std=std,panic_abort --release --target wasm32-wasip1 -j 2 -p bunwasm-engine-quickjs"]);
  expect(calls.slice(2).map(call => call.split(" ")[0])).toEqual(["clang", "wasm-ld", "node", "wasm-tools"]);
  expect(result.calls).toContain(`flags -C relocation-model=pic -C panic=abort -C link-self-contained=no|--sysroot=${result.libc} -fPIC`);
  expect(calls.at(-1)).toContain("wasm-tools validate ");
  if (!result.receipt || !record(result.receipt.inputs.content)) throw new Error("Missing real engine receipt");
  expect(result.receipt.inputs.scope).toBe("quickjs");
  expect(result.receipt.inputs.content.tools).toEqual(expect.arrayContaining(result.identities.map(identity => expect.objectContaining(identity))));
});

test("failed pinned std preparation stops before compilation, linking or validation", async () => {
  const result = await producer({ fetchStatus: 23 });
  expect(result.exitCode, result.stderr).toBe(23);
  expect(result.scratchEntries).toEqual([]);
  const fetch = `cargo fetch --locked --offline --manifest-path ${result.sysroot}/lib/rustlib/src/rust/library/Cargo.toml --target wasm32-wasip1`;
  expect(result.calls[result.calls.indexOf(fetch) - 1]).toBe("compiler --print sysroot");
  expect(producerCommands(result.calls)).toEqual([fetch]);
  expect(result.receipt).toBeUndefined();
});

test("termination during pinned std preparation removes QuickJS build scratch", async () => {
  const result = await producer({ fetchStatus: 0, fault: "fetch-interrupt" });
  expect(result.exitCode, result.stderr).toBe(143);
  expect(result.scratchEntries).toEqual([]);
  expect(result.receipt).toBeUndefined();
});

test.skipIf(process.platform !== "linux")("QuickJS falls back when a searchable TMPDIR refuses directory creation", async () => {
  const result = await producer({ fetchStatus: 0, tmpdir: "proc-fd" });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.receipt?.inputs.scope).toBe("quickjs");
  expect(result.scratchEntries).toEqual([]);
});

test("QuickJS exports a usable relative TMPDIR to its tools and removes the probe", async () => {
  const result = await producer({ fetchStatus: 0, tmpdir: "working" });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.calls).toContain(`tmpdir ${result.workingTmpdir}`);
  expect(result.tmpEntries).toEqual([]);
});

test("termination after scratch creation removes the directory before any tools run", async () => {
  const result = await producer({ fetchStatus: 0, fault: "scratch-interrupt" });
  expect(result.exitCode, result.stderr).toBe(143);
  expect(result.calls).toEqual(["build directory created"]);
  expect(result.scratchEntries).toEqual([]);
  expect(result.receipt).toBeUndefined();
});

test("termination during the TMPDIR probe removes both owned directories", async () => {
  const result = await producer({ fetchStatus: 0, tmpdir: "working", fault: "probe-interrupt" });
  expect(result.exitCode, result.stderr).toBe(143);
  expect(result.calls).toEqual(["probe directory created"]);
  expect(result.tmpEntries).toEqual([]);
  expect(result.scratchEntries).toEqual([]);
});

test("scratch allocation failure preserves the foreign directory and its sentinel", async () => {
  const result = await producer({ fetchStatus: 0, fault: "scratch-collision" });
  expect(result.exitCode, result.stderr).toBe(1);
  expect(result.scratchEntries).toEqual([result.foreignName]);
  expect(result.foreignSentinel).toBe("foreign scratch\n");
  expect(result.receipt).toBeUndefined();
});

test("a foreign probe directory survives when QuickJS falls back to build scratch", async () => {
  const result = await producer({ fetchStatus: 0, tmpdir: "working", fault: "probe-collision" });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.calls.some(call => call.startsWith("tmpdir ") && call.includes("/private/out/bun-quickjs-build-"))).toBe(true);
  expect(result.tmpEntries).toEqual([result.foreignName]);
  expect(result.scratchEntries).toEqual([]);
});
