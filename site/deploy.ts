// `bun run deploy`, after `bun build.ts`: uploads both Workers as new versions, moves the preview
// Worker's traffic to its new version and proves its public hosts answer as this build would, then
// moves the site Worker's traffic and proves its custom domain serves this build. The site only
// switches once the preview hosts its pages point at are verified. When a step fails, both Workers
// go back to the versions that were live before this run.
//
// Only versions move. Routes and custom domains are not versioned and a rollback cannot restore
// them, so this script never changes them: change them on their own with `wrangler triggers deploy`.
// A Worker's first deploy, which creates it and its routes, is `wrangler deploy` (docs/sandbox-deployment.md).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { origin, previewHost, waitForPreviewHost, waitForSite } from "./live-checks";

const workers = { preview: ["--config", "wrangler.preview.jsonc"], site: [] as string[] };
export type Worker = keyof typeof workers;

async function run(args: readonly string[], env: Record<string, string> = {}): Promise<string> {
  const child = Bun.spawn(["bun", "run", "--silent", "wrangler"].concat(args), { cwd: import.meta.dir, env: { ...process.env, ...env }, stdout: "pipe", stderr: "inherit" });
  const output = await new Response(child.stdout).text();
  if (await child.exited !== 0) throw new Error(`wrangler ${args.join(" ")} failed:\n${output}`);
  return output;
}

/** The one version serving all of a Worker's traffic. */
async function liveVersion(worker: Worker): Promise<string> {
  const output = await run(["deployments", "status", "--json"].concat(workers[worker])).catch(error => {
    throw new Error(`Cannot read the ${worker} Worker's live version. A Worker's first deploy is \`bun run wrangler deploy${workers[worker].map(arg => " " + arg).join("")}\`.\n${String(error)}`);
  });
  const versions = (JSON.parse(output) as { versions?: { version_id: string; percentage: number }[] }).versions ?? [];
  if (versions.length !== 1 || versions[0]!.percentage !== 100) throw new Error(`${worker} Worker is not on exactly one version; settle it before deploying`);
  return versions[0]!.version_id;
}

/** Uploads this build as a new version of `worker` without sending it any traffic. */
async function upload(worker: Worker, scratch: string): Promise<string> {
  const record = join(scratch, `${worker}.ndjson`);
  await run(["versions", "upload", "--message", "bun run deploy"].concat(workers[worker]), { WRANGLER_OUTPUT_FILE_PATH: record });
  const events = (await Bun.file(record).text()).split("\n").filter(Boolean).map(line => JSON.parse(line) as { type?: string; version_id?: string });
  const version = events.find(event => event.type === "version-upload")?.version_id;
  if (!version) throw new Error(`wrangler versions upload recorded no ${worker} version`);
  return version;
}

async function activate(worker: Worker, version: string, message: string): Promise<void> {
  await run(["versions", "deploy", "--version-id", version, "--percentage", "100", "--yes", "--message", message.slice(0, 100)].concat(workers[worker]));
  console.log(`${worker} Worker now serves ${version}`);
}

export interface Versions {
  live(worker: Worker): Promise<string>;
  activate(worker: Worker, version: string, message: string): Promise<void>;
}

/** Moves each Worker this run activated back to its recorded version; one failure never skips the other. */
export async function restore(prior: Record<Worker, string>, activated: ReadonlySet<Worker>, versions: Versions = { live: liveVersion, activate }): Promise<void> {
  const failures: unknown[] = [];
  for (const worker of ["site", "preview"] as const) {
    if (!activated.has(worker)) continue;
    if (await versions.live(worker).catch(() => undefined) === prior[worker]) continue;
    await versions.activate(worker, prior[worker], "deploy check failed; restoring the previous version").catch(error => failures.push(error));
  }
  if (failures.length) throw new AggregateError(failures, "Restoring the previous Worker versions failed; restore them by hand (docs/sandbox-deployment.md)");
}

async function deploy(): Promise<void> {
  const scratch = await mkdtemp(join(tmpdir(), "bun-wasm-deploy-"));
  try {
    const prior: Record<Worker, string> = { preview: await liveVersion("preview"), site: await liveVersion("site") };
    console.log(`before: preview Worker ${prior.preview}, site Worker ${prior.site}`);
    const next = { preview: await upload("preview", scratch), site: await upload("site", scratch) };
    const activated = new Set<Worker>();
    try {
      activated.add("preview");
      await activate("preview", next.preview, "bun run deploy");
      await waitForPreviewHost();
      console.log(`live: ${previewHost} answers as this build's preview Worker`);
      activated.add("site");
      await activate("site", next.site, "bun run deploy");
      const files = await waitForSite();
      console.log(`live: ${origin} serves this build (${files} files verified)`);
    } catch (error) {
      console.error(String(error));
      await restore(prior, activated);
      process.exitCode = 1;
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) await deploy();
