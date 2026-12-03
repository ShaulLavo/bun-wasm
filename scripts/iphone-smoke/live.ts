import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { object } from "../goals-matrix/evidence";
import { StepFailure } from "./model";

/** The deployed playground, relative to the site root. */
const livePlaygroundPath = "playground/";

export function liveSiteURL(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(`--base-url is not a URL: ${value}`); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error("--base-url must be an https site root such as https://bun.shaulavo.dev/, without path, query or credentials");
  return url.href;
}

/** A generous hang cap for one download from the deployed site, not a speed limit. */
const liveFetchTimeoutMs = 120_000;
/** Bun's fetch options; `decompress: false` keeps the origin's encoded bytes. */
export type LiveFetch = (url: string, init?: RequestInit & { decompress?: boolean }) => Promise<Response>;
export const liveFetch: LiveFetch = (url, init = {}) => fetch(url, { redirect: "follow", ...init, signal: AbortSignal.timeout(liveFetchTimeoutMs) });
export type LiveSource = { commit: string; dirty: null; assets: { source: string; deployment: Record<string, unknown> } };

/** The deployed site's own record of what it serves. */
export async function liveSource(site: string, get: LiveFetch): Promise<LiveSource> {
  const response = await get(new URL("deployment.json", site).href);
  if (!response.ok) throw new Error(`Live site deployment.json answered ${response.status}`);
  const deployment = object(await response.json());
  const { sourceCommit, waffleVersion } = deployment;
  if (typeof sourceCommit !== "string" || !/^[a-f0-9]{40}$/.test(sourceCommit)) throw new Error("Live site deployment.json has no 40-character sourceCommit");
  const recorded: Record<string, unknown> = { sourceCommit };
  if (typeof waffleVersion === "string") recorded.waffleVersion = waffleVersion;
  return { commit: sourceCommit, dirty: null, assets: { source: site, deployment: recorded } };
}

/** The deployed playground must be cross-origin isolated by its own headers; the observer never adds them in live mode. */
function requireIsolation(headers: Headers): void {
  const opener = headers.get("cross-origin-opener-policy"), embedder = headers.get("cross-origin-embedder-policy");
  if (opener !== "same-origin" || (embedder !== "require-corp" && embedder !== "credentialless")) throw new StepFailure("isolation",`Live isolation check: the deployed playground is not cross-origin isolated (COOP ${String(opener)}, COEP ${String(embedder)})`);
}

async function download(get: LiveFetch, url: string, path: string, required: boolean): Promise<Response | undefined> {
  const response = await get(url);
  if (response.status === 404 && !required) { await response.body?.cancel(); return; }
  if (!response.ok) throw new Error(`Live site ${url} answered ${response.status}`);
  await Bun.write(path, new Uint8Array(await response.arrayBuffer()));
  return response;
}

/**
 * Copies the deployed playground's host page, manifest and the named engine files into a scratch
 * root shaped like a local build, runs `check` on it, then removes it. A deployed `.gz` copy
 * stands in for its plain file, as in a local build. The host page must carry isolation headers.
 */
export async function withLiveRoot<T>(site: string, names: readonly string[], get: LiveFetch, check: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "bun-wasm-iphone-smoke-live-"));
  try {
    const playground = new URL(livePlaygroundPath, site);
    const page = await download(get, playground.href, join(root, "index.html"), true);
    requireIsolation(page!.headers);
    await download(get, new URL("engine-builds.json", playground).href, join(root, "engine-builds.json"), true);
    for (const name of names) await downloadEngine(get, playground, root, name);
    return await check(root);
  } finally { await rm(root, { recursive: true, force: true }); }
}
async function downloadEngine(get: LiveFetch, playground: URL, root: string, name: string): Promise<void> {
  const path = join(root, name);
  if (await download(get, new URL(name + ".gz", playground).href, path + ".gz", false)) return;
  if (!await download(get, new URL(name, playground).href, path, false)) throw new Error(`Live site is missing ${name}`);
}
