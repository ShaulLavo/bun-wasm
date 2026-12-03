// Disposable docker lab for the relay guest matrix: PostgreSQL 17 with TLS, the target fixture and
// the denied-destination canary on one private /24. Every resource is named relay-bw-<run>-* and
// labelled with the run id. Docker CLIs run in their own process group, so a terminal Ctrl+C reaches
// only this driver. Teardown waits for creates already in flight, then removes the run's containers
// (with their anonymous volumes), network and labelled volumes, and verifies all are gone.
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import type { RunSecrets } from "../../../tests/servers/tls.ts";

const run = promisify(execFile);
const LAB_LABEL = "dev.bun-wasm.relay-matrix.run";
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

/** A docker command that ended without the Engine's answer: whatever it asked for may still happen. */
class UnconfirmedDockerError extends Error {
  override readonly name = "UnconfirmedDockerError";
}

/**
 * Runs the docker CLI as its own process-group leader, so Ctrl+C in the terminal never kills it
 * mid-request. Stderr is redacted whole before its tail is taken.
 */
export function dockerCli(binary: string, secrets: RunSecrets): DockerCommand {
  return (args, timeoutMs) => new Promise((resolve, reject) => {
    const command = `docker ${args.slice(0, 2).join(" ")}`;
    const child = spawn(binary, args.slice(), { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    child.once("error", error => { clearTimeout(timer); reject(new Error(`${command} could not start: ${error.message}`)); });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      const out = Buffer.concat(stdout).toString("utf8");
      if (code === 0) return resolve({ stdout: out, stderr: Buffer.concat(stderr).toString("utf8") });
      const tail = secrets.redact(Buffer.concat(stderr).toString("utf8").trim()).slice(-600);
      if (timedOut || signal) return reject(new UnconfirmedDockerError(`${command} ${timedOut ? `timed out after ${timeoutMs} ms` : `killed by ${signal}`}: ${tail}`));
      reject(new Error(`${command} failed (${String(code)}): ${tail}`));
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

/**
 * Owns one run's docker resources. Creates refuse to start once the run is aborted or closing;
 * close waits for creates already in flight, so nothing it should remove can appear afterwards.
 * A create that ended without the Engine's answer leaves cleanup unconfirmed.
 */
class LabResources {
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly unconfirmed: string[] = [];
  private closing: Promise<string[]> | undefined;
  private readonly filter: string;
  constructor(private readonly command: DockerCommand, readonly id: string, private readonly signal: AbortSignal) {
    this.filter = `label=${LAB_LABEL}=${id}`;
  }
  async create(args: readonly string[]): Promise<DockerResult> {
    if (this.closing) throw new Error("lab is closing");
    this.signal.throwIfAborted();
    const pending = this.command(args, CREATE_MS);
    this.inflight.add(pending);
    try {
      return await pending;
    } catch (error) {
      // By name, so an injected DockerCommand can report the same condition.
      if (error instanceof Error && error.name === "UnconfirmedDockerError") this.unconfirmed.push(error.message);
      throw error;
    } finally {
      this.inflight.delete(pending);
    }
  }
  closingOrAborted(): boolean {
    return Boolean(this.closing) || this.signal.aborted;
  }
  close(): Promise<string[]> {
    this.closing ??= this.sweep();
    return this.closing;
  }
  private async list(args: readonly string[], problems: string[]): Promise<string[]> {
    return this.command(args.concat(["--filter", this.filter]), 60_000).then(result => lines(result.stdout), (error: unknown) => {
      problems.push(`could not list ${args.slice(0, 2).join(" ")}: ${String(error)}`);
      return [];
    });
  }
  private async attempt(problems: string[], label: string, args: readonly string[]): Promise<void> {
    await this.command(args, 120_000).catch((error: unknown) => { problems.push(`${label}: ${String(error)}`); });
  }
  private async sweep(): Promise<string[]> {
    await Promise.allSettled(Array.from(this.inflight));
    const problems = this.unconfirmed.map(message => `cleanup unconfirmed, a create may still complete: ${message}`);
    // rm -v removes only the containers' anonymous volumes; a named volume is removed only if it carries this run's label.
    const containers = await this.list(["ps", "-a", "-q"], problems);
    if (containers.length) await this.attempt(problems, "remove containers", ["rm", "-f", "-v"].concat(containers));
    const networks = await this.list(["network", "ls", "-q"], problems);
    if (networks.length) await this.attempt(problems, "remove network", ["network", "rm"].concat(networks));
    const volumes = await this.list(["volume", "ls", "-q"], problems);
    if (volumes.length) await this.attempt(problems, "remove volumes", ["volume", "rm"].concat(volumes));
    return problems.concat(await this.verify());
  }
  private async verify(): Promise<string[]> {
    const problems: string[] = [];
    for (const kind of [["ps", "-a", "-q"], ["network", "ls", "-q"], ["volume", "ls", "-q"]]) {
      const left = await this.list(kind, problems);
      if (left.length) problems.push(`${kind[0] === "ps" ? "containers" : `${kind[0]}s`} left for run ${this.id}: ${left.join(" ")}`);
    }
    return problems;
  }
}

/** Creates the lab network on the first candidate /24 that overlaps no docker network, route or address. */
async function createNetwork(resources: LabResources, command: DockerCommand, name: string): Promise<string> {
  const used = await usedSubnets(command);
  for (const octet of OCTETS) {
    const subnet = `172.31.${octet}.0/24`;
    if (used.some(other => overlaps(subnet, other))) continue;
    const created = await resources.create(["network", "create", "--subnet", subnet, "--gateway", `172.31.${octet}.1`, "--label", `${LAB_LABEL}=${resources.id}`, name]).then(() => true, (error: unknown) => {
      if (resources.closingOrAborted()) throw error;
      return false;
    });
    if (created) return subnet;
  }
  throw new Error("No free /24 in 172.31.200.0-172.31.249.0 for the relay matrix lab");
}

const PG_SCRIPT = "install -o postgres -m 600 /certs/db.key /tmp/db.key && install -o postgres -m 644 /certs/db.crt /tmp/db.crt && " +
  "install -o postgres -m 600 /secrets/pg-password /tmp/pg-password && " +
  "exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tmp/db.crt -c ssl_key_file=/tmp/db.key -c hba_file=/etc/pg_hba.conf " +
  // debug1 records "unexpected EOF on client connection" when a client closes without Terminate.
  "-c log_connections=on -c log_disconnections=on -c log_min_messages=debug1 -c 'log_line_prefix=%m [%p] '";

export async function startLab(options: LabOptions, owner: { add(close: () => Promise<void>): void }): Promise<Lab> {
  const command = options.docker ?? dockerCli("docker", options.secrets);
  const resources = new LabResources(command, randomBytes(4).toString("hex"), options.signal);
  owner.add(async () => { const problems = await resources.close(); if (problems.length) throw new Error(problems.join("; ")); });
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

  const subnet = await createNetwork(resources, command, network);
  const base = subnet.slice(0, subnet.lastIndexOf(".") + 1);
  const addresses: LabAddresses = { pg: `${base}10`, canary: `${base}20`, fixture: `${base}30` };
  const container = (role: Role, args: readonly string[]) =>
    resources.create(["run", "-d", "--name", names[role], "--label", `${LAB_LABEL}=${resources.id}`, "--network", network, "--ip", addresses[role]].concat(args));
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
