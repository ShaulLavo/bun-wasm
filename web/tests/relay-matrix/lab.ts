// Disposable docker lab for the relay guest matrix: PostgreSQL 17 with TLS, the target fixture and
// the denied-destination canary on one private /24. Every resource is named relay-bw-<run>-* and
// labelled with the run id and its owner (host and driver PID). Docker CLIs run in their own process
// group, so a terminal Ctrl+C reaches only this driver. Teardown waits for creates already in flight,
// then removes the run's containers (with their anonymous volumes), network and labelled volumes, and
// verifies all are gone. A driver killed outright cannot tear down; the next driver on the host
// removes resources whose owner PID is dead.
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { RunSecrets } from "../../../tests/servers/tls.ts";

const run = promisify(execFile);
const LAB_LABEL = "dev.bun-wasm.relay-matrix.run";
const OWNER_LABEL = "dev.bun-wasm.relay-matrix.owner";
const OUTPUT_LIMIT = 64 << 20;
const POSTGRES = "postgres:17.2-alpine3.21@sha256:7e5df973a74872482e320dcbdeb055e178d6f42de0558b083892c50cda833c96";
const DEBIAN = "debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e";
/** Candidate third octets in 172.31.0.0/16; 251 belongs to the earlier relay-qual lab. */
const OCTETS = Array.from({ length: 50 }, (_, index) => 200 + index);
const CREATE_MS = 600_000;

interface LabAddresses {
  readonly pg: string;
  readonly canary: string;
  readonly fixture: string;
}

type Role = "pg" | "fixture" | "canary";

export interface DockerResult {
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs one docker command. Its error names the subcommand and stderr tail, never the full argv. */
export type DockerCommand = (args: readonly string[], timeoutMs: number) => Promise<DockerResult>;

/** Collects one pipe, up to OUTPUT_LIMIT bytes. */
function capture(stream: NodeJS.ReadableStream): { text(): string; over(): boolean } {
  const chunks: Buffer[] = [];
  let bytes = 0;
  stream.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes <= OUTPUT_LIMIT) chunks.push(chunk);
  });
  return { text: () => Buffer.concat(chunks).toString("utf8"), over: () => bytes > OUTPUT_LIMIT };
}

/**
 * Runs the docker CLI as its own process-group leader, so Ctrl+C in the terminal never kills it
 * mid-request. At its deadline the CLI is killed, and the command settles only once it has exited.
 * Each pipe is capped, and stderr is redacted whole before its tail is taken.
 */
export function dockerCli(binary: string, secrets: RunSecrets): DockerCommand {
  return (args, timeoutMs) => new Promise((resolve, reject) => {
    const command = `docker ${args.slice(0, 2).join(" ")}`;
    const child = spawn(binary, args.slice(), { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const stdout = capture(child.stdout);
    const stderr = capture(child.stderr);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    child.once("error", error => { clearTimeout(timer); reject(new Error(`${command} could not start: ${error.message}`)); });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error(`${command} gave no answer within ${timeoutMs} ms and was killed`));
      if (stdout.over() || stderr.over()) return reject(new Error(`${command} wrote more than ${OUTPUT_LIMIT} bytes to one pipe`));
      if (code === 0) return resolve({ stdout: stdout.text(), stderr: stderr.text() });
      const tail = secrets.tail(600);
      tail.write(stderr.text().trim());
      reject(new Error(`${command} ${code === null ? `killed by ${String(signal)}` : `exited ${code}`}: ${tail.read()}`));
    });
  });
}

export interface LabOptions {
  readonly dir: string;
  readonly bun: string;
  readonly matrixDir: string;
  readonly secrets: RunSecrets;
  readonly signal: AbortSignal;
  readonly docker?: DockerCommand;
}

export interface Lab {
  readonly id: string;
  readonly subnet: string;
  readonly addresses: LabAddresses;
  readonly caPath: string;
  readonly pgPassword: string;
  readonly pgLogLevel: string | null;
  readonly tokenSecretPath: string;
  readonly tokenSecret: string;
  /** Log lines of one lab container, optionally only those written at or after `since` (RFC 3339). */
  logs(role: Role, since?: string): Promise<string[]>;
  fixtureOpen(): Promise<number | null>;
  pgSessions(): Promise<number | null>;
  close(): Promise<string[]>;
}

async function openssl(args: readonly string[]): Promise<void> {
  await run("openssl", args.slice(), { timeout: 30_000 });
}

/** Parses a.b.c.d/n into its network number and mask. */
function cidr(value: string): { base: number; mask: number } | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/.exec(value.trim());
  if (!match) return undefined;
  const bits = Number(match[5]);
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  const base = match.slice(1, 5).reduce((sum, octet) => (sum * 256 + Number(octet)) >>> 0, 0);
  return { base: (base & mask) >>> 0, mask };
}

