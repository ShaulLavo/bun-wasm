import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createSocket } from "node:dgram";
import { hostname } from "node:os";
import { join } from "node:path";
import { RunSecrets } from "../tests/servers/tls.ts";
import { dockerCli, startLab, type DockerCommand, type DockerResult } from "../web/tests/relay-matrix/lab.ts";
import { evaluateShutdown } from "../web/tests/relay-matrix/matrix.ts";
import { main, Owner } from "../web/tests/relay-matrix/run.ts";
import { startServer } from "../web/tests/relay-matrix/server.ts";

const scratchRoot = existsSync("/work/tmp") ? "/work/tmp" : "/tmp";
const scratches: string[] = [];
async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(scratchRoot, "bun-wasm-relay-lab-test-"));
  scratches.push(dir);
  return dir;
}
afterEach(async () => { for (const dir of scratches.splice(0)) await rm(dir, { recursive: true, force: true }); });

interface FakeResource { kind: "container" | "network" | "volume"; name: string; label: string | null; volumes: string[]; anonymous?: boolean }

/**
 * An in-memory docker for the lab owner. A gate can hold any create until the test releases it.
 * PostgreSQL without a tmpfs PGDATA gets an anonymous volume. `rm -v` removes a container's anonymous
 * volumes and leaves named ones, as Docker does.
 */
class FakeDocker {
  readonly calls: string[][] = [];
  readonly resources = new Map<string, FakeResource>();
  readonly gates = new Map<string, PromiseWithResolvers<void>>();
  failRun: ((args: readonly string[]) => Error | undefined) | undefined;
  readonly refuse = new Set<string>();
  private volumeCount = 0;
  hold(match: string): PromiseWithResolvers<void> {
    const gate = Promise.withResolvers<void>();
    this.gates.set(match, gate);
    return gate;
  }
  pending(match: string): boolean {
    return this.calls.some(call => call.join(" ").includes(match));
  }
  readonly command: DockerCommand = async args => {
    this.calls.push(args.slice());
    const line = args.join(" ");
    for (const [match, gate] of this.gates) if (line.includes(match)) await gate.promise;
    if (this.refuse.has(line)) throw new Error(`${line} refused`);
    return this.answer(args);
  };
  private label(args: readonly string[]): string | null {
    const index = args.indexOf("--label");
    return index < 0 ? null : (args[index + 1] ?? null);
  }
  private filtered(kind: FakeResource["kind"], args: readonly string[]): string {
    const filter = args[args.indexOf("--filter") + 1]?.slice("label=".length);
    return Array.from(this.resources.values()).filter(item => item.kind === kind && item.label === filter).map(item => item.name).join("\n");
  }
  private answer(args: readonly string[]): DockerResult {
    const ok = (stdout = "") => ({ stdout, stderr: "" });
    const [first, second] = args;
    if (first === "network" && second === "ls") return ok(args.includes("--filter") ? this.filtered("network", args) : "");
    if (first === "network" && second === "create") return this.add("network", args.at(-1) ?? "", this.label(args), []);
    if (first === "network" && second === "rm") return this.remove(args.slice(2));
    if (first === "run") return this.run(args);
    if (first === "ps") return ok(this.filtered("container", args));
    if (first === "inspect") return ok((this.resources.get(args.at(-1) ?? "")?.volumes ?? []).join(" "));
    if (first === "volume" && second === "inspect") return this.resources.has(args[2] ?? "") ? ok() : (() => { throw new Error("no such volume"); })();
    if (first === "rm") return this.removeContainers(args.filter(arg => !arg.startsWith("-")).slice(1), args.includes("-v"));
    if (first === "volume" && second === "ls") return ok(this.filtered("volume", args));
    if (first === "volume" && second === "rm") return this.remove(args.slice(2));
    if (first === "logs") return ok('{"event":"listening"}');
    if (first === "exec" && args.includes("psql")) return ok("debug1");
    return ok();
  }
  private run(args: readonly string[]): DockerResult {
    const failure = this.failRun?.(args);
    if (failure) throw failure;
    const volumes = args.includes("/var/lib/postgresql/data") || !args.some(arg => arg.startsWith("postgres:")) ? [] : [`anon${++this.volumeCount}`];
    for (const volume of volumes) this.resources.set(volume, { kind: "volume", name: volume, label: null, volumes: [], anonymous: true });
    return this.add("container", args[args.indexOf("--name") + 1] ?? "", this.label(args), volumes);
  }
  private add(kind: FakeResource["kind"], name: string, label: string | null, volumes: string[]): DockerResult {
    this.resources.set(name, { kind, name, label, volumes });
    return { stdout: name, stderr: "" };
  }
  private remove(names: readonly string[]): DockerResult {
    for (const name of names) this.resources.delete(name);
    return { stdout: "", stderr: "" };
  }
  private removeContainers(names: readonly string[], withVolumes: boolean): DockerResult {
    for (const name of names) {
      const anonymous = withVolumes ? (this.resources.get(name)?.volumes ?? []).filter(volume => this.resources.get(volume)?.anonymous) : [];
      this.remove([name].concat(anonymous));
    }
    return { stdout: "", stderr: "" };
  }
}

