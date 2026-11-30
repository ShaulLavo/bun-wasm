//! Whether `bun <args>` is `bun lint`, `bun fmt` or `bun check`, which run in `bun-tools.wasm`.
//! `web/src/tool-command.ts` mirrors this for the browser and Node hosts.

#[derive(Default)]
pub struct ToolGlobals {
    pub cwd_before: Option<String>,
    pub bunfig: Option<String>,
    /// For `bun check`: where among the forwarded arguments the short-flag chain from directly
    /// before `check` is. Its `b` letters are Bun's `--bun`, and it is a chain even when what
    /// remains reads like a compiler option: `bun -bt check` rejects `-t`.
    pub check_chain: Option<usize>,
}

/// Bun's long flags whose value is the next argument (`AUTO_PARAMS` in upstream
/// `src/runtime/cli/Arguments.rs`, the `<VALUE>` ones without `?`). A tool word there is a value:
/// `bun --conditions check run x.ts` runs `x.ts`.
const LONG_WITH_VALUE: &[&str] = &[
    "--breakpoint-resolve",
    "--conditions",
    "--console-depth",
    "--cpu-prof-dir",
    "--cpu-prof-interval",
    "--cpu-prof-name",
    "--cron-period",
    "--cron-title",
    "--define",
    "--disable-warning",
    "--dns-result-order",
    "--drop",
    "--elide-lines",
    "--env-file",
    "--extension-order",
    "--feature",
    "--fetch-preconnect",
    "--filter",
    "--heap-prof-dir",
    "--heap-prof-interval",
    "--heap-prof-name",
    "--import",
    "--install",
    "--jsx-factory",
    "--jsx-fragment",
    "--jsx-import-source",
    "--jsx-runtime",
    "--loader",
    "--main-fields",
    "--max-http-header-size",
    "--origin",
    "--port",
    "--preload",
    "--redirect-warnings",
    "--require",
    "--shell",
    "--stack-trace-limit",
    "--title",
    "--trace-event-categories",
    "--trace-event-file-pattern",
    "--tsconfig-override",
    "--unhandled-rejections",
    "--user-agent",
    "--watch-kill-signal",
];
/// Bun's short flags with a value: the rest of the chain (`-Fpattern`), or else the next argument.
const SHORT_WITH_VALUE: &[u8] = b"deFlpru";
/// Bun's short flags without one, which a chain like `-be` may continue after.
const SHORT_WITHOUT_VALUE: &[u8] = b"bhiv";

/// Splits `BUN_OPTIONS` into arguments the way Bun's `append_options_env`
/// (src/bun_core/util.rs) does: `--flag=value`, `--flag "quoted"` and `--flag='quoted'`
/// stay one argument with their quotes, and bare words lose quotes and backslashes.
/// docs/bun-patches/bun-options-env.md records the port.
#[allow(dead_code)]
pub fn bun_options(env: &str) -> Vec<String> {
    let env = env.as_bytes();
    let mut args = Vec::new();
    let mut i = 0;
    while i < env.len() {
        if env[i].is_ascii_whitespace() {
            i += 1;
            continue;
        }
        let (arg, end) = if env[i..].starts_with(b"--") {
            option_argument(env, i)
        } else {
            plain_argument(env, i)
        };
        args.push(arg);
        i = end;
    }
    args
}

/// Prepend `BUN_OPTIONS` tokens before CLI arguments, matching Bun's `argv_view_init`.
#[allow(dead_code)]
pub fn with_bun_options(args: &[String], env: Option<&str>) -> Vec<String> {
    let mut combined = env.map(bun_options).unwrap_or_default();
    combined.extend(args.iter().cloned());
    combined
}

fn option_argument(env: &[u8], start: usize) -> (String, usize) {
    let mut j = start;
    while j < env.len() && !env[j].is_ascii_whitespace() && env[j] != b'=' {
        j += 1;
    }
    let end_of_flag = j;
    let found_equals = j < env.len() && env[j] == b'=';
    if found_equals {
        j += 1;
    }
    while !found_equals && j < env.len() && env[j].is_ascii_whitespace() {
        j += 1;
    }
    if j < env.len() && (env[j] == b'\'' || env[j] == b'"') {
        let quote = env[j];
        j += 1;
        while j < env.len() && env[j] != quote {
            j += 1;
        }
        j = (j + 1).min(env.len());
    } else if found_equals {
        while j < env.len() && !env[j].is_ascii_whitespace() {
            j += 1;
        }
    } else {
        // `--flag value`: the value becomes an argument of its own.
        j = end_of_flag;
    }
    (String::from_utf8_lossy(&env[start..j]).into_owned(), j)
}

