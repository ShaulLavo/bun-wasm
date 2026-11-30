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
const shortWithoutValue = "bhiv";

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

function asksToolCommand(command: string, arg: string): boolean {
  const name = longFlagName(arg);
  if (name === "--help" || name === "-h" || name === "--no-script") return true;
  if (name === "--help-all" || name === "--doctor") return command !== "check";
  return name === "--explain" && command === "lint";
}

function toolOverrideApplies(command: string, before: readonly string[], after: readonly string[]): boolean {
  if (before.includes("--no-script")) return true;
  for (const arg of after) {
    if (arg === "--") break;
    if (asksToolCommand(command, arg)) return true;
  }
  return false;
}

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

const fmtShortFlags = new Set(["c", "l", "u", "w", "v", "h"]);
const fmtValueShortFlags = new Set(["f"]);
const lintBoolShortFlags = new Set(["v", "h"]);
const lintValueShortFlags = new Set(["p", "c", "f", "o"]);

function isAsciiAlpha(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z");
}

function isOptionatorNameChar(ch: string): boolean {
  return isAsciiAlpha(ch) || (ch >= "0" && ch <= "9") || ch === "-";
}

function isOptionatorShortFlag(
  flag: string,
  bools: ReadonlySet<string>,
  values: ReadonlySet<string>,
  allowCEq: boolean,
): boolean {
  const rest = flag.slice(1);
  if (rest.length === 0 || !isAsciiAlpha(rest[0]!)) return false;
  if (allowCEq && rest.startsWith("c=")) return true;
  let nameLen = 0;
  while (nameLen < rest.length && isOptionatorNameChar(rest[nameLen]!)) nameLen++;
  const name = rest.slice(0, nameLen);
  const tail = rest.slice(nameLen);
  if (tail.length > 0 && !tail.startsWith("=")) return false;
  const value = tail.startsWith("=") ? tail.slice(1) : undefined;
  if (name.length === 0) return false;
  for (let i = 0; i < name.length - 1; i++) {
    if (!bools.has(name[i]!)) return false;
  }
  const last = name[name.length - 1]!;
  if (values.has(last)) return value !== undefined;
  if (bools.has(last)) return value === undefined || value === "true" || value === "false";
  return false;
}

function isChainOfCheck(arg: string): boolean {
  if (arg.length < 2 || arg.startsWith("--") || !arg.startsWith("-")) return false;
  const short = shortValue(arg);
  if (short?.letter === "p") return true;
  if (short?.letter === "e" || short?.next) return false;
  return true;
}

function isFlagOfTool(command: string | undefined, flag: string): boolean {
  if (command === undefined || flag.length < 2 || !flag.startsWith("-") || flag.startsWith("--")) return false;
  if (command === "check") return shortValue(flag)?.letter === "p";
  if (command === "lint") return isOptionatorShortFlag(flag, lintBoolShortFlags, lintValueShortFlags, false);
  if (command === "fmt") return isOptionatorShortFlag(flag, fmtShortFlags, fmtValueShortFlags, true);
  return false;
}

function toolAfterDoubleDash(
  args: readonly string[],
  at: number,
  startsWithFlag: boolean,
  sawRun: boolean,
): { word: string; beforeEnd: number; afterStart: number } | undefined {
  if (!startsWithFlag || sawRun) return undefined;
  const next = args[at + 1];
  if (next === undefined || !toolWords.has(next)) return undefined;
  return { word: next, beforeEnd: at, afterStart: at + 2 };
}

function shortVersionOrHelp(flag: string): string | undefined {
  if (!flag.startsWith("-") || flag.startsWith("--") || flag.length < 2) return undefined;
  let sawVersion = false;
  for (let at = 1; at < flag.length; at++) {
    const ch = flag[at]!;
    if (ch === "h") return "h";
    if (ch === "v") { sawVersion = true; continue; }
    if (ch === "c" || shortWithValue.includes(ch)) return sawVersion ? "v" : undefined;
    if (!shortWithoutValue.includes(ch)) return undefined;
  }
  return sawVersion ? "v" : undefined;
}

