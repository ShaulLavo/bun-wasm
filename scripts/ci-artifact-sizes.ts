export {};

type Bytes = { readonly minified: number; readonly gzip: number };

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected a bundle size record");
  }
  return Object.fromEntries(Object.entries(value));
}

function elements(value: unknown): readonly unknown[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error("Expected bundle size rows");
  return value;
}

function label(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("Missing bundle size label");
  return value;
}

function bytes(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error("Missing bundle size in bytes");
  }
  return value;
}

function sizes(value: unknown): Bytes {
  const row = record(value);
  return { minified: bytes(row.minified), gzip: bytes(row.gzip) };
}

async function readSizes(path: string): Promise<Map<string, Bytes>> {
  const report = record(await Bun.file(path).json());
  const rows = new Map<string, Bytes>();
  for (const layer of elements(report.layers)) {
    const row = record(layer);
    rows.set(label(row.name), sizes(row));
  }
  const apps = record(report.applications);
  for (const name of ["web", "sandbox"]) {
    const scenarios = record(apps[name]);
    addScenario(rows, name + " unsplit", record(scenarios.beforeUnsplit));
    addScenario(rows, name + " split", record(scenarios.afterSplit));
  }
  return rows;
}

function addScenario(rows: Map<string, Bytes>, name: string, scenario: Record<string, unknown>) {
  rows.set(name + " initial JS", sizes(scenario.logicalJavaScript));
  rows.set(name + " initial downloads", sizes(scenario.bunLightInitialJavaScript));
  rows.set(name + " both SW registrations", sizes(scenario.coldJavaScriptWithBothRegistrations));
  for (const entry of elements(scenario.logicalEntries)) {
    const row = record(entry);
    rows.set(name + " " + label(row.entry), sizes(row));
  }
}

const pair = (size: Bytes) => `${size.minified} / ${size.gzip}`;
const signed = (value: number) => value > 0 ? `+${value}` : String(value);

async function print(headPath: string, basePath?: string): Promise<void> {
  const head = await readSizes(headPath);
  console.log("### Browser bundle sizes\n\nMinified / gzip-9 bytes. Bundles omit source maps and normalize generated chunk hashes for compression.\n");
  if (!basePath) {
    console.log("| Bundle | Size (B) |\n| --- | ---: |");
    for (const [name, after] of head) console.log(`| ${name} | ${pair(after)} |`);
    return;
  }
  const base = await readSizes(basePath);
  console.log("| Bundle | Merge base (B) | PR head (B) | Delta (B) |\n| --- | ---: | ---: | ---: |");
  const empty = { minified: 0, gzip: 0 };
  for (const name of new Set(Array.from(base.keys()).concat(Array.from(head.keys())))) {
    const before = base.get(name);
    const after = head.get(name);
    const beforeLabel = before ? pair(before) : "—";
    const afterLabel = after ? pair(after) : "—";
    const minified = (after ?? empty).minified - (before ?? empty).minified;
    const gzip = (after ?? empty).gzip - (before ?? empty).gzip;
    console.log(`| ${name} | ${beforeLabel} | ${afterLabel} | ${signed(minified)} / ${signed(gzip)} |`);
  }
}

const [headPath, basePath] = process.argv.slice(2);
if (!headPath) throw new Error("Use ci-artifact-sizes.ts HEAD_JSON [BASE_JSON]");
await print(headPath, basePath);