fn plain_argument(env: &[u8], start: usize) -> (String, usize) {
    let mut buf = Vec::new();
    let mut quote: Option<u8> = None;
    let mut escape = false;
    let mut i = start;
    while let Some(&ch) = env.get(i) {
        if !escape && quote.is_none() && ch.is_ascii_whitespace() {
            break;
        }
        i += 1;
        if escape {
            buf.push(ch);
            escape = false;
        } else if ch == b'\\' {
            escape = true;
        } else if quote == Some(ch) {
            quote = None;
        } else if quote.is_none() && (ch == b'\'' || ch == b'"') {
            quote = Some(ch);
        } else {
            buf.push(ch);
        }
    }
    (String::from_utf8_lossy(&buf).into_owned(), i)
}

/// `node` and `nodejs` run files and have no subcommands.
#[allow(dead_code)]
pub fn is_node(executable: &str) -> bool {
    let name = executable.rsplit('/').next().unwrap_or(executable);
    matches!(name.trim_end_matches(".wasm"), "node" | "nodejs")
}

/// Non-Bun executables registered in the host (`node`, `sh`, `bash`, `env`, `bunx`)
/// must not be rerouted to `bun-tools.wasm` or `bun-pm.wasm`.
#[allow(dead_code)]
pub fn is_non_bun(executable: &str) -> bool {
    let name = executable.rsplit('/').next().unwrap_or(executable);
    matches!(
        name.trim_end_matches(".wasm"),
        "node" | "nodejs" | "sh" | "bash" | "env" | "bunx"
    )
}

/// The letter of a chain of Bun's short flags that takes a value, and whether that value is the
/// next argument. `-c` takes an optional value, which is never the next argument.
fn short_with_value(flag: &str) -> Option<(u8, bool)> {
    let shorts = flag.strip_prefix('-')?.as_bytes();
    if shorts.first().is_none_or(|first| *first == b'-') {
        return None;
    }
    for (at, short) in shorts.iter().enumerate() {
        if SHORT_WITH_VALUE.contains(short) {
            return Some((*short, at + 1 == shorts.len()));
        }
        if !SHORT_WITHOUT_VALUE.contains(short) {
            return None;
        }
    }
    None
}

fn long_flag_name(flag: &str) -> &str {
    flag.split_once(|ch: char| ch == '=' || ch.is_ascii_whitespace())
        .map_or(flag, |(name, _)| name)
}

fn evaluates(flag: &str) -> bool {
    matches!(long_flag_name(flag), "--eval" | "--print")
        || matches!(short_with_value(flag), Some((b'e' | b'p', _)))
}

/// If `flag` is `--eval`/`--print` or a short chain reaching `-e`/`-p` (without an earlier `-v`
/// or `-h` short flag taking precedence), returns `(is_print, inline_value)` where `None` means
/// the code is in the next argument.
#[allow(dead_code)]
pub fn eval_or_print(flag: &str) -> Option<(bool, Option<&str>)> {
    if let Some(rest) = flag.strip_prefix("--eval=") {
        return Some((false, Some(rest)));
    }
    if let Some(rest) = flag.strip_prefix("--print=") {
        return Some((true, Some(rest)));
    }
    if flag == "--eval" {
        return Some((false, None));
    }
    if flag == "--print" {
        return Some((true, None));
    }
    let (letter, next) = short_with_value(flag)?;
    if !matches!(letter, b'e' | b'p') {
        return None;
    }
    let pos = flag[1..].bytes().position(|b| b == letter)?;
    if flag[1..1 + pos].bytes().any(|b| matches!(b, b'v' | b'h')) {
        return None;
    }
    let is_print = letter == b'p';
    if next {
        return Some((is_print, None));
    }
    let tail = &flag[2 + pos..];
    Some((is_print, Some(tail.strip_prefix('=').unwrap_or(tail))))
}

/// If `flag` is a Bun short flag chain containing `-h` or `-v` before any value-taking short,
/// returns `Some(b'h')` (help takes precedence, matching upstream `Arguments.rs`) or `Some(b'v')`.
#[allow(dead_code)]
pub fn short_version_or_help(flag: &str) -> Option<u8> {
    let shorts = flag.strip_prefix('-')?.as_bytes();
    if shorts.first().is_none_or(|first| *first == b'-') {
        return None;
    }
    let mut saw_version = false;
    for short in shorts {
        if *short == b'h' {
            return Some(b'h');
        }
        if *short == b'v' {
            saw_version = true;
            continue;
        }
        if *short == b'c' || SHORT_WITH_VALUE.contains(short) {
            return saw_version.then_some(b'v');
        }
        if !SHORT_WITHOUT_VALUE.contains(short) {
            return None;
        }
    }
    saw_version.then_some(b'v')
}

/// Whether `flag` is a chain of Bun's boolean short flags (`-b`, `-h`, `-i`, `-v`) containing a
/// Bun-only flag (`-b` or `-i`), e.g. `-bvh` or `-bi`. Pure `-h`/`-vh` chains stay forwarded so
/// `bun -h --cwd / fmt a.ts` and `bun -vh --cwd / fmt a.ts` print tool help without rewriting files.
fn is_bun_only_short_flag_chain(flag: &str) -> bool {
    let Some(shorts) = flag.strip_prefix('-').map(str::as_bytes) else {
        return false;
    };
    !shorts.is_empty()
        && shorts.iter().all(|b| SHORT_WITHOUT_VALUE.contains(b))
        && shorts.iter().any(|b| matches!(b, b'b' | b'i'))
}

