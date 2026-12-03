// Real shared-group guest on the production Browser host: startRun, Waffle's broker and worker.
import { createRuntime } from "waffle";
import { BrowserProcessBroker } from "waffle/adapter/host";
import { prepareProgram } from "../../src/assets.ts";
import { BUN_MEMORY_GROUP_POLICY } from "../../src/engine-kind.ts";
import { startRun } from "../src/runner";
import { fixtureFileUrl, installFixtureTree, parseFixtureTree } from "./fixture-tree";
import { AgentLockObserver, heldLockNames } from "./shared-wasm-agent/observer";
import { captureLaunch, captureMessage, captureStop, memberCaptures } from "./shared-wasm-agent/capture-page";

const FIXTURE = "/home/user/fixture";
const CONTROL = "/home/user/control";

const MEMBER_TAG = "--shared-wasm-member=";
const STALL_OPEN = "stall-open-";
const FAIL_STOP = "fail-stop-";
const UNARMED = "unarmed-";
const GROUP_OPEN = 10;
const STALLED_OPEN = 2;
const DEBT_ENTRY = "failed-stop.ts";

type MemoryGroupSnapshot = ReturnType<BrowserProcessBroker["memoryGroups"]>[number];
type GroupMember = { readonly pid: number; readonly holds: Map<number, number> };
type GroupMessage = { readonly op: number; readonly args: readonly number[] };
interface GroupOwner {
  snapshot(): MemoryGroupSnapshot;
  answer(member: GroupMember, data: GroupMessage): void;
  dispatch(member: GroupMember, op: number, args: readonly number[]): number[];
}
interface GroupOwners {
  readonly budget: { readonly committed: number };
  readonly groups: Map<string, GroupOwner>;
}
type BrokerChild = { readonly worker?: Worker; readonly context?: { readonly request?: { readonly argv?: readonly string[] } } };
interface MemberWatch { sample(): void; settled(): Promise<void>; ended(): readonly MemoryGroupSnapshot[]; budget(): number; closeDelays(): Readonly<Record<string, number>>; }

/** Every production worker's lock name, and the fixture tag once the page has matched it to a member. */
const hostStacks: unknown[] = [];
const agents = new WeakMap<Worker, { readonly id: string; tag?: string; pid?: number }>();
const workersByPid = new Map<number, Worker>();

function launchedPid(data: unknown): number | undefined {
  const payload = Array.isArray(data) ? data[0] : data;
  if (!payload || typeof payload !== "object") return undefined;
  const observation =
    ("observation" in payload && payload.observation)
    || ("runtimeProcess" in payload && payload.runtimeProcess);
  if (!observation || typeof observation !== "object" || !("pid" in observation)) return undefined;
  return typeof observation.pid === "number" ? observation.pid : undefined;
}

/** Names each worker for its agent lock, and can refuse one member's native stop. */
function installAgentWorkers(): void {
  const NativeWorker = Worker;
  let next = 0;
  globalThis.Worker = class extends NativeWorker {
    constructor(url: string | URL, options?: WorkerOptions) {
      const id = `shared-wasm-agent-${next++}`;
      super(url, { ...options, name: id });
      agents.set(this, { id });
      this.addEventListener("message", event => {
        captureMessage(this, event.data);
        if (event.data?.type !== "spidermonkey-stack-proof") return;
        hostStacks.push(event.data);
        event.stopImmediatePropagation();
      });
    }
    override postMessage(data: unknown, options: Transferable[] | StructuredSerializeOptions = []): void {
      const pid = launchedPid(data);
      const agent = agents.get(this)!;
      if (pid !== undefined) {
        agent.pid = pid;
        workersByPid.set(pid, this);
      }
      const captured = captureLaunch(this, agent.id, data);
      if (Array.isArray(options)) super.postMessage(captured, options);
      else super.postMessage(captured, options);
    }
    override terminate(): void {
      captureStop(this, "native-terminate-entered");
      const agent = agents.get(this);
      if (agent?.tag?.startsWith(FAIL_STOP)) {
        captureStop(this, "injected-native-terminate-failure");
        throw new Error("injected native terminate failure");
      }
      super.terminate();
      if (agent?.pid !== undefined && workersByPid.get(agent.pid) === this) {
        workersByPid.delete(agent.pid);
      }
      captureStop(this, "native-terminate-returned");
    }
  };
}

