// Disposable docker lab for the relay guest matrix: PostgreSQL 17 with TLS, the target fixture and
// the denied-destination canary on one private /24. Every resource is named relay-bw-<run>-* and
// labelled with the run id; teardown removes only resources whose label matches this run.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const LABEL = "dev.bun-wasm.relay-matrix.run";
const POSTGRES = "postgres:17.2-alpine3.21@sha256:7e5df973a74872482e320dcbdeb055e178d6f42de0558b083892c50cda833c96";
const DEBIAN = "debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e";
/** Candidate third octets in 172.31.0.0/16; 251 belongs to the earlier relay-qual lab. */
const OCTETS = Array.from({ length: 50 }, (_, index) => 200 + index);

interface LabAddresses {
  readonly pg: string;
  readonly canary: string;
  readonly fixture: string;
}

export interface Lab {
  readonly id: string;
  readonly subnet: string;
  readonly addresses: LabAddresses;
  readonly caPath: string;
  readonly pgPassword: string;
  readonly tokenSecretPath: string;
  readonly tokenSecret: string;
  /** Log lines of one lab container, optionally only those written at or after `since` (RFC 3339). */
  logs(role: Role, since?: string): Promise<string[]>;
  fixtureOpen(): Promise<number | null>;
  pgSessions(): Promise<number | null>;
  close(): Promise<string[]>;
}

type Role = "pg" | "fixture" | "canary";