async function labOptions(docker: FakeDocker, controller = new AbortController()) {
  return { dir: join(await scratch(), "lab"), bun: "/usr/bin/true", matrixDir: "/tmp", secrets: new RunSecrets(), signal: controller.signal, docker: docker.command };
}

async function until(probe: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end && !probe()) await Bun.sleep(10);
  if (!probe()) throw new Error("condition never held");
}

describe("relay matrix lab ownership", () => {
  test("PostgreSQL keeps PGDATA on tmpfs and its password out of every docker argv", async () => {
    const docker = new FakeDocker();
    const owner = new Owner();
    const lab = await startLab(await labOptions(docker), owner);
    const argv = docker.calls.map(call => call.join(" "));
    expect(argv.some(line => line.includes("--tmpfs /var/lib/postgresql/data"))).toBe(true);
    expect(argv.filter(line => line.includes(lab.pgPassword) || line.includes(lab.tokenSecret))).toEqual([]);
    expect(lab.pgLogLevel).toBe("debug1");
    expect(await owner.close()).toEqual([]);
    expect(Array.from(docker.resources.keys())).toEqual([]);
  });

  test("teardown removes the run's anonymous and labelled volumes and leaves a foreign named volume mounted on its fixture", async () => {
    const docker = new FakeDocker();
    const owner = new Owner();
    const lab = await startLab(await labOptions(docker), owner);
    const label = `dev.bun-wasm.relay-matrix.run=${lab.id}`;
    docker.resources.set("anon-left", { kind: "volume", name: "anon-left", label: null, volumes: [], anonymous: true });
    docker.resources.set("run-labelled", { kind: "volume", name: "run-labelled", label, volumes: [] });
    docker.resources.set("shared-cache", { kind: "volume", name: "shared-cache", label: null, volumes: [] });
    const containers = Array.from(docker.resources.values());
    containers.find(item => item.name.endsWith("-pg"))?.volumes.push("anon-left");
    containers.find(item => item.name.endsWith("-fixture"))?.volumes.push("shared-cache");
    expect(await owner.close()).toEqual([]);
    expect(Array.from(docker.resources.keys())).toEqual(["shared-cache"]);
    expect(docker.calls.filter(call => call.includes("shared-cache"))).toEqual([]);
  });

  test("teardown reports a labelled volume it could not remove", async () => {
    const docker = new FakeDocker();
    const owner = new Owner();
    const lab = await startLab(await labOptions(docker), owner);
    docker.resources.set("run-stuck", { kind: "volume", name: "run-stuck", label: `dev.bun-wasm.relay-matrix.run=${lab.id}`, volumes: [] });
    docker.refuse.add("volume rm run-stuck");
    const problems = (await owner.close()).join("\n");
    expect(problems).toContain("remove volumes");
    expect(problems).toContain(`volumes run-stuck left for run ${lab.id}`);
  });

  for (const stage of ["network create", "--name relay-bw-"] as const) {
    test(`an interrupt during ${stage === "network create" ? "network" : "container"} creation waits for the create, then removes it`, async () => {
      const docker = new FakeDocker();
      const gate = docker.hold(stage);
      const controller = new AbortController();
      const owner = new Owner();
      const starting = startLab(await labOptions(docker, controller), owner);
      starting.catch(() => {});
      await until(() => docker.pending(stage));
      controller.abort(new Error("interrupted by SIGTERM"));
      let closed = false;
      const closing = owner.close().then(problems => { closed = true; return problems; });
      await Bun.sleep(100);
      expect(closed).toBe(false);
      gate.resolve();
      expect(await closing).toEqual([]);
      await expect(starting).rejects.toThrow();
      expect(Array.from(docker.resources.keys())).toEqual([]);
      const creates = docker.calls.filter(call => call[0] === "run" || call.slice(0, 2).join(" ") === "network create");
      expect(creates).toHaveLength(stage === "network create" ? 1 : 2);
    });
  }
});

