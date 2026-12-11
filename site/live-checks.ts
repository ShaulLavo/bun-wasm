// What `deploy.ts` waits for after each Worker deploy. A cache-busting query string doesn't prove
// the edge has dropped the old copy, so each check compares the plain URLs with this build's bytes.
import { join } from "node:path";
import { templates } from "../sandbox/src/template-catalog";
import { projectTemplates } from "../web/src/playground/project-templates";
import { handlePreviewOriginRequest, type PreviewOriginAsset } from "../web/src/preview-origin/host";
import { RELAY_PATH, SW_PATH } from "../web/src/preview-origin/protocol";

const dist = join(import.meta.dir, "dist");
const previewDist = join(dist, "__preview-origin");
const readConfig = async <T>(name: string) => Bun.JSONC.parse(await Bun.file(join(import.meta.dir, name)).text()) as T;
const siteWorker = await readConfig<{ routes: { pattern: string }[] }>("wrangler.jsonc");
const previewWorker = await readConfig<{ vars: { PREVIEW_DOMAIN: string; IDE_ORIGINS: string } }>("wrangler.preview.jsonc");
const siteDomain = siteWorker.routes[0]?.pattern.replace(/\/\*$/, "");
if (!siteDomain || siteDomain.includes("*") || siteDomain.includes("/")) throw new Error("site/wrangler.jsonc has no single-host route");
// Checked against the same IDE_ORIGINS the preview Worker parses, so the gate tests the deployed config.
export const origin = `https://${siteDomain}`;
const ideOrigins = previewWorker.vars.IDE_ORIGINS.split(",").map(value => value.trim()).filter(Boolean);
if (!ideOrigins.includes(origin)) throw new Error(`wrangler.preview.jsonc IDE_ORIGINS does not include ${origin}, so previews would refuse its frames`);
// Any name with the preview shape reaches the preview Worker; this one is never a real workspace's.
export const previewHost = `${"a".repeat(52)}-5173-pv.${previewWorker.vars.PREVIEW_DOMAIN}`;
const waitMs = 120_000;
const fetchTimeoutMs = 15_000;

/** Retries `check` until it returns nothing, or throws with its last complaint after two minutes. */
async function settle(what: string, check: () => Promise<string | undefined>): Promise<void> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    let problem: string | undefined;
    try { problem = await check(); }
    catch (error) { problem = String(error); }
    if (problem === undefined) return;
    if (Date.now() > deadline) throw new Error(`${what}: ${problem} after 2 minutes`);
    await Bun.sleep(2000);
  }
}

function siteFiles(): string[] {
  const hashedEntries = Array.from(new Bun.Glob("{,__bunwasm/,playground/,playground/__bunwasm/}entry-*").scanSync(dist)).toSorted();
  const chunkFiles = Array.from(new Bun.Glob("{,__bunwasm/,playground/,playground/__bunwasm/}chunks/*.js").scanSync(dist)).toSorted();
  return [
    "index.html", "main.js", "worker.js", "sw.js",
    "playground/index.html", "playground/main.js", "playground/sw.js",
    "deployment.json", "engine-builds.json", "playground/engine-builds.json",
  ].concat(hashedEntries, chunkFiles, templates.map(template => template.file), projectTemplates.map(template => `playground/${template.file}`));
}

async function siteFile(file: string): Promise<void> {
  const want = await Bun.file(join(dist, file)).text();
  await settle(file, async () => {
    // A redirect is a failure: the gate must prove this origin itself serves the build.
    const response = await fetch(`${origin}/${file.replace(/index\.html$/, "")}`, { redirect: "manual", signal: AbortSignal.timeout(fetchTimeoutMs) });
    const got = response.ok ? await response.text() : "";
    return got === want ? undefined : `still stale (HTTP ${response.status})`;
  });
}

/** Waits until the site origin serves this build's files at their plain URLs. */
export async function waitForSite(): Promise<number> {
  const files = siteFiles();
  // Bounded batches finish quickly without flooding the edge.
  const concurrency = 12;
  for (let index = 0; index < files.length; index += concurrency) {
    await Promise.all(files.slice(index, index + concurrency).map(siteFile));
  }
  return files.length;
}

/** The requests a browser makes of a preview host before its service worker runs. */
const previewRequests: { name: string; path: string; headers: Record<string, string> }[] = [
  { name: "service worker", path: SW_PATH, headers: { "sec-fetch-dest": "serviceworker", "sec-fetch-mode": "same-origin" } },
  { name: "relay", path: RELAY_PATH, headers: { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" } },
  { name: "framed bootstrap", path: "/", headers: { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" } },
  { name: "top-level refusal", path: "/", headers: { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" } },
];

const comparedHeaders = ["cache-control", "content-type", "content-security-policy", "cross-origin-embedder-policy", "cross-origin-resource-policy", "service-worker-allowed"];

async function describe(response: Response): Promise<string> {
  const headers = comparedHeaders.map(name => `${name}: ${response.headers.get(name) ?? ""}`);
  return JSON.stringify({ status: response.status, headers, body: await response.text() });
}

/**
 * Waits until a preview host answers each request exactly as the preview Worker built here would,
 * for the configured IDE origins: the service worker, the relay, the framed bootstrap and the top-level refusal.
 */
export async function waitForPreviewHost(): Promise<void> {
  const config = { domain: previewWorker.vars.PREVIEW_DOMAIN, ideOrigins, asset: (name: PreviewOriginAsset) => Bun.file(join(previewDist, name)).text() };
  for (const request of previewRequests) {
    const url = `https://${previewHost}${request.path}`;
    const expected = await handlePreviewOriginRequest(new Request(url, { headers: request.headers }), config);
    if (!expected) throw new Error(`${previewHost} does not have the preview host shape`);
    const want = await describe(expected);
    await settle(`${previewHost} ${request.name}`, async () => {
      const got = await describe(await fetch(url, { headers: request.headers, redirect: "manual", signal: AbortSignal.timeout(fetchTimeoutMs) }));
      return got === want ? undefined : `serves ${got.slice(0, 200)}, not this build's answer`;
    });
  }
}
