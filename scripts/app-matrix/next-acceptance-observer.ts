import { readFileSync } from "node:fs";
import { join } from "node:path";

const fixture = join(import.meta.dir, "fixtures/browser-error-phase-observer");

function fixtureFile(name: string): string {
  return readFileSync(join(fixture, name), "utf8");
}

export function applyBrowserErrorPhaseObserver(files: Record<string, string>): void {
  files["instrumentation.ts"] = fixtureFile("instrumentation.ts");
  files["server-observer-call.ts"] = fixtureFile("server-observer-call.ts");
  files["server-observer-state.ts"] = fixtureFile("server-observer-state.ts");
  files["server-observer-runtime.ts"] = fixtureFile("server-observer-runtime.ts");
  files["next.config.mjs"] = `${files["next.config.mjs"]}
config.webpack = webpackConfig => { const externals = webpackConfig.externals; webpackConfig.externals = Array.isArray(externals) ? externals.concat("node:http") : externals ? [externals, "node:http"] : ["node:http"]; return webpackConfig; };`;
  const route = files["app/api/context/route.ts"];
  if (!route) throw new Error("Missing context route for Browser error-phase observer");
  const withObserverImport = `import { observerSnapshot } from "../../../server-observer-state";\n${route}`;
  files["app/api/context/route.ts"] = withObserverImport
    .replace(
      "return Response.json(await context(new URL(request.url).searchParams.has(\"fail\")));",
      "return Response.json({ ...await context(new URL(request.url).searchParams.has(\"fail\")), observer: observerSnapshot() });",
    )
    .replace(
      "return Response.json({ ...await context(true), body }, { status: 201 });",
      "return Response.json({ ...await context(true), body, observer: observerSnapshot() }, { status: 201 });",
    );
}