async function docker(args: readonly string[], timeout = 120_000): Promise<string> {
  const { stdout } = await run("docker", args.slice(), { timeout, maxBuffer: 64 << 20 });
  return stdout.trim();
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

async function usedSubnets(): Promise<string[]> {
  const networks = (await docker(["network", "ls", "-q"])).split("\n").filter(Boolean);
  const docked = networks.length ? await docker(["network", "inspect", "-f", "{{range .IPAM.Config}}{{.Subnet}} {{end}}"].concat(networks)) : "";
  const { stdout: routes } = await run("ip", ["-4", "route", "show"], { timeout: 10_000 });
  const { stdout: addresses } = await run("ip", ["-4", "-o", "addr", "show"], { timeout: 10_000 });
  const routed = routes.split("\n").map(line => line.split(" ")[0] ?? "").filter(value => value.includes("/"));
  const assigned = Array.from(addresses.matchAll(/inet (\d+\.\d+\.\d+\.\d+\/\d+)/g), match => match[1] ?? "");
  return docked.split(/\s+/).filter(Boolean).concat(routed, assigned);
}

/** Creates the lab network on the first candidate /24 that overlaps no docker network, route or address. */
async function createNetwork(name: string, id: string): Promise<string> {
  const used = await usedSubnets();
  for (const octet of OCTETS) {
    const subnet = `172.31.${octet}.0/24`;
    if (used.some(other => overlaps(subnet, other))) continue;
    const created = await docker(["network", "create", "--subnet", subnet, "--gateway", `172.31.${octet}.1`, "--label", `${LABEL}=${id}`, name]).then(() => true, () => false);
    if (created) return subnet;
  }
  throw new Error("No free /24 in 172.31.200.0-172.31.249.0 for the relay matrix lab");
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

/** Removes one container or network only when its run label is ours. Returns a problem or undefined. */
async function removeOwned(kind: "container" | "network", name: string, id: string): Promise<string | undefined> {
  const format = kind === "container" ? `{{index .Config.Labels "${LABEL}"}}` : `{{index .Labels "${LABEL}"}}`;
  const label = await docker([kind, "inspect", "-f", format, name], 30_000).catch(() => undefined);
  if (label === undefined) return undefined;
  if (label !== id) return `${kind} ${name} is not owned by run ${id}; left in place`;
  const removed = await docker(kind === "container" ? ["rm", "-f", name] : ["network", "rm", name], 60_000).then(() => true, () => false);
  return removed ? undefined : `${kind} ${name} could not be removed`;
}

export async function startLab(dir: string, bun: string, matrixDir: string, owner: { add(close: () => Promise<void>): void }): Promise<Lab> {
  const id = randomBytes(4).toString("hex");
  const prefix = `relay-bw-${id}`;
  const names: Record<Role, string> = { pg: `${prefix}-pg`, fixture: `${prefix}-fixture`, canary: `${prefix}-canary` };
  const network = `${prefix}-net`;
  const created: string[] = [];
  let closed: Promise<string[]> | undefined;
  const close = () => {
    closed ??= (async () => {
      const problems: string[] = [];
      for (const name of created.toReversed()) {
        const problem = await removeOwned("container", name, id);
        if (problem) problems.push(problem);
      }
      const networkProblem = await removeOwned("network", network, id);
      if (networkProblem) problems.push(networkProblem);
      const left = await docker(["ps", "-a", "-q", "--filter", `label=${LABEL}=${id}`]).catch(() => "unknown");
      if (left) problems.push(`containers left for run ${id}: ${left}`);
      const leftNetwork = await docker(["network", "ls", "-q", "--filter", `label=${LABEL}=${id}`]).catch(() => "unknown");
      if (leftNetwork) problems.push(`network left for run ${id}: ${leftNetwork}`);
      return problems;
    })();
    return closed;
  };
  owner.add(async () => { const problems = await close(); if (problems.length) throw new Error(problems.join("; ")); });

  await mkdir(dir, { recursive: true, mode: 0o700 });
  await certificates(dir);
  const pgPassword = randomBytes(18).toString("hex");
  const tokenSecret = randomBytes(32).toString("hex");
  const tokenSecretPath = join(dir, "token-secret");
  await writeFile(tokenSecretPath, `${tokenSecret}\n`, { mode: 0o600 });
  await writeFile(join(dir, "pg_hba.conf"), "local all all trust\nhostssl all all 0.0.0.0/0 scram-sha-256\nhost all all 0.0.0.0/0 reject\n", { mode: 0o644 });

  const subnet = await createNetwork(network, id);
  const base = subnet.slice(0, subnet.lastIndexOf(".") + 1);
  const addresses: LabAddresses = { pg: `${base}10`, canary: `${base}20`, fixture: `${base}30` };
  const container = async (role: Role, args: readonly string[]) => {
    created.push(names[role]);
    await docker(["run", "-d", "--name", names[role], "--label", `${LABEL}=${id}`, "--network", network, "--ip", addresses[role]].concat(args), 600_000);
  };
  await container("pg", ["-e", `POSTGRES_PASSWORD=${pgPassword}`, "-e", "POSTGRES_USER=waffle", "-e", "POSTGRES_DB=waffle",
    "-v", `${join(dir, "certs")}:/certs:ro`, "-v", `${join(dir, "pg_hba.conf")}:/etc/pg_hba.conf:ro`, "--entrypoint", "sh", POSTGRES, "-c",
    "install -o postgres -m 600 /certs/db.key /tmp/db.key && install -o postgres -m 644 /certs/db.crt /tmp/db.crt && " +
    "exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tmp/db.crt -c ssl_key_file=/tmp/db.key -c hba_file=/etc/pg_hba.conf " +
    "-c log_connections=on -c log_disconnections=on -c 'log_line_prefix=%m [%p] '"]);
  const bunMount = ["-v", `${bun}:/usr/local/bin/bun:ro`, "-v", `${matrixDir}:/matrix:ro`];
  await container("canary", bunMount.concat([DEBIAN, "bun", "/matrix/canary.ts"]));
  await container("fixture", bunMount.concat(["-v", `${join(dir, "certs")}:/certs:ro`, DEBIAN, "bun", "/matrix/fixture-server.ts"]));

  const logs = async (role: Role, since?: string) => {
    const window = since ? ["--since", since] : [];
    const { stdout, stderr } = await run("docker", ["logs"].concat(window, [names[role]]), { timeout: 30_000, maxBuffer: 64 << 20 });
    return stdout.split("\n").concat(stderr.split("\n")).filter(Boolean);
  };
  const ready = (role: Role, text: string) => until(`${names[role]}`, 120_000, async () => (await logs(role)).some(line => line.includes(text)) || undefined);
  await ready("canary", '"event":"listening"');
  await ready("fixture", '"event":"listening"');
  await until(names.pg, 180_000, async () => await docker(["exec", names.pg, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "waffle"], 15_000).then(() => true, () => undefined));

  return {
    id, subnet, addresses, pgPassword, tokenSecret, tokenSecretPath, caPath: join(dir, "certs", "ca.crt"), logs, close,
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
      const count = await docker(["exec", names.pg, "psql", "-U", "waffle", "-d", "waffle", "-tAc",
        "SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()"], 30_000).catch(() => "");
      return /^\d+$/.test(count) ? Number(count) : null;
    },
  };
}
