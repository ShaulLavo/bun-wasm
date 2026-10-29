import { appendFileSync, cpSync, rmSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? "/work/worktrees/bun-wasm/wave1029-public-bash-deploy";
const stage = process.argv[3] ?? "/work/tmp/bun-wasm-wave1029-public-bash-deploy";
const out = join(stage, "site-dist");
rmSync(out, { recursive: true, force: true });
cpSync(join(root, "sandbox/dist"), out, { recursive: true });
cpSync(join(root, "web/dist"), join(out, "playground"), { recursive: true });
rmSync(join(out, "playground/_headers"));
const immutable = "  Cache-Control: public, max-age=31536000, immutable\n";
appendFileSync(join(out, "_headers"), "\n/playground/\n  Cache-Control: no-store\n/playground/index.html\n  Cache-Control: no-store\n"
  + `/playground/chunks/*.js\n${immutable}/playground/__bunwasm/chunks/*.js\n${immutable}`);
for (const map of new Bun.Glob("**/*.map").scanSync(out)) rmSync(join(out, map));
console.log(`site: ${out}`);
