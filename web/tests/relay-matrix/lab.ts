// Disposable docker lab for the relay guest matrix: PostgreSQL 17 with TLS, the target fixture and
// the denied-destination canary on one private /24. Every resource is named relay-bw-<run>-* and
// labelled with the run id and its owner (host and driver PID). Teardown on the normal path removes
// the run's containers (with their anonymous volumes), network and labelled volumes by exact label
// and verifies all are gone. After an abnormal exit nothing is torn down in process: the next start,
// or `run.ts clean`, removes resources whose owner on this host is dead. See docs/relay-guest-matrix.md.
import { execFile } from "node:child_process";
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
export type DockerCommand = (args: readonly string[]) => Promise<DockerResult>;

/** Runs the docker CLI as an ordinary awaited child. Stderr is redacted whole before its tail is taken. */
export function dockerCli(binary: string, secrets: RunSecrets): DockerCommand {
  return async args => {
    try {
      return await run(binary, args.slice(), { maxBuffer: OUTPUT_LIMIT });
    } catch (error) {
      const tail = secrets.tail(600);
      tail.write(String(Reflect.get(Object(error), "stderr") ?? "").trim());
      throw new Error(`docker ${args.slice(0, 2).join(" ")} failed (${String(Reflect.get(Object(error), "code") ?? "error")}): ${tail.read()}`);
    }
  };
}

export interface LabOptions {
  readonly dir: string;
  readonly bun: string;
  readonly matrixDir: string;
  readonly secrets: RunSecrets;
  readonly docker?: DockerCommand;
  readonly ip?: IpCommand;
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

/** An a.b.c.d or a.b.c.d/n destination with every octet at most 255 and n at most 32, as a prefix. */
function destinationPrefix(dst: string): string | undefined {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/.exec(dst);
  if (!match || match.slice(1, 5).some(octet => Number(octet) > 255)) return undefined;
  const bits = match[5] ?? "32";
  return Number(bits) > 32 ? undefined : `${match.slice(1, 5).join(".")}/${bits}`;
}

/**
 * Destinations in `ip -j -4 route show table all` output. Only each entry's dst is read, never
 * its type, so any route the kernel holds counts. dst "default" is ignored, a bare address is a
 * /32, and an entry without a usable dst fails the lab start rather than being skipped.
 */
export function routedSubnets(json: string): string[] {
  let routes: unknown;
  try { routes = JSON.parse(json); } catch { throw new Error("ip -j route output is not JSON"); }
  if (!Array.isArray(routes)) throw new Error("ip -j route output is not a list of route entries");
  return routes.flatMap((route: unknown, index) => {
    const dst = typeof route === "object" && route !== null ? (route as { dst?: unknown }).dst : undefined;
    if (dst === "default") return [];
    const prefix = typeof dst === "string" ? destinationPrefix(dst) : undefined;
    if (!prefix) throw new Error(`ip -j route entry ${index} has no usable dst: ${JSON.stringify(route)}`);
    return [prefix];
  });
}

/** The first candidate /24 that overlaps none of the given subnets. */
export function freeSubnet(used: readonly string[]): string | undefined {
  const octet = OCTETS.find(candidate => !used.some(other => overlaps(`172.31.${candidate}.0/24`, other)));
  return octet === undefined ? undefined : `172.31.${octet}.0/24`;
}

export type IpCommand = (args: readonly string[]) => Promise<string>;
const ip: IpCommand = async args => (await run("ip", args.slice(), { timeout: 10_000 })).stdout;

/** Destinations routed on this host, from every IPv4 table: a policy-table route counts as much as a main one. */
export async function hostRoutedSubnets(read: IpCommand = ip): Promise<string[]> {
  return routedSubnets(await read(["-j", "-4", "route", "show", "table", "all"]));
}

async function usedSubnets(command: DockerCommand, ip: IpCommand): Promise<string[]> {
  const networks = lines((await command(["network", "ls", "-q"])).stdout);
  const docked = networks.length ? (await command(["network", "inspect", "-f", "{{range .IPAM.Config}}{{.Subnet}} {{end}}"].concat(networks))).stdout : "";
  const addresses = await ip(["-4", "-o", "addr", "show"]);
  const assigned = Array.from(addresses.matchAll(/inet (\d+\.\d+\.\d+\.\d+\/\d+)/g), match => match[1] ?? "");
  return docked.split(/\s+/).filter(Boolean).concat(await hostRoutedSubnets(ip), assigned);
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

async function until<T>(label: string, ms: number, probe: () => Promise<T | undefined>): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await probe().catch(() => undefined);
    if (value !== undefined) return value;
    await Bun.sleep(250);
  }
  throw new Error(`${label} not ready within ${ms} ms`);
}