describe("relay matrix evidence redaction", () => {
  test("a failed lab start keeps generated secrets out of result.json and stderr", async () => {
    const dir = await scratch();
    const modules = join(dir, "node_modules");
    await mkdir(join(modules, "pg"), { recursive: true });
    await writeFile(join(modules, "pg/package.json"), JSON.stringify({ name: "pg", version: "8.16.3" }));
    const docker = new FakeDocker();
    let password = "";
    // Docker echoes the mounted password file back in its error, the worst case for a start failure.
    docker.failRun = args => {
      const mount = args.find(arg => arg.endsWith(":/secrets/pg-password:ro"));
      if (!mount) return undefined;
      password = readFileSync(mount.slice(0, mount.indexOf(":")), "utf8");
      return new Error(`docker run failed: invalid password ${password}`);
    };
    const written: string[] = [];
    const stderr = spyOn(process.stderr, "write").mockImplementation(chunk => { written.push(String(chunk)); return true; });
    try {
      const output = join(dir, "out");
      const code = await main(["--wasm", "/nonexistent/bun.wasm", "--pg-modules", modules, "--output", output, "--", "server", "{config}"],
        { startLab: (options, owner) => startLab({ ...options, docker: docker.command }, owner) });
      expect(code).toBe(1);
      expect(password.length).toBeGreaterThan(16);
      const result = readFileSync(join(output, "result.json"), "utf8");
      expect(result).toContain("invalid password [redacted run secret]");
      expect(result).not.toContain(password);
      expect(written.join("")).not.toContain(password);
      expect(Array.from(docker.resources.keys())).toEqual([]);
    } finally {
      stderr.mockRestore();
    }
  });
});

const SERVER = `
import { createSocket } from "node:dgram";
const [tcp, udp, mode, secret] = process.argv.slice(2);
const server = Bun.serve({ hostname: "127.0.0.1", port: Number(tcp), fetch: () => Response.json({ ok: true, webtransport: true }) });
const socket = createSocket("udp4");
socket.bind(Number(udp), "127.0.0.1");
// One secret in two stdout writes with an unrelated stderr write between them.
process.stdout.write("token " + secret.slice(0, 9));
setTimeout(() => process.stderr.write("stderr between halves\\n"), 20);
setTimeout(() => process.stdout.write(secret.slice(9) + " end\\n"), 40);
process.on("SIGTERM", () => {
  if (mode === "ignore") return;
  server.stop(true);
  socket.close();
  process.exit(mode === "exit23" ? 23 : 0);
});
`;

async function freePort(): Promise<number> {
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = server.port;
  server.stop(true);
  return port;
}

async function freeUdpPort(): Promise<number> {
  const socket = createSocket("udp4");
  await new Promise<void>(resolve => socket.bind(0, "127.0.0.1", resolve));
  const { port } = socket.address();
  await new Promise<void>(resolve => socket.close(resolve));
  return port;
}

/** Every 8-character piece of the secret, so a clipped or split fragment is caught too. */
function fragments(secret: string): string[] {
  return Array.from({ length: secret.length - 7 }, (_, index) => secret.slice(index, index + 8));
}

async function serve(mode: "clean" | "exit23" | "ignore") {
  const dir = await scratch();
  const script = join(dir, "server.ts");
  await writeFile(script, SERVER);
  const secrets = new RunSecrets();
  const secret = "relay-matrix-secret-0123456789abcdef";
  secrets.add(secret);
  const [tcp, udp] = [await freePort(), await freeUdpPort()];
  const owner = new Owner();
  const server = startServer({ argv: [process.execPath, script, String(tcp), String(udp), mode, secret], env: process.env, tcpPort: tcp, udpPort: udp,
    secrets, signal: new AbortController().signal, graceMs: 1000 }, owner);
  await server.ready();
  await until(() => server.log().includes(" end"));
  expect(await owner.close()).toEqual([]);
  return { server, secret, verdict: evaluateShutdown(server.shutdown())[0] };
}

