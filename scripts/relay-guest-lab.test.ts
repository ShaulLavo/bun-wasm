import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createSocket } from "node:dgram";
import { hostname } from "node:os";
import { join } from "node:path";
import { RunSecrets } from "../tests/servers/tls.ts";
import { dockerCli, fixtureOpenAt, freeSubnet, hostRoutedSubnets, routedSubnets, startLab, type DockerCommand, type DockerResult } from "../web/tests/relay-matrix/lab.ts";
import { evaluateCleanup, evaluateFinalCanary, evaluateShutdown } from "../web/tests/relay-matrix/matrix.ts";
import { guestDiagnostics, main, Owner, parseRows, settleCleanup, watchCanary } from "../web/tests/relay-matrix/run.ts";
import { startServer } from "../web/tests/relay-matrix/server.ts";
import { fetchInputUrl } from "../tests/helpers/fetch-input.ts";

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
 * An in-memory docker for the lab owner. PostgreSQL without a tmpfs PGDATA gets an anonymous volume. `rm -v` removes a container's anonymous
 * volumes and leaves named ones, as Docker does.
 */
class FakeDocker {
  readonly calls: string[][] = [];
  readonly resources = new Map<string, FakeResource>();
  failRun: ((args: readonly string[]) => Error | undefined) | undefined;
  readonly refuse = new Set<string>();
  private volumeCount = 0;
  readonly command: DockerCommand = async args => {
    this.calls.push(args.slice());
    const line = args.join(" ");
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

async function labOptions(docker: FakeDocker) {
  return { dir: join(await scratch(), "lab"), bun: "/usr/bin/true", matrixDir: "/tmp", secrets: new RunSecrets(), docker: docker.command };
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
    secrets, graceMs: 1000 }, owner);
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

  test("a server command that fails to spawn is never signalled, and the run records it as an early exit", async () => {
    const kills = spyOn(ChildProcess.prototype, "kill");
    const groupKills = spyOn(process, "kill");
    try {
      const owner = new Owner();
      const server = startServer({ argv: [join(await scratch(), "missing-relay")], env: process.env, tcpPort: await freePort(), udpPort: await freeUdpPort(), secrets: new RunSecrets(), graceMs: 1000 }, owner);
      await expect(server.ready()).rejects.toThrow("server exited with signal spawn-error before it was ready");
      expect(await owner.close()).toEqual([]);
      expect(server.shutdown()).toMatchObject({ runningAtStop: false, code: null, signal: "spawn-error" });
      expect(evaluateShutdown(server.shutdown())[0]?.reason).toBe("server exited before the matrix stopped it");
      expect(kills).not.toHaveBeenCalled();
      expect(groupKills).not.toHaveBeenCalled();
    } finally {
      kills.mockRestore();
      groupKills.mockRestore();
    }
  });

  test("a server that exits before it is ready stops its /readyz poll", async () => {
    // A poll that outlived its server kept calling the global fetch for the rest of its 60 s window,
    // into later test files of the same process (tools-cache-reuse in CI run 47467741668).
    const fetches = spyOn(globalThis, "fetch");
    try {
      const owner = new Owner();
      const tcpPort = await freePort();
      const server = startServer({ argv: [join(await scratch(), "missing-relay")], env: process.env, tcpPort, udpPort: await freeUdpPort(), secrets: new RunSecrets(), graceMs: 1000 }, owner);
      await expect(server.ready()).rejects.toThrow("before it was ready");
      const polls = () => fetches.mock.calls.filter(([input]) => fetchInputUrl(input).includes(`:${tcpPort}/readyz`)).length;
      const reported = polls();
      // Four poll intervals: a live poll asks again in each of them.
      await Bun.sleep(1000);
      expect(polls()).toBe(reported);
      expect(await owner.close()).toEqual([]);
    } finally {
      fetches.mockRestore();
    }
  });