/** Removes every container (with its anonymous volumes), network and volume matching a label filter, then lists what is left. */
async function removeLabelled(command: DockerCommand, filter: string, problems: string[]): Promise<{ removed: string[]; left: string[] }> {
  const list = (args: readonly string[]) => command(args.concat(["--filter", filter])).then(result => lines(result.stdout), (error: unknown) => {
    problems.push(`could not list ${args.slice(0, 2).join(" ")}: ${String(error)}`);
    return [];
  });
  const remove = (label: string, args: readonly string[]) => command(args).then(() => undefined, (error: unknown) => { problems.push(`${label}: ${String(error)}`); });
  const kinds = [{ name: "containers", list: ["ps", "-a", "-q"], remove: ["rm", "-f", "-v"] }, { name: "networks", list: ["network", "ls", "-q"], remove: ["network", "rm"] },
    { name: "volumes", list: ["volume", "ls", "-q"], remove: ["volume", "rm"] }];
  const removed: string[] = [];
  // In this order: rm -v removes only the containers' anonymous volumes; a named volume goes only if it carries the label.
  for (const kind of kinds) {
    const names = await list(kind.list);
    if (!names.length) continue;
    await remove(`remove ${kind.name}`, kind.remove.concat(names));
    removed.push(`${kind.name} ${names.join(" ")}`);
  }
  const left: string[] = [];
  for (const kind of kinds) {
    const names = await list(kind.list);
    if (names.length) left.push(`${kind.name} ${names.join(" ")}`);
  }
  return { removed, left };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Reflect.get(Object(error), "code") === "EPERM";
  }
}

/**
 * Removes, by exact owner label, the resources of earlier drivers on this host whose process is gone,
 * and returns what it removed. A live owner PID, even a reused one, keeps its resources.
 */
export async function removeDeadOwners(command: DockerCommand): Promise<string[]> {
  const owners = new Set<string>();
  for (const kind of [["ps", "-a"], ["network", "ls"], ["volume", "ls"]]) {
    const { stdout } = await command(kind.concat(["--filter", `label=${OWNER_LABEL}`, "--format", `{{.Label "${OWNER_LABEL}"}}`]));
    for (const owner of lines(stdout)) owners.add(owner);
  }
  const host = hostname();
  const removed: string[] = [];
  for (const owner of owners) {
    const [ownerHost, pid] = [owner.slice(0, owner.lastIndexOf(":")), Number(owner.slice(owner.lastIndexOf(":") + 1))];
    if (ownerHost !== host || !Number.isSafeInteger(pid) || pid <= 0 || alive(pid)) continue;
    const problems: string[] = [];
    const found = await removeLabelled(command, `label=${OWNER_LABEL}=${owner}`, problems);
    if (problems.length || found.left.length) throw new Error(`could not remove resources of dead owner ${owner}: ${problems.concat(found.left).join("; ")}`);
    removed.push(`${owner}: ${found.removed.join("; ")}`);
  }
  return removed;
}

/** Creates the lab network on the first candidate /24 that overlaps no docker network, route or address. */
async function createNetwork(command: DockerCommand, ip: IpCommand, labels: readonly string[], name: string): Promise<string> {
  const subnet = freeSubnet(await usedSubnets(command, ip));
  if (!subnet) throw new Error("No free /24 in 172.31.200.0-172.31.249.0 for the relay matrix lab");
  const gateway = subnet.replace(/\.0\/24$/, ".1");
  await command(["network", "create", "--subnet", subnet, "--gateway", gateway].concat(labels, [name]));
  return subnet;
}

const PG_SCRIPT = "install -o postgres -m 600 /certs/db.key /tmp/db.key && install -o postgres -m 644 /certs/db.crt /tmp/db.crt && " +
  "install -o postgres -m 600 /secrets/pg-password /tmp/pg-password && " +
  "exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tmp/db.crt -c ssl_key_file=/tmp/db.key -c hba_file=/etc/pg_hba.conf " +
  // debug1 records "unexpected EOF on client connection" when a client closes without Terminate.
  "-c log_connections=on -c log_disconnections=on -c log_min_messages=debug1 -c 'log_line_prefix=%m [%p] '";

function openCount(text: string): number | null {
  try {
    const reply: unknown = JSON.parse(text);
    const open: unknown = reply && typeof reply === "object" ? Reflect.get(reply, "open") : undefined;
    return typeof open === "number" ? open : null;
  } catch {
    return null;
  }
}

/** Asks the fixture's control port how many target connections are open; a missing, truncated or malformed reply is null. */
export function fixtureOpenAt(host: string, port: number): Promise<number | null> {
  return new Promise(resolve => {
    let text = "";
    const socket = createConnection({ host, port });
    socket.setTimeout(5000, () => { socket.destroy(); resolve(null); });
    socket.on("data", chunk => { text += String(chunk); });
    socket.on("error", () => resolve(null));
    socket.on("close", () => resolve(openCount(text)));
  });
}

