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

function evaluates(flag: string): boolean {
  const name = flag.split("=", 1)[0];
  const letter = shortValue(flag)?.letter;
  return name === "--eval" || name === "--print" || letter === "e" || letter === "p";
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

/** `args` follows the executable; `executable` is argv[0]. */
export function isToolCommand(args: readonly string[], executable = "bun"): boolean {
  return matchesSubcommand(args, executable, toolWords, true, true);
}

/** Whether `bun <args>` runs in `bun-pm.wasm`. */
export function isPmCommand(args: readonly string[], executable = "bun"): boolean {
  return matchesSubcommand(args, executable, pmWords, false, false);
}
