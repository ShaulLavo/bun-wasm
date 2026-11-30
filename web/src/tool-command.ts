// Mirrors crates/bunwasm-cli/src/tool_args.rs: whether `bun <args>` runs in bun-tools.wasm.

const toolWords = new Set(["lint", "fmt", "check"]);
const pmWords = new Set([
  "install", "i", "ci", "add", "a", "remove", "rm", "r", "uninstall",
  "update", "up", "pm", "list", "whoami", "why", "outdated",
  "link", "unlink", "patch", "patch-commit", "dedupe", "prune",
]);
/** Bun's long flags whose value is the next argument (upstream `AUTO_PARAMS`). */
const longWithValue = new Set(["--breakpoint-resolve", "--conditions", "--console-depth", "--cpu-prof-dir", "--cpu-prof-interval",
  "--cpu-prof-name", "--cron-period", "--cron-title", "--define", "--disable-warning", "--dns-result-order", "--drop", "--elide-lines",
  "--env-file", "--extension-order", "--feature", "--fetch-preconnect", "--filter", "--heap-prof-dir", "--heap-prof-interval",
  "--heap-prof-name", "--import", "--install", "--jsx-factory", "--jsx-fragment", "--jsx-import-source", "--jsx-runtime", "--loader",
  "--main-fields", "--max-http-header-size", "--origin", "--port", "--preload", "--redirect-warnings", "--require", "--shell",
  "--stack-trace-limit", "--title", "--trace-event-categories", "--trace-event-file-pattern", "--tsconfig-override",
  "--unhandled-rejections", "--user-agent", "--watch-kill-signal"]);
const shortWithValue = "deFlpru";
const shortWithoutValue = "bhv";

/** Non-Bun executables (`node`, `sh`, `bash`, `env`, `bunx`) have no Bun tool/PM subcommands. */
function isNonBunExecutable(executable: string): boolean {
  const name = (executable.split("/").pop() ?? executable).replace(/\.wasm$/, "");
  return name === "node" || name === "nodejs" || name === "sh" || name === "bash" || name === "env" || name === "bunx";
}

/** The letter of a chain of Bun's short flags that takes a value, and whether the value is the next argument. */
function shortValue(flag: string): { letter: string; next: boolean } | undefined {
  if (!flag.startsWith("-") || flag.startsWith("--") || flag.length < 2) return undefined;
  for (let at = 1; at < flag.length; at++) {
    const letter = flag[at]!;
    if (shortWithValue.includes(letter)) return { letter, next: at + 1 === flag.length };
    if (!shortWithoutValue.includes(letter)) return undefined;
  }
  return undefined;
}

function longFlagName(flag: string): string {
  const match = /[= \t\n\f\r]/.exec(flag);
  return match ? flag.slice(0, match.index) : flag;
}

function evaluates(flag: string): boolean {
  const name = longFlagName(flag);
  const letter = shortValue(flag)?.letter;
  return name === "--eval" || name === "--print" || letter === "e" || letter === "p";
}

const nonScriptBuiltins = new Set([
  "init", "build", "bun", "discord", "upgrade", "completions", "getcompletes",
  "link", "unlink", "x", "repl", "i", "install", "ci", "c", "create", "test",
  "pm", "add", "a", "update", "up", "patch", "patch-commit", "r", "remove",
  "rm", "uninstall", "help", "exec", "outdated", "publish", "audit", "info",
  "dedupe", "prune", "list", "whoami",
]);
const workspaceRunFlags = new Set(["--workspaces", "--parallel", "--sequential"]);
const scriptOnlyBeforeToolFlags = new Set(["--workspaces", "--parallel", "--sequential", "--if-present"]);

function workspaceRunFlagTakesNext(flag: string): boolean | undefined {
  if (workspaceRunFlags.has(flag)) return false;
  if (longFlagName(flag) === "--filter") return flag === "--filter";
  const short = shortValue(flag);
  return short?.letter === "F" ? short.next : undefined;
}

function firstRawNonFlag(args: readonly string[]): string | undefined {
  for (const arg of args) {
    if (arg === "--") return undefined;
    if (!arg.startsWith("-") || arg.startsWith("-e")) return arg;
  }
  return undefined;
}

function isWorkspaceRunCommand(args: readonly string[], executable: string): boolean {
  if (isNonBunExecutable(executable)) return false;
  const first = firstRawNonFlag(args);
  if (first !== undefined && nonScriptBuiltins.has(first)) return false;
  let seenFlag = false;
  let sawRun = false;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!;
    if (arg === "--" || arg === "-") break;
    if (["-h", "--help", "-v", "--version", "--revision", "--hot", "--watch"].includes(arg) || evaluates(arg)) {
      return false;
    }
    const wsTakesNext = workspaceRunFlagTakesNext(arg);
    if (wsTakesNext !== undefined) {
      seenFlag = true;
      if (wsTakesNext) at++;
      continue;
    }
    if (arg === "--cwd" || longWithValue.has(arg) || shortValue(arg)?.next) { at++; continue; }
    if (arg.startsWith("-")) continue;
    if (arg === "run" && !sawRun) { sawRun = true; continue; }
    break;
  }
  return seenFlag;
}