function ownerHolds(owner: GroupOwner | undefined, member?: GroupMember): string {
  const memberHolds = member ? Array.from(member.holds.values()).reduce((sum, count) => sum + count, 0) : 0;
  return JSON.stringify({ groupHolds: owner?.snapshot().holds ?? 0, memberHolds });
}

/** Takes a `stall-open-*` member's holds, then withholds the reply so it stays blocked mid-attach. */
function stallAttachments(owner: GroupOwner, tags: ReadonlyMap<number, string>, publish: (path: string, text: string) => void): void {
  const answer = owner.answer.bind(owner);
  const opens = new Map<string, number>();
  owner.answer = (member, data) => {
    const tag = tags.get(member.pid);
    if (data.op !== GROUP_OPEN || !tag?.startsWith(STALL_OPEN)) return answer(member, data);
    const count = (opens.get(tag) ?? 0) + 1;
    opens.set(tag, count);
    // The member's first attachment is its workerData gate; the message's objects follow it.
    if (count !== STALLED_OPEN) return answer(member, data);
    owner.dispatch(member, data.op, data.args);
    publish(`${CONTROL}/stalled/${tag}`, ownerHolds(owner, member));
  };
}

/** runtime.processes() is a capability facade. This keeps the real broker for test inspection. */
function captureBroker(): () => BrowserProcessBroker | undefined {
  let broker: BrowserProcessBroker | undefined;
  const remember = (instance: BrowserProcessBroker) => { broker = instance; };
  const memoryGroups = BrowserProcessBroker.prototype.memoryGroups;
  BrowserProcessBroker.prototype.memoryGroups = function (this: BrowserProcessBroker) {
    remember(this);
    return memoryGroups.call(this);
  };
  return () => broker;
}

/**
 * Publishes the owner's view for fixtures (page-control.ts) and keeps every owner so a group that
 * has already ended can still be inspected. Reaches broker internals deliberately: test-only.
 */