/// Whether `flag` is one of Bun's whose value is the next argument.
pub fn takes_next_argument(flag: &str) -> bool {
    LONG_WITH_VALUE.contains(&flag) || short_with_value(flag).is_some_and(|(_, next)| next)
}

fn is_tool(word: &str) -> bool {
    matches!(word, "lint" | "fmt" | "check")
}

#[allow(dead_code)]
fn is_pm_word(word: &str) -> bool {
    matches!(
        word,
        "install"
            | "i"
            | "ci"
            | "add"
            | "a"
            | "remove"
            | "rm"
            | "r"
            | "uninstall"
            | "update"
            | "up"
            | "pm"
            | "list"
            | "whoami"
            | "why"
            | "outdated"
            | "link"
            | "unlink"
            | "patch"
            | "patch-commit"
            | "dedupe"
            | "prune"
    )
}

/// Index of the package-manager subcommand in `args`, matching `bunwasm-cli`'s
/// pre-subcommand flag scan and refusing `--` (which runs a file).
#[allow(dead_code)]
pub fn pm_command_index(args: &[String]) -> Option<usize> {
    let mut at = 0;
    while let Some(arg) = args.get(at) {
        match arg.as_str() {
            word if is_pm_word(word) => return Some(at),
            "--" | "-" | "-v" | "--version" | "--revision" | "--hot" | "--watch" => return None,
            "--cwd" => at += 1,
            flag if evaluates(flag) => return None,
            flag if takes_next_argument(flag) => at += 1,
            flag if flag.starts_with('-') => {}
            _ => return None,
        }
        at += 1;
    }
    None
}

/// Built-in non-script commands (`vendor/bun/src/runtime/cli/mod.rs::Tag::which`)
/// that intercept when they are the first non-flag argument without `run`.
#[allow(dead_code)]
const NON_SCRIPT_BUILTINS: &[&str] = &[
    "init",
    "build",
    "bun",
    "discord",
    "upgrade",
    "completions",
    "getcompletes",
    "link",
    "unlink",
    "x",
    "repl",
    "i",
    "install",
    "ci",
    "c",
    "create",
    "test",
    "pm",
    "add",
    "a",
    "update",
    "up",
    "patch",
    "patch-commit",
    "r",
    "remove",
    "rm",
    "uninstall",
    "help",
    "exec",
    "outdated",
    "publish",
    "audit",
    "info",
    "dedupe",
    "prune",
    "list",
    "whoami",
];

/// Mirrors `vendor/bun/src/lint/driver/args.rs` optionator short-flag parsing for a single
/// standalone flag token (`lint` and `fmt` require `=` before an inline value).
#[allow(dead_code)]
fn is_optionator_short_flag(flag: &str, bools: &[u8], values: &[u8], allow_c_eq: bool) -> bool {
    let rest = &flag.as_bytes()[1..];
    if !rest.first().is_some_and(u8::is_ascii_alphabetic) {
        return false;
    }
    if allow_c_eq && rest.starts_with(b"c=") {
        return true;
    }
    let name_len = rest
        .iter()
        .take_while(|b| b.is_ascii_alphanumeric() || **b == b'-')
        .count();
    let (name, tail) = rest.split_at(name_len);
    let value = match tail {
        [] => None,
        [b'=', val @ ..] => Some(val),
        _ => return false,
    };
    let Some((&last, prefix)) = name.split_last() else {
        return false;
    };
    if !prefix.iter().all(|b| bools.contains(b)) {
        return false;
    }
    if values.contains(&last) {
        return value.is_some();
    }
    if bools.contains(&last) {
        return value.is_none_or(|v| v == b"true" || v == b"false");
    }
    false
}

/// Whether `flag`, directly before `command` (`check`, `lint`, `fmt`), is a short flag
/// accepted by that tool rather than a Bun global flag consuming `command` as its value
/// (`vendor/bun/src/runtime/cli/script_or_command.rs::has_flag`).
#[allow(dead_code)]
pub fn is_flag_of_tool(command: &str, flag: &str) -> bool {
    if flag.len() < 2 || flag.starts_with("--") || !flag.starts_with('-') {
        return false;
    }
    match command {
        "check" => matches!(short_with_value(flag), Some((b'p', _))),
        "lint" => is_optionator_short_flag(flag, b"vh", b"pcfo", false),
        "fmt" => is_optionator_short_flag(flag, b"cluwvh", b"f", true),
        _ => false,
    }
}