function overlaps(left: string, right: string): boolean {
  const a = cidr(left), b = cidr(right);
  if (!a || !b) return false;
  const mask = (a.mask & b.mask) >>> 0;
  return ((a.base & mask) >>> 0) === ((b.base & mask) >>> 0);
}

function lines(text: string): string[] {
  return text.split("\n").map(line => line.trim()).filter(Boolean);
}

async function usedSubnets(command: DockerCommand): Promise<string[]> {
  const networks = lines((await command(["network", "ls", "-q"], 60_000)).stdout);
  const docked = networks.length ? (await command(["network", "inspect", "-f", "{{range .IPAM.Config}}{{.Subnet}} {{end}}"].concat(networks), 60_000)).stdout : "";
  const { stdout: routes } = await run("ip", ["-4", "route", "show"], { timeout: 10_000 });
  const { stdout: addresses } = await run("ip", ["-4", "-o", "addr", "show"], { timeout: 10_000 });
  const routed = routes.split("\n").map(line => line.split(" ")[0] ?? "").filter(value => value.includes("/"));
  const assigned = Array.from(addresses.matchAll(/inet (\d+\.\d+\.\d+\.\d+\/\d+)/g), match => match[1] ?? "");
  return docked.split(/\s+/).filter(Boolean).concat(routed, assigned);
}

async function certificates(dir: string): Promise<void> {
  const certs = join(dir, "certs");
  await mkdir(certs, { recursive: true });
  const key = (name: string) => join(certs, `${name}.key`);
  const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"];
  await openssl(["req", "-x509"].concat(ec, ["-days", "2", "-subj", "/CN=relay-bw matrix CA", "-keyout", key("ca"), "-out", join(certs, "ca.crt")]));
  for (const [name, san] of [["db", "db.internal.test"], ["fixture", "fixture.internal.test"], ["wrong", "wrong.example.invalid"]] as const) {
    await openssl(["req"].concat(ec, ["-subj", `/CN=${san}`, "-keyout", key(name), "-out", join(certs, `${name}.csr`)]));
    await writeFile(join(certs, `${name}.ext`), `subjectAltName=DNS:${san}\n`);
    await openssl(["x509", "-req", "-in", join(certs, `${name}.csr`), "-CA", join(certs, "ca.crt"), "-CAkey", key("ca"), "-CAcreateserial", "-days", "2", "-extfile", join(certs, `${name}.ext`), "-out", join(certs, `${name}.crt`)]);
    await chmod(key(name), 0o644);
  }
  await chmod(key("ca"), 0o600);
}

async function until<T>(label: string, ms: number, signal: AbortSignal, probe: () => Promise<T | undefined>): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    signal.throwIfAborted();
    const value = await probe().catch(() => undefined);
    if (value !== undefined) return value;
    await Bun.sleep(250);
  }
  throw new Error(`${label} not ready within ${ms} ms`);
}

/** Removes every container (with its anonymous volumes), network and volume matching a label filter, then lists what is left. */
async function removeLabelled(command: DockerCommand, filter: string, problems: string[]): Promise<string[]> {
  const list = (args: readonly string[]) => command(args.concat(["--filter", filter]), 60_000).then(result => lines(result.stdout), (error: unknown) => {
    problems.push(`could not list ${args.slice(0, 2).join(" ")}: ${String(error)}`);
    return [];
  });
  const remove = (label: string, args: readonly string[]) => command(args, 120_000).then(() => undefined, (error: unknown) => { problems.push(`${label}: ${String(error)}`); });
  // rm -v removes only the containers' anonymous volumes; a named volume goes only if it carries the label.
  const containers = await list(["ps", "-a", "-q"]);
  if (containers.length) await remove("remove containers", ["rm", "-f", "-v"].concat(containers));
  const networks = await list(["network", "ls", "-q"]);
  if (networks.length) await remove("remove network", ["network", "rm"].concat(networks));
  const volumes = await list(["volume", "ls", "-q"]);
  if (volumes.length) await remove("remove volumes", ["volume", "rm"].concat(volumes));
  const left: string[] = [];
  for (const kind of [["ps", "-a", "-q"], ["network", "ls", "-q"], ["volume", "ls", "-q"]]) {
    const names = await list(kind);
    if (names.length) left.push(`${kind[0] === "ps" ? "containers" : `${kind[0]}s`} ${names.join(" ")}`);
  }
  return left;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Reflect.get(Object(error), "code") === "EPERM";
  }
}

