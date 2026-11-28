import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

const dir = import.meta.dir;
const marker = join(dir, "marker.txt");
rmSync(marker, { force: true });

try {
  for (const args of [
    ["--parallel", "run", "first", "second"],
    ["--parallel", "first", "second"],
    ["--parallel", "-e", "1"],
    ["run", "--parallel", "first", "second"],
    ["run", "--filter", "app", "first"],
    ["run", "-F", "app", "first"],
    ["run", "-iFapp", "first"],
    ["run", "--workspaces", "first"],
    ["run", "--sequential", "first", "second"],
  ]) {
    const result = Bun.spawnSync([process.execPath].concat(args), {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const stderr = result.stderr.toString().trim();
    if (result.exitCode !== 1 || !stderr.includes("not supported in bun-wasm yet")) {
      throw new Error(`unexpected result for ${args.join(" ")}: exit=${result.exitCode} stderr=${stderr}`);
    }
    if (existsSync(marker)) {
      throw new Error(`script ran unexpectedly for ${args.join(" ")}`);
    }
  }
} finally {
  rmSync(marker, { force: true });
}

console.log("all scope flags rejected without running scripts");