describe("relay server supervision", () => {
  test("a clean SIGTERM exit qualifies, and a secret split across output chunks never reaches the log", async () => {
    const { server, secret, verdict } = await serve("clean");
    expect(verdict?.pass).toBe(true);
    expect(server.shutdown()).toMatchObject({ runningAtStop: true, exitedWithinGrace: true, code: 0, tcpReleased: true, udpReleased: true });
    expect(server.log()).toContain("token [redacted run secret] end");
    expect(server.log()).toContain("stderr between halves");
    expect(fragments(secret).filter(piece => server.log().includes(piece))).toEqual([]);
  });

  test("a non-zero exit after SIGTERM fails qualification", async () => {
    const { verdict } = await serve("exit23");
    expect(verdict?.reason).toBe("server exited with code 23 after SIGTERM");
  });

  test("a server killed after its grace is cleaned up but fails qualification", async () => {
    const { server, verdict } = await serve("ignore");
    expect(server.shutdown()).toMatchObject({ exitedWithinGrace: false, signal: "SIGKILL", tcpReleased: true, udpReleased: true });
    expect(verdict?.reason).toBe("server did not exit within its SIGTERM grace and was killed");
  });
});

describe("relay server startup failure", () => {
  for (const cut of ["whole", "half"] as const) {
    test(`a server that exits before it is ready, after writing ${cut === "whole" ? "a secret" : "half a secret"}, leaves only redacted output in server.log and the result`, async () => {
      const dir = await scratch();
      const modules = join(dir, "node_modules");
      await mkdir(join(modules, "pg"), { recursive: true });
      await writeFile(join(modules, "pg/package.json"), JSON.stringify({ name: "pg", version: "8.16.3" }));
      const script = join(dir, "bad-server.ts");
      // A config error that quotes the token secret (or stops partway through it), then exit 9 without serving /readyz.
      await writeFile(script, `
const config = JSON.parse(await Bun.file(process.argv[2]).text());
const secret = (await Bun.file(config.tcp.tokenSecretFile).text()).trim();
process.stderr.write("config rejected: token secret " + (process.argv[3] === "half" ? secret.slice(0, 40) : secret + " is not allowed\\n"));
process.exit(9);
`);
      const docker = new FakeDocker();
      let tokenSecret = "";
      const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        const output = join(dir, "out");
        const code = await main(["--wasm", "/nonexistent/bun.wasm", "--pg-modules", modules, "--output", output, "--", process.execPath, script, "{config}", cut],
          { startLab: async (options, owner) => { const lab = await startLab({ ...options, docker: docker.command }, owner); tokenSecret = lab.tokenSecret; return lab; } });
        expect(code).toBe(1);
        expect(tokenSecret.length).toBe(64);
        const log = readFileSync(join(output, "server.log"), "utf8");
        expect(log).toContain("config rejected: token secret [redacted run secret]");
        const result = readFileSync(join(output, "result.json"), "utf8");
        expect(result).toContain("server exited with code 9 before it was ready");
        expect(result).toContain("config rejected: token secret [redacted run secret]");
        expect(fragments(tokenSecret).filter(piece => log.includes(piece) || result.includes(piece))).toEqual([]);
      } finally {
        stderr.mockRestore();
      }
    });
  }
});

/**
 * A docker CLI stub over a file-backed Engine. A call whose argv contains STUB_HOLD records its
 * request and waits for the test's answer: "fail" makes it exit 1 with an Engine error, anything
 * else lets it proceed (so a held create commits only after the answer, and killing the CLI first
 * does not cancel it, as with real Docker). STUB_MODE "exit125" commits a container and then exits
 * 125, like a CLI that lost the Engine's response; "redact" fails a run with a secret.
 */