function watchMembers(runtime: ReturnType<typeof createRuntime>, processes: Awaited<ReturnType<ReturnType<typeof createRuntime>["processes"]>>, broker: () => BrowserProcessBroker | undefined): MemberWatch {
  const owners = new Map<string, GroupOwner>();
  const tags = new Map<number, string>();
  const groupOf = new Map<number, string>();
  const gone = new Set<number>();
  const retained = new Set<string>();
  const agentOf = new Map<string, string>();
  const unarmable = new Set<string>();
  const releasedAt = new Map<string, number>();
  const delays: Record<string, number> = {};
  let querying = false;
  const encoder = new TextEncoder();
  // The broker creates its group table at the first admission on `membership` (Waffle v4).
  const groups = () => {
    const current = broker();
    const membership = current ? (Reflect.get(current, "membership") as object | undefined) : undefined;
    return membership ? (Reflect.get(membership, "groups") as GroupOwners | undefined) : undefined;
  };
  const children = () => {
    const current = broker();
    const images = current ? (Reflect.get(current, "images") as object | undefined) : undefined;
    return images ? (Reflect.get(images, "children") as Map<number, BrokerChild> | undefined) : undefined;
  };
  const tagOf = (pid: number) => children()?.get(pid)?.context?.request?.argv?.find(value => value.startsWith(MEMBER_TAG))?.slice(MEMBER_TAG.length);
  let writes = Promise.resolve();
  const publish = (path: string, text: string) => {
    writes = writes.then(async () => {
      await runtime.filesystem.writeFile(path, encoder.encode(text));
      await runtime.filesystem.flush();
    });
  };
  // `unarmed-*` is the regression control: the page says at once that it cannot observe the agent.
  const refuseObserver = (tag: string) => {
    if (unarmable.has(tag)) return;
    unarmable.add(tag);
    publish(`${CONTROL}/unarmable/${tag}`, "unarmable");
  };
  const bindAgent = (pid: number, tag: string) => {
    if (tag.startsWith(UNARMED) || !navigator.locks) return refuseObserver(tag);
    const worker = workersByPid.get(pid);
    const agent = worker ? agents.get(worker) : undefined;
    if (!agent || agentOf.has(tag)) return;
    agent.tag = tag;
    agentOf.set(tag, agent.id);
  };
  const observeMember = (group: MemoryGroupSnapshot, pid: number) => {
    const tag = tags.get(pid) ?? tagOf(pid);
    if (tag === undefined) return;
    bindAgent(pid, tag);
    if (group.retained > 0 && tag.startsWith(FAIL_STOP) && !retained.has(tag)) {
      retained.add(tag);
      publish(`${CONTROL}/retained/${tag}`, "retained");
    }
    if (tags.has(pid)) return;
    tags.set(pid, tag);
    groupOf.set(pid, group.id);
    publish(`${CONTROL}/group/${tag}`, group.id);
  };
  const observeGroup = (group: MemoryGroupSnapshot, live: Set<number>) => {
    const owner = groups()?.groups.get(group.id);
    if (owner && !owners.has(group.id)) {
      owners.set(group.id, owner);
      stallAttachments(owner, tags, publish);
    }
    for (const pid of group.pids) {
      live.add(pid);
      observeMember(group, pid);
    }
  };
  const release = (pid: number, tag: string) => {
    gone.add(pid);
    releasedAt.set(tag, performance.now());
    publish(`${CONTROL}/gone/${tag}`, ownerHolds(owners.get(groupOf.get(pid) ?? "")));
  };
  // A fixture asks for its group owner's counters by writing `snapshot-request/<tag>.<id>`. The
  // owner is sampled only after the page has read that request, and the answer is published under
  // the same fresh name, so a fixture can never read a sample taken before it asked.
  const answered = new Set<string>();
  let answering = false;
  const answerSnapshot = (request: string) => {
    const tag = request.slice(0, request.lastIndexOf("."));
    const pid = Array.from(tags).find(([, value]) => value === tag)?.[0];
    const owner = pid === undefined ? undefined : owners.get(groupOf.get(pid) ?? "");
    if (!owner || answered.has(request)) return;
    answered.add(request);
    const { pins, regions, holds, published, members, exiting, quarantinedBytes } = owner.snapshot();
    publish(`${CONTROL}/snapshot/${request}`, JSON.stringify({ pins, regions, holds, published, members, exiting, quarantinedBytes }));
  };
  const answerSnapshots = async () => {
    answering = true;
    try {
      const requests = await runtime.filesystem.listFiles(`${CONTROL}/snapshot-request`);
      for (const path of requests) answerSnapshot(path.slice(path.lastIndexOf("/") + 1));
    } finally { answering = false; }
  };
  const lockObserver = new AgentLockObserver({
    armed: tag => publish(`${CONTROL}/armed/${tag}`, "armed"),
    closed: tag => {
      const released = releasedAt.get(tag);
      if (released !== undefined) delays[tag] = Math.round(performance.now() - released);
      publish(`${CONTROL}/closed/${tag}`, "closed");
    },
  });
  const queryLocks = async () => {
    querying = true;
    lockObserver.observe(agentOf, heldLockNames(await navigator.locks.query()));
    querying = false;
  };
  return {
    sample() {
      const live = new Set<number>();
      for (const group of processes.memoryGroups()) observeGroup(group, live);
      for (const [pid, tag] of tags) if (!live.has(pid) && !gone.has(pid)) release(pid, tag);
      if (!querying && navigator.locks) void queryLocks();
      if (!answering) void answerSnapshots();
    },
    settled: () => writes,
    ended: () => Array.from(owners.values(), owner => owner.snapshot()),
    budget: () => groups()?.budget.committed ?? -1,
    closeDelays: () => delays,
  };
}

async function bytes(url: string): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Fetch failed: ${url} ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

