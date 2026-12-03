// `bun run deploy`, after `bun build.ts`: deploys the preview Worker, proves its public hosts serve
// this build, then deploys the site Worker and proves bun.shaulavo.dev serves it. The site only goes
// live once the preview hosts its pages point at are verified. When a step fails, both Workers go
// back to the versions that were live before this run.
import { origin, previewHost, waitForPreviewHost, waitForSite } from "./live-checks";

const workers = { preview: ["--config", "wrangler.preview.jsonc"], site: [] as string[] };
type Worker = keyof typeof workers;

async function run(args: readonly string[]): Promise<string> {
  const child = Bun.spawn(["bun", "run", "--silent", "wrangler"].concat(args), { cwd: import.meta.dir, stdout: "pipe", stderr: "inherit" });
  const output = await new Response(child.stdout).text();
  if (await child.exited !== 0) throw new Error(`wrangler ${args.join(" ")} failed:\n${output}`);
  return output;
}

/** The one version serving all of a Worker's traffic, or null before its first deploy. */
async function liveVersion(worker: Worker): Promise<string | null> {
  const status = JSON.parse(await run(["deployments", "status", "--json"].concat(workers[worker]))) as { versions?: { version_id: string; percentage: number }[] } | null;
  const versions = status?.versions ?? [];
  if (versions.length === 0) return null;
  if (versions.length !== 1 || versions[0]!.percentage !== 100) throw new Error(`${worker} Worker is split across versions; settle it before deploying`);
  return versions[0]!.version_id;
}

async function restore(prior: Record<Worker, string | null>, reason: string): Promise<void> {
  for (const worker of ["site", "preview"] as const) {
    const version = prior[worker];
    if (version === null) {
      console.error(`restore: ${worker} Worker had no deployment before this run; nothing to roll back to`);
      continue;
    }
    if (await liveVersion(worker) === version) continue;
    await run(["rollback", version, "--yes", "--message", reason.slice(0, 100)].concat(workers[worker]));
    console.error(`restore: ${worker} Worker is back on ${version}`);
  }
}

const prior: Record<Worker, string | null> = { preview: await liveVersion("preview"), site: await liveVersion("site") };
console.log(`before: preview Worker ${prior.preview}, site Worker ${prior.site}`);
try {
  console.log(await run(["deploy"].concat(workers.preview)));
  await waitForPreviewHost();
  console.log(`live: ${previewHost} answers as this build's preview Worker`);
  console.log(await run(["deploy"]));
  const files = await waitForSite();
  console.log(`live: ${origin} serves this build (${files} files verified)`);
} catch (error) {
  console.error(String(error));
  await restore(prior, "deploy check failed");
  process.exit(1);
}
