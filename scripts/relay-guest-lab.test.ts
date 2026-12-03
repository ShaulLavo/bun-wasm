import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createSocket } from "node:dgram";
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
  /** Creates matching this lose their answer: the resource appears, the command reports it unconfirmed. */
  readonly lose = new Set<string>();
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
    const answer = this.answer(args);
    if (Array.from(this.lose).some(match => line.includes(match))) throw Object.assign(new Error(`${args.slice(0, 2).join(" ")} timed out`), { name: "UnconfirmedDockerError" });
    return answer;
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
    expect(problems).toContain(`volumes left for run ${lab.id}: run-stuck`);
  });

  test("a create that lost its Engine answer leaves cleanup unconfirmed", async () => {
    const docker = new FakeDocker();
    docker.lose.add("--name relay-bw-");
    const owner = new Owner();
    await expect(startLab(await labOptions(docker), owner)).rejects.toThrow("timed out");
    const problems = (await owner.close()).join("\n");
    expect(problems).toContain("cleanup unconfirmed, a create may still complete: run -d timed out");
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
  test("a server that exits before it is ready leaves its redacted diagnostic in server.log and the result", async () => {
    const dir = await scratch();
    const modules = join(dir, "node_modules");
    await mkdir(join(modules, "pg"), { recursive: true });
    await writeFile(join(modules, "pg/package.json"), JSON.stringify({ name: "pg", version: "8.16.3" }));
    const script = join(dir, "bad-server.ts");
    // A config error that quotes the token secret, then exit 9 without ever serving /readyz.
    await writeFile(script, `
const config = JSON.parse(await Bun.file(process.argv[2]).text());
const secret = (await Bun.file(config.tcp.tokenSecretFile).text()).trim();
process.stderr.write("config rejected: token secret " + secret + " is not allowed\\n");
process.exit(9);
`);
    const docker = new FakeDocker();
    let tokenSecret = "";
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const output = join(dir, "out");
      const code = await main(["--wasm", "/nonexistent/bun.wasm", "--pg-modules", modules, "--output", output, "--", process.execPath, script, "{config}"],
        { startLab: async (options, owner) => { const lab = await startLab({ ...options, docker: docker.command }, owner); tokenSecret = lab.tokenSecret; return lab; } });
      expect(code).toBe(1);
      expect(tokenSecret.length).toBe(64);
      const log = readFileSync(join(output, "server.log"), "utf8");
      expect(log).toContain("config rejected: token secret [redacted run secret] is not allowed");
      const result = readFileSync(join(output, "result.json"), "utf8");
      expect(result).toContain("server exited with code 9 before it was ready");
      expect(result).toContain("config rejected: token secret [redacted run secret]");
      expect(fragments(tokenSecret).filter(piece => log.includes(piece) || result.includes(piece))).toEqual([]);
    } finally {
      stderr.mockRestore();
    }
  });
});

/**
 * A docker CLI stub over a file-backed Engine the test controls. `network create` sends its request
 * and waits for the Engine's answer, so killing the CLI does not cancel the create, as with real Docker.
 */
const DOCKER_STUB = `#!/usr/bin/env bash
state="$STUB_STATE"
echo "call $$ $(ps -o pgid= -p $$ | tr -d ' ') $*" >> "$state/calls"
filter=""; label=""; prev=""
for arg in "$@"; do
  [ "$prev" = "--filter" ] && filter="\${arg#label=}"
  [ "$prev" = "--label" ] && label="$arg"
  prev="$arg"
done
case "$1 $2" in
  "network create")
    name="\${@: -1}"
    echo "$name $label" > "$state/request"
    while [ ! -f "$state/answer" ]; do sleep 0.02; done
    echo "answered $name" >> "$state/calls"
    echo "$name"; exit 0 ;;
  "network ls")
    [ -z "$filter" ] && exit 0
    for file in "$state"/net.*; do [ -f "$file" ] && [ "$(cat "$file")" = "$filter" ] && echo "\${file##*/net.}"; done
    exit 0 ;;
  "network rm")
    shift 2; for name in "$@"; do rm -f "$state/net.$name"; done; exit 0 ;;
  "run -d")
    printf 'Error response from daemon: invalid password %s ' "$(cat "$state/secret")" >&2
    head -c 570 /dev/zero | tr '\\0' x >&2
    exit 1 ;;
esac
exit 0
`;

