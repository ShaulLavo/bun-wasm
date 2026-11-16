import assert from "node:assert/strict";
import { mock } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mode = process.argv[2];
assert(mode === "setup" || mode === "validation" || mode === "pending-setup" || mode === "drain-exit" || mode === "drain-deadline" || mode === "drain-ownership");
const setup = mode === "setup" || mode === "validation" || mode === "pending-setup";
const consumerPath = new URL("../consumer-process-groups.ts", import.meta.url).pathname;
const { withConsumerGroups: realGroups } = await import(consumerPath);
const fallbackPath = new URL("../../web/tests/next-framework-process.ts", import.meta.url).pathname;
const { stopProcessGroup: realStop } = await import(fallbackPath);
const identityPath = new URL("../process-owner.mts", import.meta.url).pathname;
const { linuxProcess: realIdentity } = await import(identityPath);
const directory = mkdtempSync(join(tmpdir(), "bun-wasm-installer-fault-"));
const peer = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
const peerClosed = new Promise<void>(resolve => peer.once("close", () => resolve()));
let observed: { child: ChildProcess; closed: Promise<void>; isClosed: () => boolean } | undefined;
let stopCalls = 0;
let fallbackCalls = 0;
let changedIdentity = false;

mock.module(identityPath, () => ({ linuxProcess: (pid: number) => {
  if (changedIdentity && pid === observed?.child.pid && peer.pid) return realIdentity(peer.pid);
  return realIdentity(pid);
} }));

mock.module(fallbackPath, () => ({ stopProcessGroup: async (child: ChildProcess, grace: number) => {
  fallbackCalls++;
  await realStop(child, grace);
} }));
mock.module(consumerPath, () => ({
  async withConsumerGroups(children: ChildProcess[], operation: () => Promise<void>) {
    const child = children[0];
    assert(child);
    let closed = false;
    observed = { child, closed: new Promise<void>(resolve => child.once("close", () => { closed = true; resolve(); })), isClosed: () => closed };
    await new Promise<void>(resolve => child.stdout?.once("data", () => resolve()));
    if (mode === "pending-setup") return new Promise<void>(() => {});
    if (setup) throw new Error(mode === "validation" ? "injected ownership validation failure" : "injected group setup failure");
    return realGroups(children, operation);
  },
  async stopConsumerGroup() {
    stopCalls++;
    changedIdentity = mode === "drain-ownership";
    throw new Error("injected group drain failure");
  },
}));

try {
  const launcher = join(directory, "launcher.ts");
  const source = setup || mode === "drain-ownership" ? 'console.log("direct child ready"); setInterval(() => {}, 1000);' : `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const descendant = spawn(process.execPath, ["-e", 'console.log(process.pid); setInterval(() => {}, 1000);'], { stdio: ["ignore", "pipe", "inherit"] });
descendant.stdout.once("data", bytes => {
  writeFileSync("descendant", String(bytes).trim());
  console.log("original install output");
  ${mode === "drain-exit" ? "process.exit(7);" : ""}
});
setInterval(() => {}, 1000);
`;
  writeFileSync(launcher, `#!${process.execPath}\n${source}`, { mode: 0o700 });
  process.env.BUN_WASM_LAUNCHER = launcher;
  const { installFixture } = await import("../install-fixture-command");
  let failure: unknown;
  try { await installFixture(directory, "http://127.0.0.1:1", [], 0, true, [], { engine: "jsc", wasm: "/recorded-source/bun-jsc.wasm" }, 1000); }
  catch (error) { failure = error; }
  assert(failure instanceof Error);
  const control = observed;
  assert(control?.child.pid);
  const pid = control.child.pid;
  assert.equal(control.isClosed(), true, "fixture removal preceded child close");
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
  assert(peer.pid);
  assert.equal(process.kill(peer.pid, 0), true, "unrelated peer was signaled");
  assert.equal(stopCalls, setup ? 0 : 1);
  assert.equal(fallbackCalls, setup || mode === "drain-ownership" ? 0 : 1, "an unverified group must not be signaled");
  if (mode === "setup") assert.match(failure.message, /signal=SIGKILL[\s\S]*injected group setup failure/);
  if (mode === "validation") assert.match(failure.message, /signal=SIGKILL[\s\S]*injected ownership validation failure/);
  if (mode === "pending-setup" || mode === "drain-deadline") assert.match(failure.message, /deadline=true/);
  if (mode === "drain-ownership") assert.match(failure.message, /Installer fallback refused an unverified process group/);
  if (mode === "drain-exit" || mode === "drain-deadline") {
    const descendant = Number(readFileSync(join(directory, "descendant"), "utf8"));
    assert.throws(() => process.kill(descendant, 0), /ESRCH/);
    assert.match(failure.message, /original install output[\s\S]*teardown: Error: injected group drain failure/);
  }
  if (mode === "drain-exit") assert.match(failure.message, /status=7 signal=null deadline=false/);
  console.log(`${mode}: child close observed before fixture removal; no child survives; unrelated peer safe`);
} finally {
  changedIdentity = false;
  const control = observed;
  try {
    if (control) await realGroups([control.child], () => realStop(control.child, 0)).finally(() => control.closed);
  } finally {
    peer.kill("SIGKILL");
    await peerClosed;
  }
  rmSync(directory, { recursive: true, force: true });
}