#[allow(dead_code)]
fn asks_tool_command(command: &str, arg: &str) -> bool {
    let name = long_flag_name(arg);
    match name {
        "--help" | "-h" | "--no-script" => true,
        "--help-all" | "--doctor" => command != "check",
        "--explain" => command == "lint",
        _ => false,
    }
}

#[allow(dead_code)]
fn tool_override_applies(command: &str, before: &[String], after: &[String]) -> bool {
    if before.iter().any(|arg| arg == "--no-script") {
        return true;
    }
    after
        .iter()
        .take_while(|arg| arg.as_str() != "--")
        .any(|arg| asks_tool_command(command, arg))
}

#[allow(dead_code)]
fn is_workspace_run_flag(flag: &str) -> Option<bool> {
    if matches!(flag, "--workspaces" | "--parallel" | "--sequential") {
        return Some(false);
    }
    if long_flag_name(flag) == "--filter" {
        return Some(flag == "--filter");
    }
    match short_with_value(flag) {
        Some((b'F', next)) => Some(next),
        _ => None,
    }
}

#[allow(dead_code)]
pub fn first_raw_non_flag(args: &[String]) -> Option<&str> {
    for arg in args {
        if arg == "--" {
            return None;
        }
        let bytes = arg.as_bytes();
        if bytes.is_empty() || bytes[0] != b'-' || (bytes.len() > 1 && bytes[1] == b'e') {
            return Some(arg.as_str());
        }
    }
    None
}

#[allow(dead_code)]
fn tool_after_double_dash(
    args: &[String],
    at: usize,
    starts_with_flag: bool,
    saw_run: bool,
) -> Option<(&str, usize, usize)> {
    if !starts_with_flag || saw_run {
        return None;
    }
    let next = args.get(at + 1).map(String::as_str)?;
    is_tool(next).then_some((next, at, at + 2))
}

/// Whether `bun <args>` is a workspace/multi-script runner command
/// (`--filter`, `-F`, `--workspaces`, `--parallel`, `--sequential`) handled by `bun-pm.wasm`.
#[allow(dead_code)]
pub fn is_workspace_run_command(args: &[String]) -> bool {
    let starts_with_flag = args.first().is_some_and(|arg| arg.starts_with('-'));
    let is_run_command = first_raw_non_flag(args) == Some("run");
    let mut seen_flag = false;
    let mut saw_run = false;
    let mut after_flags_tool: Option<(&str, usize, usize)> = None;
    let mut at = 0;
    while let Some(arg) = args.get(at) {
        let s = arg.as_str();
        let next = args.get(at + 1).map(String::as_str);
        if s == "--" {
            after_flags_tool = tool_after_double_dash(args, at, starts_with_flag, saw_run);
            break;
        }
        if s == "-" {
            break;
        }
        let is_of_tool = next.is_some_and(|word| is_flag_of_tool(word, s));
        if matches!(
            s,
            "-h" | "--help" | "-v" | "--version" | "--revision" | "--hot" | "--watch"
        ) || (!is_of_tool && (evaluates(s) || short_version_or_help(s).is_some()))
        {
            return false;
        }
        if let Some(takes_next) = is_workspace_run_flag(s) {
            seen_flag = true;
            at += if takes_next { 2 } else { 1 };
            continue;
        }
        if !is_of_tool && (s == "--cwd" || takes_next_argument(s)) {
            at += 2;
            continue;
        }
        if s.starts_with('-') {
            at += 1;
            continue;
        }
        if s == "run" && is_run_command && !saw_run {
            saw_run = true;
            at += 1;
            continue;
        }
        if starts_with_flag && !saw_run && is_tool(s) {
            after_flags_tool = Some((s, at, at + 1));
        }
        break;
    }
    if !seen_flag {
        return false;
    }
    if let Some((tool, before_end, after_start)) = after_flags_tool {
        return !tool_override_applies(tool, &args[..before_end], &args[after_start..]);
    }
    !first_raw_non_flag(args).is_some_and(|first| NON_SCRIPT_BUILTINS.contains(&first))
}

/// Whether `bun <args>` is a package-manager or workspace-runner command handled by `bun-pm.wasm`.
#[allow(dead_code)]
pub fn is_pm_command(args: &[String]) -> bool {
    pm_command_index(args).is_some() || is_workspace_run_command(args)
}

#[allow(dead_code)]
fn is_pm_runtime_only_long(flag: &str) -> bool {
    let name = long_flag_name(flag);
    !matches!(name, "--filter" | "--env-file") && LONG_WITH_VALUE.contains(&name)
}

#[allow(dead_code)]
fn is_pm_runtime_only_short(flag: &str) -> bool {
    matches!(short_with_value(flag), Some((letter, _)) if letter != b'F')
}