/** Removes, by exact owner label, the resources of earlier drivers on this host whose process is gone. */
async function removeStale(command: DockerCommand): Promise<void> {
  const owners = new Set<string>();
  for (const kind of [["ps", "-a"], ["network", "ls"], ["volume", "ls"]]) {
    const { stdout } = await command(kind.concat(["--filter", `label=${OWNER_LABEL}`, "--format", `{{.Label "${OWNER_LABEL}"}}`]), 60_000);
    for (const owner of lines(stdout)) owners.add(owner);
  }
  const host = hostname();
  for (const owner of owners) {
    const [ownerHost, pid] = [owner.slice(0, owner.lastIndexOf(":")), Number(owner.slice(owner.lastIndexOf(":") + 1))];
    if (ownerHost !== host || !Number.isSafeInteger(pid) || pid <= 0 || alive(pid)) continue;
    const problems: string[] = [];
    const left = await removeLabelled(command, `label=${OWNER_LABEL}=${owner}`, problems);
    if (problems.length || left.length) throw new Error(`could not remove resources of dead owner ${owner}: ${problems.concat(left).join("; ")}`);
  }
}

/**
 * Owns one run's docker work. Every docker command the lab issues (the stale-owner sweep, creates,
 * reads) is tracked: none starts once the run is aborted or closing, and close waits for those in
 * flight before it sweeps and reports, so no lab command runs after the report. Cleanup is
 * confirmed only when every create exited 0: a failed create may still be committed by the Engine
 * (Docker exits 125 both for a rejection and for a lost response), so it is reported, as is a
 * failed stale-owner sweep.
 */
class LabResources {
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly failures: string[] = [];
  private closing: Promise<string[]> | undefined;
  private readonly filter: string;
  constructor(private readonly command: DockerCommand, readonly id: string, private readonly signal: AbortSignal) {
    this.filter = `label=${LAB_LABEL}=${id}`;
  }
  /** Labels every resource of this run carries. */
  labels(): string[] {
    return ["--label", `${LAB_LABEL}=${this.id}`, "--label", `${OWNER_LABEL}=${hostname()}:${process.pid}`];
  }
  /** A docker command whose failure says nothing about cleanup. */
  run(args: readonly string[], timeoutMs: number): Promise<DockerResult> {
    return this.track(() => this.command(args, timeoutMs));
  }
  create(args: readonly string[]): Promise<DockerResult> {
    return this.track(() => this.command(args, CREATE_MS), error => `cleanup unconfirmed, the Engine may still commit this create: ${String(error)}`);
  }
  removeStale(): Promise<void> {
    return this.track(() => removeStale(this.command), error => `stale-owner sweep failed: ${String(error)}`);
  }
  close(): Promise<string[]> {
    this.closing ??= this.sweep();
    return this.closing;
  }
  private async track<T>(work: () => Promise<T>, failure?: (error: unknown) => string): Promise<T> {
    if (this.closing) throw new Error("lab is closing");
    this.signal.throwIfAborted();
    const pending = work();
    this.inflight.add(pending);
    try {
      return await pending;
    } catch (error) {
      if (failure) this.failures.push(failure(error));
      throw error;
    } finally {
      this.inflight.delete(pending);
    }
  }
  private async sweep(): Promise<string[]> {
    await Promise.allSettled(Array.from(this.inflight));
    const problems = this.failures.slice();
    const left = await removeLabelled(this.command, this.filter, problems);
    return problems.concat(left.map(names => `${names} left for run ${this.id}`));
  }
}

/** Creates the lab network on the first candidate /24 that overlaps no docker network, route or address. */
async function createNetwork(resources: LabResources, name: string): Promise<string> {
  const used = await usedSubnets((args, timeoutMs) => resources.run(args, timeoutMs));
  const octet = OCTETS.find(candidate => !used.some(other => overlaps(`172.31.${candidate}.0/24`, other)));
  if (octet === undefined) throw new Error("No free /24 in 172.31.200.0-172.31.249.0 for the relay matrix lab");
  await resources.create(["network", "create", "--subnet", `172.31.${octet}.0/24`, "--gateway", `172.31.${octet}.1`].concat(resources.labels(), [name]));
  return `172.31.${octet}.0/24`;
}

const PG_SCRIPT = "install -o postgres -m 600 /certs/db.key /tmp/db.key && install -o postgres -m 644 /certs/db.crt /tmp/db.crt && " +
  "install -o postgres -m 600 /secrets/pg-password /tmp/pg-password && " +
  "exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tmp/db.crt -c ssl_key_file=/tmp/db.key -c hba_file=/etc/pg_hba.conf " +
  // debug1 records "unexpected EOF on client connection" when a client closes without Terminate.
  "-c log_connections=on -c log_disconnections=on -c log_min_messages=debug1 -c 'log_line_prefix=%m [%p] '";