function matchesSubcommand(
  args: readonly string[],
  executable: string,
  words: ReadonlySet<string>,
  allowShortPBeforeCheck: boolean,
  allowAfterDoubleDash: boolean,
): boolean {
  if (isNonBunExecutable(executable)) return false;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!;
    if (words.has(arg)) return true;
    // What follows `--` is a tool subcommand for tools, or always a file for PM routing.
    if (arg === "--") return allowAfterDoubleDash && words.has(args[at + 1] ?? "");
    if (!allowAfterDoubleDash && (arg === "--hot" || arg === "--watch")) return false;
    // Workspace/multi-script flags run project scripts, never standalone tools.
    if (allowShortPBeforeCheck && (scriptOnlyBeforeToolFlags.has(arg) || workspaceRunFlagTakesNext(arg) !== undefined)) {
      return false;
    }
    // `bun -` runs standard input: `bun - check` passes it `check`.
    if (arg === "-") return false;
    // `bun -ptsconfig.json check`: before `check`, `-p` is its `--project`, as upstream.
    if (allowShortPBeforeCheck && args[at + 1] === "check" && shortValue(arg)?.letter === "p") continue;
    if (arg === "--cwd") { at++; continue; }
    if (["-v", "--version", "--revision"].includes(arg) || evaluates(arg)) return false;
    if (longWithValue.has(arg) || shortValue(arg)?.next) { at++; continue; }
    if (!arg.startsWith("-")) return false;
  }
  return false;
}

function isAsciiWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\f" || ch === "\r";
}

function optionArgument(env: string, start: number): [string, number] {
  let j = start;
  while (j < env.length && !isAsciiWhitespace(env[j]!) && env[j] !== "=") j++;
  const endOfFlag = j;
  const foundEquals = j < env.length && env[j] === "=";
  if (foundEquals) j++;
  while (!foundEquals && j < env.length && isAsciiWhitespace(env[j]!)) j++;
  if (j < env.length && (env[j] === "'" || env[j] === '"')) {
    const quote = env[j]!;
    j++;
    while (j < env.length && env[j] !== quote) j++;
    j = Math.min(j + 1, env.length);
  } else if (foundEquals) {
    while (j < env.length && !isAsciiWhitespace(env[j]!)) j++;
  } else {
    j = endOfFlag;
  }
  return [env.slice(start, j), j];
}

function plainArgument(env: string, start: number): [string, number] {
  let out = "";
  let quote: string | undefined;
  let escape = false;
  let i = start;
  while (i < env.length) {
    const ch = env[i]!;
    if (!escape && quote === undefined && isAsciiWhitespace(ch)) break;
    i++;
    if (escape) { out += ch; escape = false; }
    else if (ch === "\\") { escape = true; }
    else if (quote === ch) { quote = undefined; }
    else if (quote === undefined && (ch === "'" || ch === '"')) { quote = ch; }
    else { out += ch; }
  }
  return [out, i];
}

/** Splits `BUN_OPTIONS` into arguments matching `crates/bunwasm-cli/src/tool_args.rs::bun_options`. */
export function splitBunOptions(env: string | undefined): string[] {
  if (!env) return [];
  const args: string[] = [];
  let i = 0;
  while (i < env.length) {
    if (isAsciiWhitespace(env[i]!)) { i++; continue; }
    const [arg, end] = env.startsWith("--", i) ? optionArgument(env, i) : plainArgument(env, i);
    args.push(arg);
    i = end;
  }
  return args;
}

function effectiveArgs(args: readonly string[], bunOptions?: string): readonly string[] {
  if (!bunOptions) return args;
  const extra = splitBunOptions(bunOptions);
  return extra.length ? extra.concat(args) : args;
}

/** `args` follows the executable; `executable` is argv[0]. */
export function isToolCommand(args: readonly string[], executable = "bun", bunOptions?: string): boolean {
  return matchesSubcommand(effectiveArgs(args, bunOptions), executable, toolWords, true, true);
}

/** Whether `bun <args>` runs in `bun-pm.wasm` (package manager or workspace/multi-script runner). */
export function isPmCommand(args: readonly string[], executable = "bun", bunOptions?: string): boolean {
  const effective = effectiveArgs(args, bunOptions);
  return matchesSubcommand(effective, executable, pmWords, false, false)
    || isWorkspaceRunCommand(effective, executable);
}
