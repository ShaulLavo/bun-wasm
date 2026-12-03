import { spawn, type ChildProcess } from "node:child_process";

/**
 * Spawns `bun <args>` in `cwd` with stderr inherited, adds it to `children`
 * before it can produce output, and resolves with the first match of `ready`
 * against all stdout so far, so a match may span chunks. Rejects if the child
 * exits first, after its stdout closes so the message carries everything it
 * wrote ("exit" can fire before stdout drains). Also rejects if it cannot
 * start, in which case it is unregistered because there is no process to stop.
 * The caller owns stopping every registered child.
 */
export function startBunChild(children: ChildProcess[], cwd: string, args: readonly string[], ready: RegExp, env: Record<string, string> = {}): Promise<RegExpExecArray> {
  const child = spawn("bun", args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  return new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (bytes) => {
      out += bytes;
      const match = ready.exec(out);
      if (match) resolve(match);
    });
    child.once("error", (error) => {
      if (child.pid === undefined) children.splice(children.indexOf(child), 1);
      reject(error);
    });
    child.on("close", (code) => reject(new Error(`bun ${args.join(" ")} exited ${code}: ${out}`)));
  });
}
