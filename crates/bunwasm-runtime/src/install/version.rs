//! `bun pm version`, adapted from Bun's `src/runtime/cli/pm_version_command.rs`.
//! The guest has no git executable and the installer runs no lifecycle scripts, so
//! both are refused before package.json changes.
use std::{fs, path::Path};

use bun_semver::{SlicedString, Version, version::ParseResult};
use serde_json::Value;

use super::io::{self, Result};
use crate::{BUN_REVISION, BUN_VERSION, Transpiler};

/// node-semver's limit: https://github.com/npm/node-semver/blob/v7.7.2/classes/semver.js#L50-L60
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const VALID_OPTIONS: &str = "Valid options: patch, minor, major, prepatch, preminor, premajor, prerelease, from-git, or a specific semver version";
const SCRIPTS: [&str; 3] = ["preversion", "version", "postversion"];

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Patch,
    Minor,
    Major,
    Prepatch,
    Preminor,
    Premajor,
    Prerelease,
}

enum Target {
    Increment(Kind),
    Specific(String),
    FromGit,
}

struct Options {
    positionals: Vec<String>,
    git_tag_version: bool,
    allow_same_version: bool,
    preid: String,
    dry_run: bool,
    ignore_scripts: bool,
}

pub(super) fn run(args: &[String], parser: &dyn Transpiler) -> Result<()> {
    let opts = options(args)?;
    let dir = package_dir()?;
    let Some(argument) = opts.positionals.first() else {
        return help(&dir, &opts.preid, parser);
    };
    let target = target(argument)?;
    if opts.git_tag_version && dir.join(".git").exists() {
        return Err(missing_git("--git-tag-version"));
    }
    let path = dir.join("package.json");
    let source =
        fs::read(&path).map_err(|e| format!("Failed to read package.json: {}", errno(&e)))?;
    let mut manifest = io::parsed(&source, "JSON", parser)
        .map_err(|e| format!("Failed to parse package.json: {e}"))?;
    if !manifest.is_object() {
        return Err("Failed to parse package.json: root must be an object".into());
    }
    if !opts.dry_run && !opts.ignore_scripts {
        refuse_scripts(&manifest)?;
    }
    let current = manifest["version"].as_str().map(str::to_owned);
    let next = next_version(current.as_deref().unwrap_or("0.0.0"), &target, &opts.preid)?;
    if !opts.allow_same_version && current.as_deref() == Some(next.as_str()) {
        return Err("Version not changed".into());
    }
    if !opts.dry_run {
        manifest["version"] = next.clone().into();
        io::write(&path, &print(&manifest, &source).into_bytes())
            .map_err(|e| format!("Failed to write package.json: {e}"))?;
    }
    println!("v{next}");
    Ok(())
}

fn options(args: &[String]) -> Result<Options> {
    let mut opts = Options {
        positionals: Vec::new(),
        git_tag_version: true,
        allow_same_version: false,
        preid: String::new(),
        dry_run: false,
        ignore_scripts: false,
    };
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        let (flag, inline) = arg
            .split_once('=')
            .filter(|_| arg.starts_with("--"))
            .map_or((arg.as_str(), None), |(flag, value)| {
                (flag, Some(value.to_owned()))
            });
        let mut value = |name: &str| {
            inline
                .clone()
                .or_else(|| args.next().cloned())
                .ok_or(format!("{name} requires a value"))
        };
        match flag {
            "--no-git-tag-version" => opts.git_tag_version = false,
            "--git-tag-version" => opts.git_tag_version = value(flag)? != "false",
            "--allow-same-version" => opts.allow_same_version = true,
            "--preid" => opts.preid = value(flag)?,
            "-m" | "--message" => {
                value(flag)?;
            }
            "-f" | "--force" | "--silent" => {}
            "--dry-run" => opts.dry_run = true,
            "--ignore-scripts" => opts.ignore_scripts = true,
            flag if flag.starts_with('-') => {
                return Err(format!("Unknown pm version option: {flag}"));
            }
            _ => opts.positionals.push(arg.clone()),
        }
    }
    Ok(opts)
}