async function run() {
  if (!crossOriginIsolated) throw new Error("A memory group requires a cross-origin isolated page");
  const broker = captureBroker();
  installAgentWorkers();
  const manifest: unknown = await (await fetch("./fixture-manifest.json")).json();
  const entries = parseFixtureTree(manifest);
  const query = new URLSearchParams(location.search);
  const entry = query.get("entry") ?? "browser-guest.ts";
  const fixture = query.has("oxc") ? "/" : FIXTURE;
  const runtime = createRuntime({
    filesystem: { storage: "memory" }, workers: { fs: new URL("./fs-worker.js", location.href) },
    memoryGroups: BUN_MEMORY_GROUP_POLICY,
  });
  await installFixtureTree(runtime.filesystem, fixture, entries, path => bytes(fixtureFileUrl(path)));
  for (const directory of ["group", "gone", "armed", "unarmable", "closed", "stalled", "retained", "snapshot-request", "snapshot"]) await runtime.filesystem.mkdirp(`${CONTROL}/${directory}`);
  await runtime.filesystem.flush();
  if (entry === "member-capture-control.ts") Reflect.set(globalThis, "sharedWasmCaptureRelease", async () => {
    await runtime.filesystem.writeFile(`${CONTROL}/capture-release`, new Uint8Array());
    await runtime.filesystem.flush();
  });
  const kind: unknown = await (await fetch("./program/kind.json")).json();
  if (kind !== "quickjs" && kind !== "jsc" && kind !== "spidermonkey") throw new Error("Invalid program kind");
  const module = await prepareProgram({ kind, core: await bytes("./program/bun.wasm"), side: await bytes("./program/side.wasm") });
  const engineEnv: Record<string, string> = await (await fetch("./program/env.json")).json();
  const decoder = new TextDecoder();
  let stdout = "";
  let stderr = "";
  const started = performance.now();
  const job = startRun({
    runtime, module, engine: kind, moduleScope: false,
    args: ["run", `${fixture === "/" ? "" : fixture}/${entry}`],
    env: { ...engineEnv, PWD: fixture, HOME: "/home/user", PATH: "/bin:/usr/bin", SHARED_WASM_PAGE_CONTROL: CONTROL },
  }, {
    stdout(data) { stdout += decoder.decode(data, { stream: true }); },
    stderr(data) { stderr += decoder.decode(data, { stream: true }); },
  });
  // Owner-side counters while members live: proof real regions were reserved and charged.
  const processes = await runtime.processes();
  const members = watchMembers(runtime, processes, broker);
  Reflect.set(globalThis, "sharedWasmMemoryProgress", () => ({ stdout: stdout.slice(-400), stderr: stderr.slice(-800), groups: processes.memoryGroups(), members: memberCaptures() }));
  const peak = { groups: 0, regions: 0, holds: 0, committedBytes: 0 };
  const sampling = setInterval(() => {
    members.sample();
    const groups = processes.memoryGroups();
    peak.groups = Math.max(peak.groups, groups.length);
    peak.regions = Math.max(peak.regions, groups.reduce((sum, group) => sum + group.regions, 0));
    peak.holds = Math.max(peak.holds, groups.reduce((sum, group) => sum + group.holds, 0));
    peak.committedBytes = Math.max(peak.committedBytes, groups.reduce((sum, group) => sum + group.committedBytes, 0));
  }, 1);
  const result = await job.done;
  clearInterval(sampling);
  const wallMs = performance.now() - started;
  // The broker releases a member only after its supported stop, which trails run.done. A failed
  // stop is debt that never settles here, so that run does not wait on the member it retains.
  // An ended group stays listed until its last member's exit is proven and its backing retired.
  const debt = entry === DEBT_ENTRY;
  const deadline = performance.now() + 10_000;
  const settling = (group: MemoryGroupSnapshot) => group.members > 0 || (!debt && (group.retained > 0 || group.ended));
  while (performance.now() < deadline && processes.memoryGroups().some(settling)) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  members.sample();
  await members.settled();
  return { ...result, hostStacks, wallMs, stdout, stderr, peak, groups: processes.memoryGroups(), ended: members.ended(), budget: members.budget(), agentCloseDelays: members.closeDelays(), members: memberCaptures() };
}

void run().then(
  value => Reflect.set(globalThis, "sharedWasmMemoryResult", { done: true, ...value }),
  (error: unknown) => Reflect.set(globalThis, "sharedWasmMemoryResult", { done: true, thrown: error instanceof Error ? `${error.name}: ${error.message}\n${error.stack}` : String(error) }),
);