  test("a readiness answer that arrives after the server exited does not make it ready", async () => {
    // The child exits only once a /readyz request is in the handler, and leaves its stdout open, so the
    // exit report waits for the pipe. The request in flight is answered "ready" 250 ms later; it must
    // not win, and exit must abort it.
    const received = join(await scratch(), "received");
    let aborted: Promise<boolean> | undefined;
    const readyz = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(request) {
        aborted ??= new Promise(resolve => request.signal.addEventListener("abort", () => resolve(true), { once: true }));
        await writeFile(received, "");
        await Bun.sleep(250);
        return Response.json({ webtransport: true });
      },
    });
    try {
      const owner = new Owner();
      const child = `until [ -e "$0" ]; do sleep 0.01; done; sleep 0.8 & exit 23`;
      const server = startServer({ argv: ["/bin/sh", "-c", child, received], env: process.env, tcpPort: Number(readyz.url.port), udpPort: await freeUdpPort(), secrets: new RunSecrets(), graceMs: 1000 }, owner);
      await expect(server.ready()).rejects.toThrow("server exited with code 23 before it was ready");
      expect(await Promise.race([aborted, Bun.sleep(1000).then(() => false)])).toBe(true);
      expect(await owner.close()).toEqual([]);
    } finally {
      await readyz.stop(true);
    }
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
 * A docker CLI stub over a file-backed Engine: one file per resource, holding its labels. STUB_MODE
 * "redact" makes `run` fail with the secret in STUB_STATE/secret followed by a long diagnostic.
 */
const DOCKER_STUB = `
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const state = process.env.STUB_STATE ?? "";
const args = process.argv.slice(2);
const values = (flag: string) => args.flatMap((arg, index) => args[index - 1] === flag ? [arg] : []);
const store = join(state, "resources");
mkdirSync(store, { recursive: true });
const commit = (kind: string, name: string) => writeFileSync(join(store, kind + "." + name), JSON.stringify(values("--label")));
const [first, second] = args;
if (first === "run" && process.env.STUB_MODE === "redact") {
  process.stderr.write("Error response from daemon: invalid password " + readFileSync(join(state, "secret"), "utf8") + " " + "x".repeat(570));
  process.exit(1);
}
if (first === "network" && second === "create") commit("network", args.at(-1) ?? "");
if (first === "run") commit("container", values("--name")[0] ?? "");
const kind = first === "ps" ? "container" : (first === "network" || first === "volume") && second === "ls" ? first : undefined;
if (kind) {
  const filter = values("--filter")[0]?.slice("label=".length);
  const key = values("--format")[0]?.match(/\\.Label "([^"]+)"/)?.[1];
  for (const file of readdirSync(store).filter(file => file.startsWith(kind + "."))) {
    const labels: string[] = JSON.parse(readFileSync(join(store, file), "utf8"));
    if (filter && !labels.some(label => label === filter || label.startsWith(filter + "="))) continue;
    console.log(key ? (labels.find(label => label.startsWith(key + "="))?.slice(key.length + 1) ?? "") : file.slice(kind.length + 1));
  }
}
const removed = first === "rm" ? ["container", args.slice(1).filter(arg => !arg.startsWith("-"))] as const
  : (first === "network" || first === "volume") && second === "rm" ? [first, args.slice(2)] as const : undefined;
if (removed) for (const name of removed[1]) rmSync(join(store, removed[0] + "." + name), { force: true });
if (first === "logs") console.log('{"event":"listening"}');
if (first === "exec") console.log("debug1");
`;

/** A stub Engine in a fresh scratch directory, with a `docker` launcher in its own bin directory. */
async function stubEngine(mode = ""): Promise<{ dir: string; state: string; bin: string; stub: string; resources(): Promise<string[]> }> {
  const dir = await scratch();
  const state = join(dir, "engine");
  const bin = join(dir, "bin");
  await mkdir(join(state, "resources"), { recursive: true });
  await mkdir(bin);
  await writeFile(join(dir, "docker-stub.ts"), DOCKER_STUB);
  const stub = join(bin, "docker");
  await writeFile(stub, `#!/bin/sh\nSTUB_STATE=${JSON.stringify(state)} STUB_MODE=${JSON.stringify(mode)} exec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(dir, "docker-stub.ts"))} "$@"\n`, { mode: 0o755 });
  return { dir, state, bin, stub, resources: async () => (await readdir(join(state, "resources"))).toSorted() };
}

const OWNER = "dev.bun-wasm.relay-matrix.owner";

function deadPid(): number {
  return Bun.spawnSync(["true"]).pid;
}

/** Resources of a dead driver on this host, a live one (this test), another host, and one without an owner label. */
async function seedOwners(state: string): Promise<void> {
  const dead = deadPid();
  const seed: [string, string[]][] = [
    ["container.dead-c", ["dev.bun-wasm.relay-matrix.run=old", `${OWNER}=${hostname()}:${dead}`]],
    ["network.dead-n", ["dev.bun-wasm.relay-matrix.run=old", `${OWNER}=${hostname()}:${dead}`]],
    ["volume.dead-v", ["dev.bun-wasm.relay-matrix.run=old", `${OWNER}=${hostname()}:${dead}`]],
    ["container.live-c", ["dev.bun-wasm.relay-matrix.run=live", `${OWNER}=${hostname()}:${process.pid}`]],
    ["container.other-host-c", ["dev.bun-wasm.relay-matrix.run=far", `${OWNER}=elsewhere.invalid:${dead}`]],
    ["container.unowned-c", ["dev.bun-wasm.relay-matrix.run=bare"]],
  ];
  for (const [file, labels] of seed) await writeFile(join(state, "resources", file), JSON.stringify(labels));
}

const KEPT = ["container.live-c", "container.other-host-c", "container.unowned-c"];

describe("relay matrix docker CLI and recovery", () => {
  test("docker stderr is redacted before its tail is taken", async () => {
    const engine = await stubEngine("redact");
    const secret = "a1b2c3d4e5f60718293a4b5c6d7e8f901234";
    await writeFile(join(engine.state, "secret"), secret);
    const secrets = new RunSecrets();
    secrets.add(secret);
    const error = await dockerCli(engine.stub, secrets)(["run", "-d", "--name", "x"]).then(() => undefined, (failure: unknown) => String(failure));
    expect(error).toContain("docker run -d failed (1): ");
    expect(error).toContain("[redacted run secret]");
    expect(fragments(secret).filter(piece => error?.includes(piece))).toEqual([]);
  });

  test("a new lab first removes, by exact owner label, only the resources of dead drivers on this host; a live owner PID keeps its resources", async () => {
    const engine = await stubEngine();
    await seedOwners(engine.state);
    const owner = new Owner();
    const options = { dir: join(engine.dir, "lab"), bun: "/usr/bin/true", matrixDir: "/tmp", secrets: new RunSecrets() };
    await startLab({ ...options, docker: dockerCli(engine.stub, options.secrets) }, owner);
    expect((await engine.resources()).filter(file => !KEPT.includes(file)).every(file => file.includes("relay-bw-"))).toBe(true);
    expect(await owner.close()).toEqual([]);
    expect(await engine.resources()).toEqual(KEPT);
  });

  test("`run.ts clean` removes the resources of dead owners on this host and prints them", async () => {
    const engine = await stubEngine();
    await seedOwners(engine.state);
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../web/tests/relay-matrix/run.ts"), "clean"],
      { stdout: "pipe", stderr: "pipe", env: { ...process.env, PATH: `${engine.bin}:${process.env.PATH ?? ""}` } });
    const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    expect(code).toBe(0);
    expect(stdout).toMatch(/^removed [^\n]+:\d+: containers dead-c; networks dead-n; volumes dead-v\n$/);
    expect(await engine.resources()).toEqual(KEPT);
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

describe("relay matrix evidence boundaries", () => {
  test("guest console and stderr are redacted whole before they are clipped, so a secret across a clip leaves no fragment", () => {
    const secret = "guest-diagnostic-secret-0123456789abcdef";
    const secrets = new RunSecrets();
    secrets.add(secret);
    // The console limit is 400 and the stderr tail 4,000: each secret straddles its boundary.
    const consoleLine = "x".repeat(400 - 20) + secret + " after";
    const stderr = "before " + secret + "y".repeat(4000 - 20);
    const whole = "error: " + secret;
    const { console, stderrTail } = guestDiagnostics(secrets, [consoleLine, whole], stderr);
    const text = JSON.stringify({ console, stderrTail });
    expect(fragments(secret).filter(piece => text.includes(piece))).toEqual([]);
    expect(console[1]).toBe("error: [redacted run secret]");
    expect(console[0]?.length).toBeLessThanOrEqual(400);
    expect(stderrTail.length).toBeLessThanOrEqual(4000);
  });

  test("non-JSON guest stdout is redacted whole before it is clipped into the run error", () => {
    const secret = "guest-stdout-secret-0123456789abcdef";
    const secrets = new RunSecrets();
    secrets.add(secret);
    const stdout = `{"row":"done"}\n${"z".repeat(400 - 15)}${secret} trailing\nplain ${secret}\n`;
    const { rows, unparsed } = parseRows(stdout, secrets);
    expect(rows).toEqual([{ row: "done" }]);
    expect(unparsed).toHaveLength(2);
    expect(unparsed[1]).toBe("plain [redacted run secret]");
    expect(unparsed.every(line => line.length <= 400)).toBe(true);
    expect(fragments(secret).filter(piece => unparsed.join("\n").includes(piece))).toEqual([]);
  });

  test("a truncated, malformed or non-object fixture-control reply is a failed probe, and the cleanup row fails", async () => {
    const replies = ['{"open":', "not json", "[1]", '{"open":"2"}', '{"open":2}'];
    const results: (number | null)[] = [];
    for (const reply of replies) {
      const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open(socket) { socket.end(reply); }, data() {} } });
      try {
        results.push(await fixtureOpenAt("127.0.0.1", server.port));
      } finally {
        server.stop(true);
      }
    }
    expect(results).toEqual([null, null, null, null, 2]);
    expect(evaluateCleanup("websocket", { fixtureOpen: null, pgSessions: 0, canaryAccepts: 0 })[0]).toMatchObject({ pass: false, reason: "fixture has null open connection(s)" });
  });

  test("once a cleanup probe fails, a later zero cannot pass the cleanup row", async () => {
    const replies: (number | null)[] = [null, 0];
    const probes: string[] = [];
    const settled = await settleCleanup({
      fixtureOpen: async () => { probes.push("fixture"); return replies.length ? replies.shift() ?? null : 0; },
      pgSessions: async () => 0,
    });
    expect(settled).toEqual({ fixtureOpen: null, pgSessions: 0 });
    expect(probes).toEqual(["fixture"]);
    expect(evaluateCleanup("websocket", { ...settled, canaryAccepts: 0 })[0]?.pass).toBe(false);
  });

  test("a nonzero count is retried until it settles at zero", async () => {
    const replies = [2, 1, 0];
    const settled = await settleCleanup({ fixtureOpen: async () => replies.shift() ?? 0, pgSessions: async () => 0 });
    expect(settled).toEqual({ fixtureOpen: 0, pgSessions: 0 });
  });

  test("an xresolve host route blocks the /24 that holds it", () => {
    const routes = JSON.stringify([{ type: "xresolve", dst: "172.31.200.5", dev: "wg0", table: "9", flags: [] }]);
    expect(routedSubnets(routes)).toEqual(["172.31.200.5/32"]);
    expect(freeSubnet(routedSubnets(routes))).toBe("172.31.201.0/24");
  });

  test("subnet selection reads ip's JSON routes from every table and counts each dst, whatever its type", async () => {
    const routes = [
      { dst: "default", gateway: "192.168.1.1", dev: "eth0", protocol: "dhcp", flags: [] },
      { type: "xresolve", dst: "172.31.200.5", dev: "wg0", table: "9", flags: [] },
      { type: "broadcast", dst: "172.31.201.255", dev: "br0", table: "local", protocol: "kernel", scope: "link", prefsrc: "172.31.201.1", flags: [] },
      { type: "local", dst: "172.31.202.1", dev: "br1", table: "local", protocol: "kernel", scope: "host", prefsrc: "172.31.202.1", flags: [] },
      // A route type iproute2 does not print today still names its destination in dst.
      { type: "some-future-type", dst: "172.31.203.0/25", table: "77", flags: [] },
      { dst: "172.31.204.9", dev: "wg1", table: "51820", flags: [] },
      { dst: "10.0.0.0/8", gateway: "10.1.1.1", dev: "wg0", flags: [] },
    ];
    const asked: string[][] = [];
    const ip = async (args: readonly string[]) => { asked.push(args.slice()); return JSON.stringify(routes); };
    const routed = await hostRoutedSubnets(ip);
    expect(asked).toEqual([["-j", "-4", "route", "show", "table", "all"]]);
    expect(routed).toEqual(["172.31.200.5/32", "172.31.201.255/32", "172.31.202.1/32", "172.31.203.0/25", "172.31.204.9/32", "10.0.0.0/8"]);
    expect(freeSubnet(routed)).toBe("172.31.205.0/24");
    expect(freeSubnet([])).toBe("172.31.200.0/24");
    // Only dst "default" is ignored; any other prefix, however wide, blocks every candidate it covers.
    expect(freeSubnet(routedSubnets(JSON.stringify([{ dst: "default" }, { dst: "172.16.0.0/12", dev: "wg0" }])))).toBeUndefined();
  });

  test("a route entry without a usable dst fails instead of being skipped", () => {
    for (const routes of [[{ type: "unicast", dev: "eth0", flags: [] }], [{ dst: "172.31.300.0/24" }], [{ dst: "172.31.200.0/33" }], [{ dst: 7 }], { dst: "default" }]) {
      expect(() => routedSubnets(JSON.stringify(routes))).toThrow(/route/);
    }
    expect(() => routedSubnets("172.31.200.0/24 dev br0")).toThrow(/route/);
  });

  test("the lab does not start when a host route has no dst", async () => {
    const docker = new FakeDocker();
    const owner = new Owner();
    const ip = async (args: readonly string[]) => args.includes("route") ? JSON.stringify([{ dst: "default" }, { type: "unicast", dev: "eth0", flags: [] }]) : "";
    await expect(startLab({ ...(await labOptions(docker)), ip }, owner)).rejects.toThrow(/route entry 1 has no usable dst/);
    expect(docker.calls.some(call => call[0] === "network" && call[1] === "create")).toBe(false);
    expect(await owner.close()).toEqual([]);
  });

  test("the final canary count runs after the relay stops and before the lab is removed, so a late accept fails the run", async () => {
    const canary: string[] = [];
    const order: string[] = [];
    const owner = new Owner();
    owner.add(async () => { order.push("lab removed"); });
    const finalCanary = watchCanary(owner, { logs: async () => canary.slice() }, "2026-12-03T00:00:00Z");
    // The relay is still finishing an outbound dial to the denied destination when it is stopped.
    owner.add(async () => { canary.push('{"event":"accept","port":443}'); order.push("relay stopped"); });
    expect(await owner.close()).toEqual([]);
    expect(order).toEqual(["relay stopped", "lab removed"]);
    expect(finalCanary()).toBe(1);
    expect(evaluateFinalCanary(finalCanary())[0]).toMatchObject({ row: "denied-canary-final", pass: false, reason: "canary accepted 1 connection(s) by the time the relay stopped" });
    expect(evaluateFinalCanary(0)[0]?.pass).toBe(true);
    expect(evaluateFinalCanary(null)[0]?.reason).toBe("no final canary count");
  });
});