async function dockerStub(dir: string): Promise<string> {
  const stub = join(dir, "docker");
  await writeFile(stub, DOCKER_STUB, { mode: 0o755 });
  return stub;
}

describe("relay matrix docker CLI", () => {
  test("docker stderr is redacted before its tail is taken", async () => {
    const dir = await scratch();
    const secret = "a1b2c3d4e5f60718293a4b5c6d7e8f901234";
    await writeFile(join(dir, "secret"), secret);
    const secrets = new RunSecrets();
    secrets.add(secret);
    process.env.STUB_STATE = dir;
    try {
      const error = await dockerCli(await dockerStub(dir), secrets)(["run", "-d", "--name", "x"], 10_000).then(() => undefined, (failure: unknown) => String(failure));
      expect(error).toContain("docker run -d failed (1): ");
      expect(error).toContain("[redacted run secret]");
      expect(fragments(secret).filter(piece => error?.includes(piece))).toEqual([]);
    } finally {
      delete process.env.STUB_STATE;
    }
  });

  test("Ctrl+C to the driver's process group leaves docker creates running; teardown waits for the Engine and removes the resource", async () => {
    const dir = await scratch();
    const state = join(dir, "engine");
    await mkdir(state);
    const modules = join(dir, "node_modules");
    await mkdir(join(modules, "pg"), { recursive: true });
    await writeFile(join(modules, "pg/package.json"), JSON.stringify({ name: "pg", version: "8.16.3" }));
    const marker = join(dir, "interrupted");
    const driver = join(dir, "driver.ts");
    const matrix = join(import.meta.dir, "../web/tests/relay-matrix");
    await writeFile(driver, `
import { writeFileSync } from "node:fs";
import { main } from ${JSON.stringify(join(matrix, "run.ts"))};
import { dockerCli, startLab } from ${JSON.stringify(join(matrix, "lab.ts"))};
const [stub, marker, ...argv] = process.argv.slice(2);
process.on("SIGINT", () => writeFileSync(marker, "SIGINT"));
process.exit(await main(argv, { startLab: (options, owner) => startLab({ ...options, docker: dockerCli(stub, options.secrets) }, owner) }));
`);
    const output = join(dir, "out");
    // The driver leads its own process group, as a terminal's foreground job does.
    const child = spawn(process.execPath, [driver, await dockerStub(dir), marker, "--wasm", "/nonexistent/bun.wasm", "--pg-modules", modules, "--output", output, "--", "server", "{config}"],
      { detached: true, stdio: "ignore", env: { ...process.env, STUB_STATE: state } });
    const exited = new Promise<number | null>(resolve => child.once("exit", code => resolve(code)));
    try {
      await until(() => existsSync(join(state, "request")), 60_000);
      process.kill(-(child.pid ?? 0), "SIGINT");
      await until(() => existsSync(marker), 10_000);
      // The Engine commits the network only now, after the terminal interrupt.
      const [name, label] = readFileSync(join(state, "request"), "utf8").trim().split(" ");
      await writeFile(join(state, `net.${name}`), label ?? "");
      await writeFile(join(state, "answer"), "");
      expect(await Promise.race([exited, Bun.sleep(60_000).then(() => "hung")])).toBe(1);
    } finally {
      if (child.exitCode === null) process.kill(-(child.pid ?? 0), "SIGKILL");
    }
    const calls = readFileSync(join(state, "calls"), "utf8").split("\n");
    const create = calls.find(line => line.includes(" network create "))?.split(" ") ?? [];
    expect(create[2]).not.toBe(String(child.pid));
    expect(calls.some(line => line.startsWith("answered "))).toBe(true);
    expect((await readdir(state)).filter(file => file.startsWith("net."))).toEqual([]);
    const result: unknown = JSON.parse(readFileSync(join(output, "result.json"), "utf8"));
    expect(Reflect.get(Object(result), "cleanupProblems")).toEqual([]);
    expect(String(Reflect.get(Object(result), "failure"))).toContain("interrupted by SIGINT");
  });
});