const DOCKER_STUB = `
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const state = process.env.STUB_STATE ?? "";
const mode = process.env.STUB_MODE ?? "";
const args = process.argv.slice(2);
const calls = join(state, "calls");
const pgid = Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(process.pid)]).stdout.toString().trim();
appendFileSync(calls, "call " + process.pid + " " + pgid + " " + args.join(" ") + "\\n");
const values = (flag: string) => args.flatMap((arg, index) => args[index - 1] === flag ? [arg] : []);
const store = join(state, "resources");
mkdirSync(store, { recursive: true });
const commit = (kind: string, name: string, labels: string[]) => writeFileSync(join(store, kind + "." + name), JSON.stringify(labels));
const [first, second] = args;
const hold = process.env.STUB_HOLD;
if (hold && args.join(" ").includes(hold)) {
  writeFileSync(join(state, "request"), JSON.stringify({ name: args.at(-1) ?? "", labels: values("--label") }));
  // A stub whose test already removed its Engine directory gives up instead of waiting forever.
  while (!existsSync(join(state, "answer"))) {
    if (!existsSync(state)) process.exit(1);
    Bun.sleepSync(20);
  }
  appendFileSync(calls, "answered " + args.join(" ") + "\\n");
  if (readFileSync(join(state, "answer"), "utf8") === "fail") {
    process.stderr.write("Error response from daemon: held request failed\\n");
    process.exit(1);
  }
}
if (first === "network" && second === "create") {
  const name = args.at(-1) ?? "";
  commit("network", name, values("--label"));
  console.log(name);
  process.exit(0);
}
if (first === "run") {
  const name = values("--name")[0] ?? "";
  if (mode === "redact") {
    process.stderr.write("Error response from daemon: invalid password " + readFileSync(join(state, "secret"), "utf8") + " " + "x".repeat(570));
    process.exit(1);
  }
  commit("container", name, values("--label"));
  if (mode === "exit125") {
    process.stderr.write("error during connect: EOF\\n");
    process.exit(125);
  }
  console.log(name);
  process.exit(0);
}
const kind = first === "ps" ? "container" : (first === "network" || first === "volume") && second === "ls" ? first : undefined;
if (kind) {
  const filter = values("--filter")[0]?.slice("label=".length);
  const key = values("--format")[0]?.match(/\\.Label "([^"]+)"/)?.[1];
  for (const file of readdirSync(store).filter(file => file.startsWith(kind + "."))) {
    const labels: string[] = JSON.parse(readFileSync(join(store, file), "utf8"));
    if (filter && !labels.some(label => label === filter || label.startsWith(filter + "="))) continue;
    console.log(key ? (labels.find(label => label.startsWith(key + "="))?.slice(key.length + 1) ?? "") : file.slice(kind.length + 1));
  }
  process.exit(0);
}
const removed = first === "rm" ? ["container", args.slice(1).filter(arg => !arg.startsWith("-"))] as const
  : (first === "network" || first === "volume") && second === "rm" ? [first, args.slice(2)] as const : undefined;
if (removed) for (const name of removed[1]) rmSync(join(store, removed[0] + "." + name), { force: true });
if (first === "logs") console.log('{"event":"listening"}');
if (first === "exec") console.log("debug1");
`;

/** Writes the stub and a `docker` launcher that execs it, so the stub keeps the launcher's PID and process group. */
async function dockerStub(dir: string): Promise<string> {
  await writeFile(join(dir, "docker-stub.ts"), DOCKER_STUB);
  const launcher = join(dir, "docker");
  await writeFile(launcher, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(dir, "docker-stub.ts"))} "$@"\n`, { mode: 0o755 });
  return launcher;
}

const STUB_ENV = ["STUB_STATE", "STUB_MODE", "STUB_HOLD"] as const;

/** A stub Engine in a fresh scratch directory; its settings go into this process's env (dockerCli children inherit it) until restore. */
async function stubEngine(mode: string, hold = ""): Promise<{ dir: string; state: string; stub: string; resources(): Promise<string[]>; release(answer?: string): Promise<void>; restore(): void }> {
  const dir = await scratch();
  const state = join(dir, "engine");
  await mkdir(join(state, "resources"), { recursive: true });
  const previous = STUB_ENV.map(name => process.env[name]);
  Object.assign(process.env, { STUB_STATE: state, STUB_MODE: mode, STUB_HOLD: hold });
  return { dir, state, stub: await dockerStub(dir), resources: async () => (await readdir(join(state, "resources"))).toSorted(),
    release: answer => writeFile(join(state, "answer"), answer ?? "", { flag: "wx" }).catch(() => {}),
    restore() {
      STUB_ENV.forEach((name, index) => {
        const value = previous[index];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      });
    } };
}

const OWNER = "dev.bun-wasm.relay-matrix.owner";

function deadPid(): number {
  const child = Bun.spawnSync(["true"]);
  return child.pid;
}

/** Starts a matrix driver as its own process group (a terminal's foreground job) whose lab uses the stub CLI. */
async function driverRun(engine: { dir: string; state: string; stub: string }) {
  const modules = join(engine.dir, "node_modules");
  await mkdir(join(modules, "pg"), { recursive: true });
  await writeFile(join(modules, "pg/package.json"), JSON.stringify({ name: "pg", version: "8.16.3" }));
  const marker = join(engine.dir, "interrupted");
  const driver = join(engine.dir, "driver.ts");
  const matrix = join(import.meta.dir, "../web/tests/relay-matrix");
  await writeFile(driver, `
