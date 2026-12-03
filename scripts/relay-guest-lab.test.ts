import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RunSecrets } from "../tests/servers/tls.ts";
import { startLab, type DockerCommand, type DockerResult } from "../web/tests/relay-matrix/lab.ts";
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

interface FakeResource { kind: "container" | "network" | "volume"; name: string; label: string | null; volumes: string[] }

/**
 * An in-memory docker for the lab owner. A gate can hold any create until the test releases it.
 * `anonymousVolumes` gives a container without a tmpfs PGDATA an anonymous volume that `rm -v` misses.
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
    if (first === "rm") return this.remove(args.filter(arg => !arg.startsWith("-")).slice(1));
    if (first === "volume" && second === "ls") return ok(this.filtered("volume", args));
    if (first === "volume" && second === "inspect") return this.resources.has(args[2] ?? "") ? ok() : this.fail("no such volume");
    if (first === "volume" && second === "rm") return this.remove(args.slice(2));
    if (first === "logs") return ok('{"event":"listening"}');
    if (first === "exec" && args.includes("psql")) return ok("debug1");
    return ok();
  }
  private run(args: readonly string[]): DockerResult {
    const failure = this.failRun?.(args);
    if (failure) throw failure;
    const volumes = args.includes("/var/lib/postgresql/data") || !args.some(arg => arg.startsWith("postgres:")) ? [] : [`anon${++this.volumeCount}`];
    for (const volume of volumes) this.add("volume", volume, null, []);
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
  private fail(message: string): never {
    throw new Error(message);
  }
}

async function labOptions(docker: FakeDocker, controller = new AbortController()) {
  return { dir: join(await scratch(), "lab"), bun: "/usr/bin/true", matrixDir: "/tmp", secrets: new RunSecrets(), signal: controller.signal, docker: docker.command };
}

async function until(probe: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !probe(); attempt++) await Bun.sleep(10);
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

  test("teardown removes and verifies the anonymous volumes of the run's containers", async () => {
    const docker = new FakeDocker();
    const owner = new Owner();
    await startLab(await labOptions(docker), owner);
    docker.resources.set("anon-left", { kind: "volume", name: "anon-left", label: null, volumes: [] });
    const pg = Array.from(docker.resources.values()).find(item => item.name.endsWith("-pg"));
    pg?.volumes.push("anon-left");
    expect(await owner.close()).toEqual([]);
    expect(docker.calls.some(call => call.join(" ") === "volume rm anon-left")).toBe(true);
    expect(docker.resources.has("anon-left")).toBe(false);
  });

  test("teardown reports a volume it could not remove", async () => {
    const docker = new FakeDocker();
    const owner = new Owner();
    await startLab(await labOptions(docker), owner);
    docker.resources.set("anon-stuck", { kind: "volume", name: "anon-stuck", label: null, volumes: [] });
    Array.from(docker.resources.values()).find(item => item.name.endsWith("-pg"))?.volumes.push("anon-stuck");
    docker.refuse.add("volume rm anon-stuck");
    const problems = (await owner.close()).join("\n");
    expect(problems).toContain("remove volume anon-stuck");
    expect(problems).toContain("volume anon-stuck of run");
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
process.stdout.write("token " + secret.slice(0, 9));
setTimeout(() => process.stdout.write(secret.slice(9) + " end\\n"), 30);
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

async function serve(mode: "clean" | "exit23" | "ignore") {
  const dir = await scratch();
  const script = join(dir, "server.ts");
  await writeFile(script, SERVER);
  const secrets = new RunSecrets();
  const secret = "relay-matrix-secret-0123456789abcdef";
  secrets.add(secret);
  const [tcp, udp] = [await freePort(), await freePort()];
  const owner = new Owner();
  const server = await startServer({ argv: [process.execPath, script, String(tcp), String(udp), mode, secret], env: process.env, tcpPort: tcp, udpPort: udp,
    secrets, signal: new AbortController().signal, graceMs: 1000 }, owner);
  await Bun.sleep(150);
  expect(await owner.close()).toEqual([]);
  return { server, secret, verdict: evaluateShutdown(server.shutdown())[0] };
}

describe("relay server supervision", () => {
  test("a clean SIGTERM exit qualifies, and a secret split across output chunks never reaches the log", async () => {
    const { server, secret, verdict } = await serve("clean");
    expect(verdict?.pass).toBe(true);
    expect(server.shutdown()).toMatchObject({ runningAtStop: true, exitedWithinGrace: true, code: 0, tcpReleased: true, udpReleased: true });
    expect(server.log()).toContain("token [redacted run secret] end");
    expect(server.log()).not.toContain(secret.slice(9));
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
