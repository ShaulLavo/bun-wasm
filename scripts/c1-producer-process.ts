import { spawn, type StdioOptions } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

function absentProcess(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ESRCH");
}
function runningGroupMember(pid: string, group: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return Number(fields[2]) === group && fields[0] !== "Z" && fields[0] !== "X";
  } catch (error) {
    if (!absentProcess(error)) throw error;
    return false;
  }
}
function groupRunning(group: number): boolean {
  return readdirSync("/proc").some(pid => /^\d+$/.test(pid) && runningGroupMember(pid, group));
}
function signalGroup(group: number | undefined, signal: NodeJS.Signals): void {
  if (group === undefined) return;
  try { process.kill(-group, signal); }
  catch (error) { if (!absentProcess(error)) throw error; }
}

/** Own the entire Linux process group until no recipe can use its inputs. */
export async function inputCommand(command: string, args: readonly string[], options: {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal: AbortSignal;
  readonly terminationGraceMs?: number;
  /** Open file descriptor for combined stdout and stderr, like a controller recipe log. */
  readonly output?: number;
}): Promise<void> {
  options.signal.throwIfAborted();
  const stdio: StdioOptions = options.output === undefined ? "inherit" : ["ignore", options.output, options.output];
  const child = spawn(command, args.slice(), { cwd: options.cwd, env: options.env, stdio, detached: true });
  let escalation: ReturnType<typeof setTimeout> | undefined;
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    signalGroup(child.pid, "SIGTERM");
    escalation = setTimeout(() => signalGroup(child.pid, "SIGKILL"), options.terminationGraceMs ?? 30000);
  };
  options.signal.addEventListener("abort", stop, { once: true });
  if (options.signal.aborted) stop();
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => code === 0 ? resolve() : reject(new Error(`${command} exited ${code}, signal ${signal}`)));
    });
    options.signal.throwIfAborted();
  } finally {
    options.signal.removeEventListener("abort", stop);
    if (child.pid !== undefined && groupRunning(child.pid)) stop();
    while (child.pid !== undefined && groupRunning(child.pid)) await delay(20);
    if (escalation) clearTimeout(escalation);
  }
}