export async function startLab(options: LabOptions, owner: { add(close: () => Promise<void>): void }): Promise<Lab> {
  const command = options.docker ?? dockerCli("docker", options.secrets);
  await removeDeadOwners(command);
  const id = randomBytes(4).toString("hex");
  const labels = ["--label", `${LAB_LABEL}=${id}`, "--label", `${OWNER_LABEL}=${hostname()}:${process.pid}`];
  owner.add(async () => {
    const problems: string[] = [];
    const { left } = await removeLabelled(command, `label=${LAB_LABEL}=${id}`, problems);
    const all = problems.concat(left.map(names => `${names} left for run ${id}`));
    if (all.length) throw new Error(all.join("; "));
  });
  const { dir, secrets } = options;
  const pgPassword = randomBytes(18).toString("hex");
  const tokenSecret = randomBytes(32).toString("hex");
  secrets.add(pgPassword);
  secrets.add(tokenSecret);
  const prefix = `relay-bw-${id}`;
  const names: Record<Role, string> = { pg: `${prefix}-pg`, fixture: `${prefix}-fixture`, canary: `${prefix}-canary` };
  const network = `${prefix}-net`;

  await mkdir(dir, { recursive: true, mode: 0o700 });
  await certificates(dir);
  const tokenSecretPath = join(dir, "token-secret");
  await writeFile(tokenSecretPath, `${tokenSecret}\n`, { mode: 0o600 });
  await writeFile(join(dir, "pg-password"), pgPassword, { mode: 0o600 });
  await writeFile(join(dir, "pg_hba.conf"), "local all all trust\nhostssl all all 0.0.0.0/0 scram-sha-256\nhost all all 0.0.0.0/0 reject\n", { mode: 0o644 });

  const subnet = await createNetwork(command, options.ip ?? ip, labels, network);
  const base = subnet.slice(0, subnet.lastIndexOf(".") + 1);
  const addresses: LabAddresses = { pg: `${base}10`, canary: `${base}20`, fixture: `${base}30` };
  const container = (role: Role, args: readonly string[]) =>
    command(["run", "-d", "--name", names[role]].concat(labels, ["--network", network, "--ip", addresses[role]], args));
  // PGDATA on tmpfs: the image's VOLUME would otherwise leave an anonymous volume behind.
  await container("pg", ["-e", "POSTGRES_PASSWORD_FILE=/tmp/pg-password", "-e", "POSTGRES_USER=waffle", "-e", "POSTGRES_DB=waffle",
    "--tmpfs", "/var/lib/postgresql/data", "-v", `${join(dir, "certs")}:/certs:ro`, "-v", `${join(dir, "pg-password")}:/secrets/pg-password:ro`,
    "-v", `${join(dir, "pg_hba.conf")}:/etc/pg_hba.conf:ro`, "--entrypoint", "sh", POSTGRES, "-c", PG_SCRIPT]);
  const bunMount = ["-v", `${options.bun}:/usr/local/bin/bun:ro`, "-v", `${options.matrixDir}:/matrix:ro`];
  await container("canary", bunMount.concat([DEBIAN, "bun", "/matrix/canary.ts"]));
  await container("fixture", bunMount.concat(["-v", `${join(dir, "certs")}:/certs:ro`, DEBIAN, "bun", "/matrix/fixture-server.ts"]));

  const logs = async (role: Role, since?: string) => {
    const window = since ? ["--since", since] : [];
    const { stdout, stderr } = await command(["logs"].concat(window, [names[role]]));
    return lines(stdout).concat(lines(stderr));
  };
  const psql = async (sql: string) => (await command(["exec", names.pg, "psql", "-U", "waffle", "-d", "waffle", "-tAc", sql])).stdout.trim();
  const ready = (role: Role) => until(names[role], 120_000, async () => (await logs(role)).some(line => line.includes('"event":"listening"')) || undefined);
  await ready("canary");
  await ready("fixture");
  await until(names.pg, 180_000, async () => await command(["exec", names.pg, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "waffle"]).then(() => true, () => undefined));
  const pgLogLevel = await psql("SHOW log_min_messages").catch(() => null);

  return {
    id, subnet, addresses, pgPassword, pgLogLevel, tokenSecret, tokenSecretPath, caPath: join(dir, "certs", "ca.crt"), logs,
    fixtureOpen: () => fixtureOpenAt(addresses.fixture, 16),
    pgSessions: async () => {
      const count = await psql("SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()").catch(() => "");
      return /^\d+$/.test(count) ? Number(count) : null;
    },
  };
}