import { writeFileSync } from "node:fs";
import { main } from ${JSON.stringify(join(matrix, "run.ts"))};
import { dockerCli, startLab } from ${JSON.stringify(join(matrix, "lab.ts"))};
const [stub, marker, ...argv] = process.argv.slice(2);
process.on("SIGINT", () => writeFileSync(marker, "SIGINT"));
process.exit(await main(argv, { startLab: (options, owner) => startLab({ ...options, docker: dockerCli(stub, options.secrets) }, owner) }));
`);
  const output = join(engine.dir, "out");
  const child = spawn(process.execPath, [driver, engine.stub, marker, "--wasm", "/nonexistent/bun.wasm", "--pg-modules", modules, "--output", output, "--", "server", "{config}"],
    { detached: true, stdio: "ignore", env: { ...process.env, STUB_STATE: engine.state, STUB_MODE: "", STUB_HOLD: "network create", RELAY_MATRIX_SCRATCH: engine.dir } });
  const exited = new Promise<number | null>(resolve => child.once("exit", code => resolve(code)));
  return { child, exited, marker, output };
}

/**
 * Ends a driver test without signalling anything the test does not own: the gate is released so a
 * held stub CLI finishes on its own, and the driver's process group is killed only while the
 * driver, its leader, is a live child of this test.
 */
async function reap(engine: { release(answer?: string): Promise<void> }, child: ReturnType<typeof spawn>): Promise<void> {
  await engine.release();
  if (child.exitCode === null && child.signalCode === null) signalGroup(child, "SIGKILL");
}

/** Signals the process group a live, owned child leads; a child that has exited is never signalled by its old PID. */
function signalGroup(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  if (child.exitCode !== null || child.signalCode !== null) throw new Error(`driver already exited (${String(child.exitCode ?? child.signalCode)})`);
  process.kill(-(child.pid ?? 0), signal);
}

describe("relay matrix docker CLI", () => {
  test("docker stderr is redacted before its tail is taken", async () => {
    const engine = await stubEngine("redact");
    const secret = "a1b2c3d4e5f60718293a4b5c6d7e8f901234";
    await writeFile(join(engine.state, "secret"), secret);
    const secrets = new RunSecrets();
    secrets.add(secret);
    try {
      const error = await dockerCli(engine.stub, secrets)(["run", "-d", "--name", "x"], 10_000).then(() => undefined, (failure: unknown) => String(failure));
      expect(error).toContain("docker run -d exited 1: ");
      expect(error).toContain("[redacted run secret]");
      expect(fragments(secret).filter(piece => error?.includes(piece))).toEqual([]);
    } finally {
      engine.restore();
    }
  });

  test("a create whose CLI exits 125 after the Engine committed it leaves cleanup unconfirmed, and teardown still removes it", async () => {
    const engine = await stubEngine("exit125");
    const owner = new Owner();
    try {
      const options = { dir: join(engine.dir, "lab"), bun: "/usr/bin/true", matrixDir: "/tmp", secrets: new RunSecrets(), signal: new AbortController().signal };
      await expect(startLab({ ...options, docker: dockerCli(engine.stub, options.secrets) }, owner)).rejects.toThrow("exited 125");
      const problems = await owner.close();
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain("cleanup unconfirmed, the Engine may still commit this create: Error: docker run -d exited 125: error during connect: EOF");
      expect(await engine.resources()).toEqual([]);
    } finally {
      engine.restore();
    }
  });

  test("a new lab removes, by exact owner label, only the resources of dead drivers on this host", async () => {
    const engine = await stubEngine("");
    const dead = deadPid();
    const seed: [string, string[]][] = [
      ["container.dead-c", [`dev.bun-wasm.relay-matrix.run=old`, `${OWNER}=${hostname()}:${dead}`]],
      ["network.dead-n", [`dev.bun-wasm.relay-matrix.run=old`, `${OWNER}=${hostname()}:${dead}`]],
      ["volume.dead-v", [`dev.bun-wasm.relay-matrix.run=old`, `${OWNER}=${hostname()}:${dead}`]],
      ["container.live-c", [`dev.bun-wasm.relay-matrix.run=live`, `${OWNER}=${hostname()}:${process.pid}`]],
      ["container.other-host-c", [`dev.bun-wasm.relay-matrix.run=far`, `${OWNER}=elsewhere.invalid:${dead}`]],
      ["container.unowned-c", [`dev.bun-wasm.relay-matrix.run=bare`]],
    ];
    for (const [file, labels] of seed) await writeFile(join(engine.state, "resources", file), JSON.stringify(labels));
    const owner = new Owner();
    try {
      const options = { dir: join(engine.dir, "lab"), bun: "/usr/bin/true", matrixDir: "/tmp", secrets: new RunSecrets(), signal: new AbortController().signal };
      await startLab({ ...options, docker: dockerCli(engine.stub, options.secrets) }, owner);
      expect(await owner.close()).toEqual([]);
      expect(await engine.resources()).toEqual(["container.live-c", "container.other-host-c", "container.unowned-c"]);
    } finally {
      engine.restore();
    }
  });

  test("Ctrl+C to the driver's process group leaves docker creates running; teardown waits for the Engine and removes the resource", async () => {
    const engine = await stubEngine("");
    engine.restore();
    const run = await driverRun(engine);
    try {
      await until(() => existsSync(join(engine.state, "request")), 60_000);
      signalGroup(run.child, "SIGINT");
      await until(() => existsSync(run.marker), 10_000);
      // The Engine commits the network only now, after the terminal interrupt.
      await engine.release();
      expect(await Promise.race([run.exited, Bun.sleep(60_000).then(() => "hung")])).toBe(1);
    } finally {
      await reap(engine, run.child);
    }
    const calls = readFileSync(join(engine.state, "calls"), "utf8").split("\n");
    const create = calls.find(line => line.includes(" network create "))?.split(" ") ?? [];
    expect(create[2]).not.toBe(String(run.child.pid));
    expect(calls.some(line => line.startsWith("answered "))).toBe(true);
    expect(await engine.resources()).toEqual([]);
    const result: unknown = JSON.parse(readFileSync(join(run.output, "result.json"), "utf8"));
    expect(Reflect.get(Object(result), "cleanupProblems")).toEqual([]);
    expect(String(Reflect.get(Object(result), "failure"))).toContain("interrupted by SIGINT");
  });

  test("after a driver is killed outright mid-create, the next lab on the host removes what its CLI went on to create", async () => {
    const engine = await stubEngine("");
    engine.restore();
    const run = await driverRun(engine);
    let request: { name: string; labels: string[] } | undefined;
    try {
      await until(() => existsSync(join(engine.state, "request")), 60_000);
      signalGroup(run.child, "SIGKILL");
      await run.exited;
      request = JSON.parse(readFileSync(join(engine.state, "request"), "utf8"));
      // The detached CLI outlives the driver and gets the Engine's answer: the network now exists, owned by a dead PID.
      await engine.release();
      await until(() => readdirSync(join(engine.state, "resources")).length > 0, 10_000);
    } finally {
      await reap(engine, run.child);
    }
    expect(request?.labels).toContain(`${OWNER}=${hostname()}:${run.child.pid}`);
    expect(await engine.resources()).toEqual([`network.${request?.name}`]);
    Object.assign(process.env, { STUB_STATE: engine.state, STUB_MODE: "", STUB_HOLD: "" });
    const owner = new Owner();
    try {
      const options = { dir: join(engine.dir, "next-lab"), bun: "/usr/bin/true", matrixDir: "/tmp", secrets: new RunSecrets(), signal: new AbortController().signal };
      await startLab({ ...options, docker: dockerCli(engine.stub, options.secrets) }, owner);
      expect(await owner.close()).toEqual([]);
      expect(await engine.resources()).toEqual([]);
    } finally {
      engine.restore();
    }
  });

  test("an interrupt during the stale-owner sweep: teardown waits for it, reports its failure, and no docker command follows the report", async () => {
    const engine = await stubEngine("", "rm -f -v dead-c");
    await writeFile(join(engine.state, "resources", "container.dead-c"), JSON.stringify([`dev.bun-wasm.relay-matrix.run=old`, `${OWNER}=${hostname()}:${deadPid()}`]));
    const controller = new AbortController();
    const owner = new Owner();
    try {
      const options = { dir: join(engine.dir, "lab"), bun: "/usr/bin/true", matrixDir: "/tmp", secrets: new RunSecrets(), signal: controller.signal };
      const starting = startLab({ ...options, docker: dockerCli(engine.stub, options.secrets) }, owner);
      starting.catch(() => {});
      await until(() => existsSync(join(engine.state, "request")), 10_000);
      controller.abort(new Error("interrupted by SIGINT"));
      let closed = false;
      const closing = owner.close().then(problems => { closed = true; return problems; });
      await Bun.sleep(200);
      expect(closed).toBe(false);
      await engine.release("fail");
      const problems = await closing;
      const callsAtReport = readFileSync(join(engine.state, "calls"), "utf8");
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain("stale-owner sweep failed");
      expect(problems[0]).toContain("held request failed");
      await expect(starting).rejects.toThrow();
      await Bun.sleep(300);
      expect(readFileSync(join(engine.state, "calls"), "utf8")).toBe(callsAtReport);
    } finally {
      await engine.release();
      engine.restore();
    }
  });

  test("a docker command that outlives its deadline is killed, and it has exited before the command settles", async () => {
    const engine = await stubEngine("", "logs stalled");
    try {
      const error = await dockerCli(engine.stub, new RunSecrets())(["logs", "stalled"], 500).then(() => "resolved", (failure: unknown) => String(failure));
      expect(error).toContain("docker logs stalled gave no answer within 500 ms and was killed");
      const pid = Number(/^call (\d+) /m.exec(readFileSync(join(engine.state, "calls"), "utf8"))?.[1]);
      // Signal 0 only asks whether the process exists; nothing is sent to it.
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      await engine.release();
      engine.restore();
    }
  });
});

describe("redaction cost", () => {
  test("64 MiB with repeated secrets split across chunk boundaries and a trailing secret prefix is fully redacted, in linear time", async () => {
    const dir = await scratch();
    const script = join(dir, "redact.ts");
    // Runs in a child so a quadratic redactor is stopped by the hang cap instead of blocking the test runner.
    await writeFile(script, `