/// The nearest ancestor with a package.json, else the working directory.
fn package_dir() -> Result<std::path::PathBuf> {
    let cwd = std::env::current_dir().map_err(|e| e.to_string())?;
    let found = cwd
        .ancestors()
        .find(|dir| dir.join("package.json").exists());
    Ok(found.unwrap_or(&cwd).to_owned())
}

fn errno(error: &std::io::Error) -> String {
    match error.kind() {
        std::io::ErrorKind::NotFound => "ENOENT".into(),
        std::io::ErrorKind::PermissionDenied => "EACCES".into(),
        _ => error.to_string(),
    }
}

fn missing_git(used_for: &str) -> String {
    format!("git must be installed to use `bun pm version {used_for}`")
}

fn refuse_scripts(manifest: &Value) -> Result<()> {
    let declared: Vec<&str> = SCRIPTS
        .into_iter()
        .filter(|name| manifest["scripts"][name].is_string())
        .collect();
    if declared.is_empty() {
        return Ok(());
    }
    Err(format!(
        "Lifecycle scripts cannot run in bun-wasm: {}. Pass --ignore-scripts to skip them",
        declared.join(", ")
    ))
}

fn target(argument: &str) -> Result<Target> {
    let kind = match argument {
        "patch" => Kind::Patch,
        "minor" => Kind::Minor,
        "major" => Kind::Major,
        "prepatch" => Kind::Prepatch,
        "preminor" => Kind::Preminor,
        "premajor" => Kind::Premajor,
        "prerelease" => Kind::Prerelease,
        "from-git" => return Ok(Target::FromGit),
        _ if valid(&parse(argument)) => return Ok(Target::Specific(argument.into())),
        _ => {
            return Err(format!(
                "Invalid version argument: \"{argument}\"\nnote: {VALID_OPTIONS}"
            ));
        }
    };
    Ok(Target::Increment(kind))
}

fn parse(version: &str) -> ParseResult<u64> {
    Version::parse(SlicedString::init(version.as_bytes(), version.as_bytes()))
}

fn valid(result: &ParseResult<u64>) -> bool {
    let version = result.version.min();
    result.valid && version.major.max(version.minor).max(version.patch) <= MAX_SAFE_INTEGER
}

fn next_version(current: &str, target: &Target, preid: &str) -> Result<String> {
    let kind = match target {
        Target::Specific(version) => return Ok(version.clone()),
        Target::FromGit => return Err(missing_git("from-git")),
        Target::Increment(kind) => *kind,
    };
    let parsed = parse(current);
    if !valid(&parsed) {
        return Err(format!(
            "Current version \"{current}\" is not a valid semver"
        ));
    }
    let pre = parsed.version.tag.pre.slice(current.as_bytes());
    let pre = std::str::from_utf8(pre).unwrap_or_default();
    let id = if !preid.is_empty() {
        preid
    } else if !parsed.version.tag.has_pre() {
        ""
    } else if let Some((name, _)) = pre.split_once('.') {
        name
    } else if next_number(pre).is_some() {
        ""
    } else {
        pre
    };
    Ok(increment(&parsed, pre, kind, id))
}

/// `None` for a name, and for a number without a u64 successor.
fn next_number(identifier: &str) -> Option<u64> {
    bun_core::fmt::parse_decimal::<u64>(identifier.as_bytes())?.checked_add(1)
}

fn increment(current: &ParseResult<u64>, pre: &str, kind: Kind, id: &str) -> String {
    let v = current.version.min();
    let first = if id.is_empty() {
        "0".to_owned()
    } else {
        format!("{id}.0")
    };
    let (major, minor, patch, tag) = match kind {
        Kind::Patch => (v.major, v.minor, v.patch + 1, None),
        Kind::Minor => (v.major, v.minor + 1, 0, None),
        Kind::Major => (v.major + 1, 0, 0, None),
        Kind::Prepatch => (v.major, v.minor, v.patch + 1, Some(first)),
        Kind::Preminor => (v.major, v.minor + 1, 0, Some(first)),
        Kind::Premajor => (v.major + 1, 0, 0, Some(first)),
        Kind::Prerelease if !current.version.tag.has_pre() => {
            (v.major, v.minor, v.patch + 1, Some(first))
        }
        Kind::Prerelease => (v.major, v.minor, v.patch, Some(next_prerelease(pre, id))),
    };
    match tag {
        Some(tag) => format!("{major}.{minor}.{patch}-{tag}"),
        None => format!("{major}.{minor}.{patch}"),
    }
}