/// Locate the package-manager subcommand and strip leading JS-runtime-only flags
/// (such as `--conditions development`) before forwarding argv to upstream `bun_install`.
#[allow(dead_code)]
pub fn normalize_pm_args(args: &[String]) -> Option<(&str, Vec<String>)> {
    let cmd_at = pm_command_index(args)?;
    let command = args[cmd_at].as_str();
    let mut normalized = Vec::with_capacity(args.len());
    let mut at = 0;
    while at < cmd_at {
        let arg = args[at].as_str();
        if matches!(arg, "--cwd" | "--env-file" | "--filter" | "-F") {
            normalized.push(args[at].clone());
            if let Some(val) = args.get(at + 1) {
                normalized.push(val.clone());
            }
            at += 2;
            continue;
        }
        if is_pm_runtime_only_long(arg) {
            let embedded = arg.contains('=') || arg.bytes().any(|b| b.is_ascii_whitespace());
            at += if embedded { 1 } else { 2 };
            continue;
        }
        if is_pm_runtime_only_short(arg) {
            let takes_next = short_with_value(arg).is_some_and(|(_, next)| next);
            at += if takes_next { 2 } else { 1 };
            continue;
        }
        if matches!(
            arg,
            "-b" | "--bun" | "--smol" | "--no-install" | "--experimental-stream-iter"
        ) {
            at += 1;
            continue;
        }
        normalized.push(args[at].clone());
        at += 1;
    }
    normalized.extend_from_slice(&args[cmd_at..]);
    Some((command, normalized))
}

/// What `bun <args>` passes to the tool. `bun lint` and `bun fmt` get the flags before them that
/// Bun doesn't know. `bun check` gets from there only the options that upstream's check command
/// parses anywhere on the command line (`for_check`); Bun's other flags are Bun's.
fn command(
    word: &str,
    after: &[String],
    unknown: Vec<String>,
    for_check: Vec<String>,
    globals: ToolGlobals,
) -> (String, Vec<String>, ToolGlobals) {
    let before = if word == "check" { for_check } else { unknown };
    (
        word.to_owned(),
        before.into_iter().chain(after.iter().cloned()).collect(),
        globals,
    )
}

/// The options of upstream's `bun check` (`src/runtime/cli/check_command.rs`, `PARAMS`) that can
/// stand before `check` as one argument. Their values can't be the next argument there, where it
/// would be the command: `--project app check` runs `app`. `-b` and `--build` before `check` are
/// `--bun`, as upstream.
fn is_check_option(flag: &str) -> bool {
    matches!(
        flag,
        "-h" | "--help" | "--no-pretty" | "--all" | "--timing" | "--no-script" | "--no-emit"
    ) || flag.starts_with("--project=")
        || flag.starts_with("--threads=")
}

/// Whether `arg`, directly before `check`, is a chain of short flags that upstream's check command
/// parses: one that doesn't take `check` as Bun's own value (`-r check` preloads `check`) or
/// evaluate code. `-p` is the exception, since the check command has `-p` too.
fn is_chain_of_check(arg: &str) -> bool {
    if arg.len() < 2 || arg.starts_with("--") || !arg.starts_with('-') {
        return false;
    }
    match short_with_value(arg) {
        Some((b'p', _)) => true,
        Some((b'e', _)) | Some((_, true)) => false,
        _ => true,
    }
}

/// What the checker gets for a chain directly before `check`: the chain itself, for the checker's
/// own parser to accept or reject, as upstream's parses the whole command line. A `p` that ends
/// the chain takes `check` as its value, as there.
fn check_chain(chain: &str) -> Vec<String> {
    let value = chain.find('p').map_or("", |at| &chain[at..]);
    match value {
        "p" => vec![chain.to_owned(), "check".to_owned()],
        _ => vec![chain.to_owned()],
    }
}

