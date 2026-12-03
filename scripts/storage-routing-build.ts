import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { instrumentConsumerPreview, instrumentHelper, instrumentProjection, instrumentRoutedWorker, instrumentRouter, instrumentSandbox, instrumentWorker, verifySource } from "./storage-routing-build-source";
import release from "./waffle-release-inputs.json";

const transforms = {
  "browser/service-worker.ts": instrumentWorker,
  "browser/preview.ts": instrumentRouter,
  "browser/net/helper.ts": instrumentHelper,
  "browser/net/runtime.ts": instrumentProjection,
};
export function waffleRelativePath(path: string, runtimeRoots?: readonly string[]): string | undefined {
  const normalized = path.replaceAll("\\", "/");
  if (runtimeRoots) {
    for (const root of runtimeRoots) {
      const prefix = root.replaceAll("\\", "/").replace(/\/+$/, "") + "/";
      if (normalized.startsWith(prefix)) return normalized.slice(prefix.length);
    }
  }
  return /(?:^|\/)(?:waffle|@waffle-os\/runtime)\/(.+)$/.exec(normalized)?.[1];
}
export function routingObservationSource(path: string, source: string, runtimeRoots?: readonly string[]): string | undefined {
  const collector = `import ${JSON.stringify(resolve(import.meta.dir, "storage-routing-collector.ts"))};\n`;
  if (/\/(?:sandbox|web)\/src\/main\.ts$/.test(path) || path.endsWith("/web/src/sw.ts")) return collector + source;
  if (path.endsWith("/sandbox/src/sandbox.ts")) return instrumentSandbox(source);
  if (path.endsWith("/web/src/preview.ts")) return instrumentConsumerPreview(source);
  if (path.endsWith("/web/src/sw-routing.ts")) return instrumentRoutedWorker(source);
  const relative = waffleRelativePath(path, runtimeRoots);
  if (!relative) return;
  for (const [name, transform] of Object.entries(transforms)) {
    if (relative === name) return transform(source);
  }
}
export function verifyRoutingInstallation(runtime: string): void {
  const metadata: unknown = JSON.parse(readFileSync(join(runtime, "package.json"), "utf8"));
  if (!metadata || typeof metadata !== "object" || !("version" in metadata) || metadata.version !== release.version) throw Error(`Storage routing requires the complete installed Waffle ${release.version}`);
  for (const name of Object.keys(transforms)) verifySource(name, readFileSync(join(runtime, name), "utf8"));
}
export function storageRoutingPlugin(runtimePath: () => string): Bun.BunPlugin {
  return { name: "storage-routing", setup(build) {
    const installed = resolve(runtimePath());
    const runtimeRoots = Array.from(new Set([installed, realpathSync(installed)]));
    verifyRoutingInstallation(installed);
    build.onLoad({ filter: /(?:\/(?:web|sandbox)\/src\/(?:main|sandbox|sw|sw-routing|preview)|\/(?:waffle|@waffle-os\/runtime)\/browser\/(?:preview|service-worker|net\/(?:helper|runtime)))\.ts$/ }, ({ path }) => {
      const contents = routingObservationSource(path, readFileSync(path, "utf8"), runtimeRoots);
      return contents === undefined ? undefined : { contents, loader: "ts" };
    });
  } };
}