/// `id` is the explicit preid, or the name derived from the current prerelease.
fn next_prerelease(pre: &str, id: &str) -> String {
    let identifier = if id.is_empty() { pre } else { id };
    if let Some((_, number)) = pre.rsplit_once('.') {
        return format!("{identifier}.{}", next_number(number).unwrap_or(1));
    }
    match next_number(pre) {
        Some(next) if id.is_empty() => next.to_string(),
        next => format!("{identifier}.{}", next.unwrap_or(1)),
    }
}

fn help(dir: &Path, preid: &str, parser: &dyn Transpiler) -> Result<()> {
    let manifest = fs::read(dir.join("package.json"))
        .ok()
        .and_then(|source| io::parsed(&source, "JSON", parser).ok());
    let declared = manifest.as_ref().and_then(|m| m["version"].as_str());
    let current = declared.unwrap_or("1.0.0");
    let next = |kind, preid: &str| next_version(current, &Target::Increment(kind), preid);
    println!(
        "bun pm version v{BUN_VERSION} ({})",
        &BUN_REVISION[..9.min(BUN_REVISION.len())]
    );
    if let Some(version) = declared {
        println!("Current package version: v{version}");
    }
    print!(
        "\nIncrement:\n  patch      {current} → {}\n  minor      {current} → {}\n  major      {current} → {}\n  prerelease {current} → {}\n",
        next(Kind::Patch, preid)?,
        next(Kind::Minor, preid)?,
        next(Kind::Major, preid)?,
        next(Kind::Prerelease, preid)?,
    );
    if current.contains('-') || !preid.is_empty() {
        print!(
            "  prepatch   {current} → {}\n  preminor   {current} → {}\n  premajor   {current} → {}\n",
            next(Kind::Prepatch, preid)?,
            next(Kind::Preminor, preid)?,
            next(Kind::Premajor, preid)?,
        );
    }
    print!(
        "  from-git   Use version from latest git tag\n  1.2.3      Set specific version\n\nOptions:\n  --no-git-tag-version Skip git operations\n  --allow-same-version Prevents throwing error if version is the same\n  --message=<val>, -m  Custom commit message, use %s for version substitution\n  --preid=<val>        Prerelease identifier (i.e beta → {})\n  --force, -f          Bypass dirty git history check\n  --dry-run            Print the new version without writing, running scripts, or tagging\n\nExamples:\n  $ bun pm version patch\n  $ bun pm version 1.2.3 --no-git-tag-version\n  $ bun pm version prerelease --preid beta --message \"Release beta: %s\"\n\nMore info: https://bun.com/docs/cli/pm#version\n",
        next(Kind::Prerelease, "beta")?,
    );
    Ok(())
}

/// Bun keeps the file's first indentation and whether it ended with a newline.
fn print(manifest: &Value, source: &[u8]) -> String {
    let indent = indentation(source);
    // Serialized JSON escapes newlines inside strings, so leading spaces are indentation.
    let pretty = serde_json::to_string_pretty(manifest).expect("JSON values serialize");
    let lines = pretty.lines().map(|line| {
        let body = line.trim_start_matches(' ');
        indent.repeat((line.len() - body.len()) / 2) + body
    });
    let mut text = lines.collect::<Vec<_>>().join("\n");
    if source.ends_with(b"\n") {
        text.push('\n');
    }
    text
}

/// The whitespace run after the first newline outside strings and comments.
/// Adapted from Bun's `src/parsers/json.rs::guess_indentation`.
fn indentation(source: &[u8]) -> String {
    let mut i = 0;
    while i < source.len() {
        match source[i] {
            quote @ (b'"' | b'\'') => i = skip_string(source, i + 1, quote),
            b'/' if source.get(i + 1) == Some(&b'/') => i = skip_line(source, i + 2),
            b'/' if source.get(i + 1) == Some(&b'*') => {
                let Some(close) = find(&source[i + 2..], b"*/") else {
                    break;
                };
                i += 2 + close + 2;
            }
            b'\n' => {
                i += 1;
                while i < source.len() && matches!(source[i], b'\n' | b'\r') {
                    i += 1;
                }
                if let Some(run) = whitespace_run(&source[i..]) {
                    return run;
                }
            }
            _ => i += 1,
        }
    }
    "  ".into()
}