pub fn before_command(args: &[String]) -> Option<(String, Vec<String>, ToolGlobals)> {
    let mut unknown = Vec::new();
    let mut for_check = Vec::new();
    let mut globals = ToolGlobals::default();
    let mut saw_script_only_flag = false;
    let mut at = 0;
    while let Some(arg) = args.get(at) {
        let next = args.get(at + 1).map(String::as_str);
        // `bun -ptsconfig.json check`, `bun -h check`, `bun -l fmt`: tool flags count before the tool.
        let is_of_check = next == Some("check") && is_chain_of_check(arg);
        let is_of_tool = next.is_some_and(|word| is_flag_of_tool(word, arg));
        match arg.as_str() {
            word if is_tool(word) => {
                if saw_script_only_flag
                    && !tool_override_applies(word, &args[..at], &args[at + 1..])
                {
                    return None;
                }
                return Some(command(word, &args[at + 1..], unknown, for_check, globals));
            }
            // What follows `--` is the command or the file to run, even if it looks like a flag.
            "--" => {
                let word = next.filter(|word| is_tool(word))?;
                if saw_script_only_flag
                    && !tool_override_applies(word, &args[..at], &args[at + 2..])
                {
                    return None;
                }
                return Some(command(word, &args[at + 2..], unknown, for_check, globals));
            }
            // `bun -` runs standard input: `bun - check` passes it `check`.
            "-" => return None,
            // Workspace/multi-script flags select project scripts unless a tool-specific override
            // (`--no-script`, `--help`, `--doctor`, `--explain`) asks the built-in tool instead
            // (`vendor/bun/src/runtime/cli/script_or_command.rs::is_of_the_project`).
            "--workspaces" | "--parallel" | "--sequential" | "--if-present" => {
                saw_script_only_flag = true;
            }
            flag if is_workspace_run_flag(flag).is_some() => {
                saw_script_only_flag = true;
                if is_workspace_run_flag(flag) == Some(true) {
                    at += 1;
                }
            }
            "--tsconfig-override" => {
                for_check.extend(args.get(at..at + 2).unwrap_or_default().iter().cloned());
                at += 1;
            }
            flag if flag.starts_with("--tsconfig-override=") => for_check.push(arg.clone()),
            "--cwd" => {
                at += 1;
                globals.cwd_before = Some(args.get(at)?.clone());
            }
            flag if flag.starts_with("--cwd=") => {
                globals.cwd_before = Some(flag.split_once('=')?.1.to_owned());
            }
            "--smol" | "--silent" | "--no-install" | "--bun" | "-b" => {}
            _ if is_of_check => {
                globals.check_chain = Some(for_check.len());
                for_check.extend(check_chain(arg));
            }
            _ if is_of_tool => unknown.push(arg.clone()),
            "-v" | "--version" | "--revision" => return None,
            flag if is_bun_only_short_flag_chain(flag) => {}
            flag if flag.starts_with("--config=") || flag.starts_with("-c=") => {
                globals.bunfig = Some(flag.split_once('=')?.1.to_owned());
            }
            flag if evaluates(flag) => return None,
            flag if takes_next_argument(flag) => at += 1,
            flag if is_check_option(flag) => {
                for_check.push(arg.clone());
                unknown.push(arg.clone());
            }
            flag if flag.starts_with('-') => unknown.push(arg.clone()),
            _ => return None,
        }
        at += 1;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn select(args: &[&str]) -> Option<(String, Vec<String>, ToolGlobals)> {
        before_command(
            &args
                .iter()
                .map(|arg| String::from(*arg))
                .collect::<Vec<_>>(),
        )
    }

    #[test]
    fn selects_only_cli_subcommands() {
        for args in [
            &["lint"][..],
            &["--cwd", "lint", "fmt"],
            &["--cwd=project", "lint"],
            &["--config=x.toml", "fmt"],
            &["check"],
            &["--cwd", "app", "check", "--project", "tsconfig.json"],
            &["--conditions", "dev", "check"],
            &["-b", "check"],
            &["-ptsconfig.json", "check"],
            &["--", "check"],
        ] {
            assert!(select(args).is_some(), "{args:?}");
        }
        for args in [
            &["run", "lint"][..],
            &["build", "fmt"],
            &["-e", "lint"],
            &["--cwd", "lint"],
            &["index.ts", "fmt"],
            &["test", "check"],
            &["--conditions", "check", "run", "./entry.ts"],
            &["-r", "check", "entry.ts"],
            &["-brcheck", "entry.ts"],
            &["--print", "1", "check"],
            &["--", "--entry.ts", "check"],
        ] {
            assert!(select(args).is_none(), "{args:?}");
        }
    }

    #[test]
    fn node_has_no_subcommands() {
        assert!(is_node("/bin/node"));
        assert!(is_node("nodejs"));
        assert!(is_node("/usr/bin/node.wasm"));
        assert!(!is_node("/bin/bun"));
        assert!(!is_node("node-gyp"));
    }

    #[test]
    fn check_gets_its_own_options_from_before_it() {
        for (args, expected) in [
            (
                &["-papp", "check", "--no-pretty"][..],
                &["-papp", "--no-pretty"][..],
            ),
            (&["-bpapp", "check", "app"], &["-bpapp", "app"]),
            (&["-p=app", "check"], &["-p=app"]),
            (&["-bhpmissing", "check"], &["-bhpmissing"]),
            (&["-bvhpx", "check"], &["-bvhpx"]),
            (&["-hb", "check"], &["-hb"]),
            (&["-bhp", "check"], &["-bhp", "check"]),
            (&["-bp", "check"], &["-bp", "check"]),
            (&["-x", "check"], &["-x"]),
            (&["--project=app", "check"], &["--project=app"]),
            (&["--help", "check"], &["--help"]),
            (&["-h", "check"], &["-h"]),
            (
                &["--no-pretty", "--timing", "check"],
                &["--no-pretty", "--timing"],
            ),
            (
                &["--tsconfig-override", "app/tsconfig.json", "check"],
                &["--tsconfig-override", "app/tsconfig.json"],
            ),
            (
                &["--tsconfig-override=app", "check"],
                &["--tsconfig-override=app"],
            ),
            (&["--title=check", "check", "--no-pretty"], &["--no-pretty"]),
            (&["--no-warnings", "--title", "x", "check"], &[]),
        ] {
            let (command, forwarded, _) = select(args).unwrap();
            assert_eq!(command, "check");
            assert_eq!(forwarded, expected, "{args:?}");
        }
        let (_, forwarded, globals) = select(&["--no-pretty", "-bt", "check", "es2022"]).unwrap();
        assert_eq!(forwarded, ["--no-pretty", "-bt", "es2022"]);
        assert_eq!(globals.check_chain, Some(1));
        let (_, _, globals) = select(&["--no-pretty", "check", "-t", "es2022"]).unwrap();
        assert_eq!(globals.check_chain, None);
        let (_, forwarded, _) =
            select(&["--no-warnings", "--tsconfig-override", "x", "lint"]).unwrap();
        assert_eq!(forwarded, ["--no-warnings"]);
        assert!(select(&["-", "check"]).is_none());
        assert!(select(&["--project", "app", "check"]).is_none());
    }
}

#[cfg(test)]
mod forwarding_tests {
    #[test]
    fn preserves_tool_operands_and_global_options() {
        let args = [
            "--cwd",
            "project",
            "--config=bunfig.toml",
            "--unknown",
            "lint",
            "--help",
        ]
        .map(String::from);
        let (command, forwarded, globals) = super::before_command(&args).unwrap();
        assert_eq!(command, "lint");
        assert_eq!(forwarded, ["--unknown", "--help"]);
        assert_eq!(globals.cwd_before.as_deref(), Some("project"));
        assert_eq!(globals.bunfig.as_deref(), Some("bunfig.toml"));
    }

    #[test]
    fn routes_and_normalizes_pm_commands() {
        let mk = |items: &[&str]| items.iter().map(|s| String::from(*s)).collect::<Vec<_>>();
        assert!(!super::is_pm_command(&mk(&["--", "install"])));
        assert!(!super::is_pm_command(&mk(&["--hot", "install"])));
        assert!(!super::is_pm_command(&mk(&["--watch", "install"])));
        assert!(super::is_pm_command(&mk(&[
            "--conditions",
            "development",
            "install",
            "--ignore-scripts"
        ])));
        let with_cond = mk(&["--conditions", "development", "install", "--ignore-scripts"]);
        let (cmd, normalized) = super::normalize_pm_args(&with_cond).unwrap();
        assert_eq!(cmd, "install");
        assert_eq!(normalized, ["install", "--ignore-scripts"]);

        let with_cwd = mk(&["--cwd", "/sub", "--conditions=dev", "install"]);
        let (cmd, normalized) = super::normalize_pm_args(&with_cwd).unwrap();
        assert_eq!(cmd, "install");
        assert_eq!(normalized, ["--cwd", "/sub", "install"]);

        let with_env_eq = mk(&["--env-file=.env.custom", "install"]);
        let (cmd, normalized) = super::normalize_pm_args(&with_env_eq).unwrap();
        assert_eq!(cmd, "install");
        assert_eq!(normalized, ["--env-file=.env.custom", "install"]);

        let with_env_sep = mk(&["--env-file", ".env.custom", "--conditions=dev", "install"]);
        let (cmd, normalized) = super::normalize_pm_args(&with_env_sep).unwrap();
        assert_eq!(cmd, "install");
        assert_eq!(normalized, ["--env-file", ".env.custom", "install"]);
    }

    #[test]
    fn routes_with_bun_options_env() {
        let mk = |items: &[&str]| items.iter().map(|s| String::from(*s)).collect::<Vec<_>>();
        let dashed = super::with_bun_options(&mk(&["install"]), Some("--"));
        assert!(!super::is_pm_command(&dashed));
        assert!(super::before_command(&dashed).is_none());

        let env_install = super::with_bun_options(&[], Some("install"));
        assert!(super::is_pm_command(&env_install));
        let (cmd, normalized) = super::normalize_pm_args(&env_install).unwrap();
        assert_eq!(cmd, "install");
        assert_eq!(normalized, ["install"]);

        let env_cond_install = super::with_bun_options(&[], Some("--conditions=dev install"));
        assert!(super::is_pm_command(&env_cond_install));
        let (cmd, normalized) = super::normalize_pm_args(&env_cond_install).unwrap();
        assert_eq!(cmd, "install");
        assert_eq!(normalized, ["install"]);

        let env_eval = super::with_bun_options(&mk(&["install"]), Some("--eval '1+1'"));
        assert!(!super::is_pm_command(&env_eval));

        let env_lint = super::with_bun_options(&[], Some("lint"));
        let (tool, _, _) = super::before_command(&env_lint).unwrap();
        assert_eq!(tool, "lint");
    }

    #[test]
    fn routes_workspace_and_multi_run_commands() {
        let mk = |items: &[&str]| items.iter().map(|s| String::from(*s)).collect::<Vec<_>>();
        for args in [
            &["--filter", "*", "build"][..],
            &["--filter=*", "one"],
            &["-F", "app-*", "build"],
            &["-Fapp-*", "one"],
            &["run", "-Fapp-*", "build"],
            &["run", "--filter", "*", "build"],
            &["run", "--filter=*", "build"],
            &["--workspaces", "one"],
            &["run", "--workspaces", "build"],
            &["--parallel", "one", "two"],
            &["run", "--parallel", "build", "test"],
            &["--sequential", "one", "two"],
            &["run", "--sequential", "one", "two"],
            &["--filter", "*", "--parallel", "one", "two"],
            &["--workspaces", "--sequential", "--no-exit-on-error", "one"],
            &["--filter", "*", "lint"],
            &["--filter=*", "lint"],
            &["--filter", "build", "lint"],
            &["--filter", "build", "-ptsconfig.json", "check"],
            &["--filter", "*", "-l", "fmt"],
            &["--filter", "*", "list"],
            &["--filter", "*", "run", "task"],
            &["--filter", "*", "check", "--doctor"],
            &["--filter", "*", "fmt", "--explain"],
            &["--filter", "*", "lint", "--", "--help"],
            &["--workspaces", "fmt"],
            &["--parallel", "lint", "check"],
            &["run", "--parallel", "--", "one", "two"],
        ] {
            let owned = mk(args);
            assert!(
                super::is_workspace_run_command(&owned),
                "expected workspace run route: {args:?}"
            );
            assert!(super::is_pm_command(&owned), "expected pm route: {args:?}");
            assert!(
                super::before_command(&owned).is_none(),
                "expected no tool route: {args:?}"
            );
        }
        for args in [
            &["--filter", "*", "lint", "--help"][..],
            &["--no-script", "--filter", "*", "lint"],
            &["--filter", "*", "lint", "--explain=no-unused-vars"],
            &["--filter", "*", "fmt", "--doctor"],
            &["--filter", "*", "-l", "fmt", "--help"],
            &["--filter", "build*", "-v", "fmt", "--help"],
            &["-bvh", "fmt", "--help"],
            &["--filter", "build*", "-bvh", "fmt", "--help"],
            &["--filter", "build*", "-v", "check", "--help"],
            &["-v", "check", "--help"],
            &["--filter", "build", "-ptsconfig.json", "check", "--help"],
            &["--filter", "build", "-p=tsconfig.json", "lint", "--help"],
            &["--filter", "*", "check", "--no-script"],
            &["--filter", "build", "lint", "--help"],
        ] {
            let owned = mk(args);
            assert!(
                super::before_command(&owned).is_some(),
                "expected tool route: {args:?}"
            );
            assert!(
                !super::is_workspace_run_command(&owned),
                "unexpected workspace run route: {args:?}"
            );
            assert!(
                !super::is_pm_command(&owned),
                "unexpected pm route: {args:?}"
            );
        }
        for args in [
            &["-p1+1", "lint", "--help"][..],
            &["-bp1+1", "lint", "--help"],
            &["-bvp1+1", "lint", "--help"],
            &["--filter", "build*", "-v", "fmt"],
        ] {
            let owned = mk(args);
            assert!(
                super::before_command(&owned).is_none(),
                "expected no tool route: {args:?}"
            );
            assert!(
                !super::is_pm_command(&owned),
                "unexpected pm route: {args:?}"
            );
        }
        let pm_list = mk(&["--filter=*", "list"]);
        assert!(!super::is_workspace_run_command(&pm_list));
        assert!(super::is_pm_command(&pm_list));
        let (fmt_cmd, fmt_h_args, _) =
            super::before_command(&mk(&["-h", "--cwd", "/", "fmt", "a.ts"])).unwrap();
        assert_eq!(fmt_cmd, "fmt");
        assert_eq!(fmt_h_args, vec!["-h", "a.ts"]);
        let (fmt_cmd, fmt_vh_args, _) =
            super::before_command(&mk(&["-vh", "--cwd", "/", "fmt", "a.ts"])).unwrap();
        assert_eq!(fmt_cmd, "fmt");
        assert_eq!(fmt_vh_args, vec!["-vh", "a.ts"]);
        let env_filter = super::with_bun_options(&mk(&["one"]), Some("--filter \"@mono/app\""));
        assert!(super::is_pm_command(&env_filter));
        assert!(super::before_command(&env_filter).is_none());
        for args in [
            &["run", "build"][..],
            &["run", "foo", "--parallel"],
            &["test", "--parallel"],
            &["--filter=*", "build"],
            &["-Fapp-*", "build"],
            &["--workspaces", "build"],
            &["--workspaces", "test"],
            &["--", "--filter", "*", "build"],
            &["--filter", "*", "--help"],
            &["--parallel", "--version"],
            &["-e", "1", "--parallel"],
        ] {
            let owned = mk(args);
            assert!(
                !super::is_pm_command(&owned),
                "unexpected pm route: {args:?}"
            );
        }
    }
}