function isWorkspaceRunCommand(args: readonly string[], executable: string): boolean {
  if (isNonBunExecutable(executable)) return false;
  const startsWithFlag = args[0]?.startsWith("-") ?? false;
  const isRunCommand = firstRawNonFlag(args) === "run";
  let seenFlag = false;
  let sawRun = false;
  let afterFlagsTool: { word: string; beforeEnd: number; afterStart: number } | undefined;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!;
    const next = args[at + 1];
    if (arg === "--") {
      afterFlagsTool = toolAfterDoubleDash(args, at, startsWithFlag, sawRun);
      break;
    }
    if (arg === "-") break;
    const isOfTool = isFlagOfTool(next, arg);
    if (["-h", "--help", "-v", "--version", "--revision", "--hot", "--watch"].includes(arg) || (!isOfTool && (evaluates(arg) || shortVersionOrHelp(arg) !== undefined))) {
      return false;
    }
    const wsTakesNext = workspaceRunFlagTakesNext(arg);
    if (wsTakesNext !== undefined) {
      seenFlag = true;
      if (wsTakesNext) at++;
      continue;
    }
    if (!isOfTool && (arg === "--cwd" || longWithValue.has(arg) || shortValue(arg)?.next)) { at++; continue; }
    if (arg.startsWith("-")) continue;
    if (arg === "run" && isRunCommand && !sawRun) { sawRun = true; continue; }
    if (startsWithFlag && !sawRun && toolWords.has(arg)) {
      afterFlagsTool = { word: arg, beforeEnd: at, afterStart: at + 1 };
    }
    break;
  }
  if (!seenFlag) return false;
  if (afterFlagsTool !== undefined) {
    return !toolOverrideApplies(
      afterFlagsTool.word,
      args.slice(0, afterFlagsTool.beforeEnd),
      args.slice(afterFlagsTool.afterStart),
    );
  }
  const first = firstRawNonFlag(args);
  return first === undefined || !nonScriptBuiltins.has(first);
}

function matchesSubcommand(
  args: readonly string[],
  executable: string,
  words: ReadonlySet<string>,
  allowShortPBeforeCheck: boolean,
  allowAfterDoubleDash: boolean,
): boolean {
  if (isNonBunExecutable(executable)) return false;
  let sawScriptOnlyFlag = false;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!;
    if (words.has(arg)) {
      return !sawScriptOnlyFlag || toolOverrideApplies(arg, args.slice(0, at), args.slice(at + 1));
    }
    // What follows `--` is a tool subcommand for tools, or always a file for PM routing.
    if (arg === "--") {
      const next = args[at + 1];
      if (!allowAfterDoubleDash || next === undefined || !words.has(next)) return false;
      return !sawScriptOnlyFlag || toolOverrideApplies(next, args.slice(0, at), args.slice(at + 2));
    }
    if (!allowAfterDoubleDash && (arg === "--hot" || arg === "--watch")) return false;
    // Workspace/multi-script flags run project scripts unless a tool-specific override applies.
    const wsTakesNext = workspaceRunFlagTakesNext(arg);
    if (allowShortPBeforeCheck && (scriptOnlyBeforeToolFlags.has(arg) || wsTakesNext !== undefined)) {
      sawScriptOnlyFlag = true;
      if (wsTakesNext) at++;
      continue;
    }
    // `bun -` runs standard input: `bun - check` passes it `check`.
    if (arg === "-") return false;
    // `bun -ptsconfig.json check`, `bun -v check`, `bun -l fmt`: tool flags count before the tool.
    if (allowShortPBeforeCheck && ((args[at + 1] === "check" && isChainOfCheck(arg)) || isFlagOfTool(args[at + 1], arg))) continue;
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