import { RunSecrets } from ${JSON.stringify(join(import.meta.dir, "../tests/servers/tls.ts"))};
const MARKER = "[redacted run secret]";
const often = "synthetic-often-secret-0123456789abcdef";
const never = "synthetic-absent-secret-fedcba9876543210";
const secrets = new RunSecrets();
secrets.add(often);
secrets.add(never);
const unit = "diagnostic " + often + " line\\n";
const units = Math.floor((64 << 20) / unit.length);
const input = unit.repeat(units) + "ending " + never.slice(0, 20);
const expected = ("diagnostic " + MARKER + " line\\n").repeat(units) + "ending " + MARKER;
const chunked = secrets.tail(128 << 20);
for (let offset = 0; offset < input.length; offset += 65_521) chunked.write(input.slice(offset, offset + 65_521));
const whole = secrets.tail(128 << 20);
whole.write(input);
const outputs = [chunked.read(), whole.read()];
const fragments = [often, never].flatMap(secret => Array.from({ length: secret.length - 7 }, (_, index) => secret.slice(index, index + 8)));
console.log(JSON.stringify({ units, exact: outputs.map(output => output === expected), leaked: outputs.map(output => fragments.filter(piece => output.includes(piece))) }));
`);
    const child = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
    const outcome = await Promise.race([child.exited.then(() => new Response(child.stdout).text()), Bun.sleep(120_000).then(() => "hung")]);
    if (outcome === "hung") child.kill("SIGKILL");
    expect(outcome).not.toBe("hung");
    const result: { units: number; exact: boolean[]; leaked: string[][] } = JSON.parse(outcome);
    expect(result.units).toBeGreaterThan(1_000_000);
    expect(result.exact).toEqual([true, true]);
    expect(result.leaked).toEqual([[], []]);
  }, 180_000);
});