fn skip_string(source: &[u8], mut i: usize, quote: u8) -> usize {
    while i < source.len() && source[i] != quote {
        i += if source[i] == b'\\' { 2 } else { 1 };
    }
    i + 1
}

fn skip_line(source: &[u8], mut i: usize) -> usize {
    while i < source.len() && source[i] != b'\n' {
        i += 1;
    }
    i
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn whitespace_run(rest: &[u8]) -> Option<String> {
    let first = *rest.first().filter(|ch| matches!(ch, b' ' | b'\t'))?;
    let count = rest.iter().take_while(|&&ch| ch == first).count();
    Some(char::from(first).to_string().repeat(count))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bump(current: &str, argument: &str, preid: &str) -> Result<String> {
        next_version(current, &target(argument)?, preid)
    }

    #[test]
    fn increments_follow_bun() {
        let cases = [
            ("1.2.3", "patch", "", "1.2.4"),
            ("1.2.3", "minor", "", "1.3.0"),
            ("1.2.3", "major", "", "2.0.0"),
            ("1.2.3", "prepatch", "", "1.2.4-0"),
            ("1.2.3", "preminor", "", "1.3.0-0"),
            ("1.2.3", "premajor", "", "2.0.0-0"),
            ("1.2.3", "prerelease", "", "1.2.4-0"),
            ("1.2.3", "prepatch", "alpha", "1.2.4-alpha.0"),
            ("1.2.3-beta.9", "prerelease", "", "1.2.3-beta.10"),
            ("1.2.3-beta", "prerelease", "", "1.2.3-beta.1"),
            ("1.2.3-5", "prerelease", "", "1.2.3-6"),
            ("1.2.3-5", "prerelease", "rc", "1.2.3-rc.6"),
            ("1.2.3-rc.1", "premajor", "", "2.0.0-rc.0"),
            ("1.3.1-beta.0", "patch", "", "1.3.2"),
            ("invalid", "2.0.0+build", "", "2.0.0+build"),
        ];
        let actual: Vec<_> = cases
            .iter()
            .map(|(current, argument, preid, _)| bump(current, argument, preid).unwrap())
            .collect();
        let expected: Vec<_> = cases.iter().map(|case| case.3.to_owned()).collect();
        assert_eq!(actual, expected);
    }

    #[test]
    fn numbers_above_the_safe_range_are_rejected() {
        assert_eq!(
            bump("1.0.18446744073709551616", "patch", "").unwrap_err(),
            "Current version \"1.0.18446744073709551616\" is not a valid semver"
        );
        assert_eq!(
            bump("1.0.0", "1.0.18446744073709551616", "").unwrap_err(),
            format!(
                "Invalid version argument: \"1.0.18446744073709551616\"\nnote: {VALID_OPTIONS}"
            )
        );
        assert!(bump("1.0.0", "1.0.9007199254740991", "").is_ok());
        assert!(bump("1.0.0", "1.0.9007199254740992", "").is_err());
    }

    #[test]
    fn printing_keeps_indentation_and_final_newline() {
        let manifest = serde_json::json!({"name": "app", "version": "2.0.0", "files": ["a"]});
        assert_eq!(
            print(&manifest, b"{\n\t\"name\": \"app\"\n}\n"),
            "{\n\t\"name\": \"app\",\n\t\"version\": \"2.0.0\",\n\t\"files\": [\n\t\t\"a\"\n\t]\n}\n"
        );
        assert_eq!(
            print(&manifest, b"{\"name\":\"app\"}"),
            "{\n  \"name\": \"app\",\n  \"version\": \"2.0.0\",\n  \"files\": [\n    \"a\"\n  ]\n}"
        );
        assert_eq!(indentation(b"{\"a\":\"x\\n    y\",\n    \"b\": 1}"), "    ");
        assert_eq!(indentation(b"// c\n/* \n\t */{\n   \"a\": 1}"), "   ");
    }
}