export async function startLab(options: LabOptions, owner: { add(close: () => Promise<void>): void }): Promise<Lab> {
  const resources = new LabResources(options.docker ?? dockerCli("docker", options.secrets), randomBytes(4).toString("hex"), options.signal);
  owner.add(async () => { const problems = await resources.close(); if (problems.length) throw new Error(problems.join("; ")); });
  const command: DockerCommand = (args, timeoutMs) => resources.run(args, timeoutMs);
  await resources.removeStale();
  const { dir, secrets } = options;
  const pgPassword = randomBytes(18).toString("hex");
  const tokenSecret = randomBytes(32).toString("hex");
  secrets.add(pgPassword);
  secrets.add(tokenSecret);
  const prefix = `relay-bw-${resources.id}`;
  const names: Record<Role, string> = { pg: `${prefix}-pg`, fixture: `${prefix}-fixture`, canary: `${prefix}-canary` };
  const network = `${prefix}-net`;

  await mkdir(dir, { recursive: true, mode: 0o700 });
  await certificates(dir);
  const tokenSecretPath = join(dir, "token-secret");
  await writeFile(tokenSecretPath, `${tokenSecret}\n`, { mode: 0o600 });
  await writeFile(join(dir, "pg-password"), pgPassword, { mode: 0o600 });
  await writeFile(join(dir, "pg_hba.conf"), "local all all trust\nhostssl all all 0.0.0.0/0 scram-sha-256\nhost all all 0.0.0.0/0 reject\n", { mode: 0o644 });

  const subnet = await createNetwork(resources, network);
  const base = subnet.slice(0, subnet.lastIndexOf(".") + 1);
  const addresses: LabAddresses = { pg: `${base}10`, canary: `${base}20`, fixture: `${base}30` };
  const container = (role: Role, args: readonly string[]) =>
    resources.create(["run", "-d", "--name", names[role]].concat(resources.labels(), ["--network", network, "--ip", addresses[role]], args));
  // PGDATA on tmpfs: the image's VOLUME would otherwise leave an anonymous volume behind.
  await container("pg", ["-e", "POSTGRES_PASSWORD_FILE=/tmp/pg-password", "-e", "POSTGRES_USER=waffle", "-e", "POSTGRES_DB=waffle",
    "--tmpfs", "/var/lib/postgresql/data", "-v", `${join(dir, "certs")}:/certs:ro`, "-v", `${join(dir, "pg-password")}:/secrets/pg-password:ro`,
    "-v", `${join(dir, "pg_hba.conf")}:/etc/pg_hba.conf:ro`, "--entrypoint", "sh", POSTGRES, "-c", PG_SCRIPT]);
  const bunMount = ["-v", `${options.bun}:/usr/local/bin/bun:ro`, "-v", `${options.matrixDir}:/matrix:ro`];
  await container("canary", bunMount.concat([DEBIAN, "bun", "/matrix/canary.ts"]));
  await container("fixture", bunMount.concat(["-v", `${join(dir, "certs")}:/certs:ro`, DEBIAN, "bun", "/matrix/fixture-server.ts"]));

  const logs = async (role: Role, since?: string) => {
    const window = since ? ["--since", since] : [];
    const { stdout, stderr } = await command(["logs"].concat(window, [names[role]]), 30_000);
    return lines(stdout).concat(lines(stderr));
  };
  const psql = async (sql: string) => (await command(["exec", names.pg, "psql", "-U", "waffle", "-d", "waffle", "-tAc", sql], 30_000)).stdout.trim();
  const ready = (role: Role) => until(names[role], 120_000, options.signal, async () => (await logs(role)).some(line => line.includes('"event":"listening"')) || undefined);
  await ready("canary");
  await ready("fixture");
  await until(names.pg, 180_000, options.signal, async () => await command(["exec", names.pg, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "waffle"], 15_000).then(() => true, () => undefined));
  const pgLogLevel = await psql("SHOW log_min_messages").catch(() => null);

  return {
    id: resources.id, subnet, addresses, pgPassword, pgLogLevel, tokenSecret, tokenSecretPath, caPath: join(dir, "certs", "ca.crt"), logs, close: () => resources.close(),
    fixtureOpen: () => new Promise(resolve => {
      let text = "";
      const socket = createConnection({ host: addresses.fixture, port: 16 });
      socket.setTimeout(5000, () => { socket.destroy(); resolve(null); });
      socket.on("data", chunk => { text += String(chunk); });
      socket.on("error", () => resolve(null));
      socket.on("close", () => {
        const open: unknown = text ? Reflect.get(JSON.parse(text), "open") : null;
        resolve(typeof open === "number" ? open : null);
      });
    }),
    pgSessions: async () => {
      const count = await psql("SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()").catch(() => "");
      return /^\d+$/.test(count) ? Number(count) : null;
    },
  };
}
