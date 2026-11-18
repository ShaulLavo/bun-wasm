//! Root `overrides` and `resolutions`, adapted from Bun's
//! `src/install/lockfile/OverrideMap.rs` and `override_selector.rs`.
//! Plain and `name@range` rules apply to every dependency edge. Rules scoped to a
//! parent package, and alias selectors, are reported and skipped.
use std::collections::BTreeMap;

use bun_semver::{SlicedString, query};
use serde_json::{Map, Value};

use super::resolve;

#[derive(Default)]
pub struct Overrides {
    flat: BTreeMap<String, String>,
    /// `(name, range) -> spec`, in the order Bun breaks ties: name, then range text.
    ranged: BTreeMap<(String, String), String>,
}

#[derive(Clone, Copy)]
enum Field {
    Overrides,
    Resolutions,
}

impl Field {
    fn label(self) -> &'static str {
        match self {
            Field::Overrides => "override",
            Field::Resolutions => "resolution",
        }
    }

    fn missing_name(self) -> &'static str {
        match self {
            Field::Overrides => "Missing overridden package name",
            Field::Resolutions => "Missing resolution package name",
        }
    }
}

enum Selector {
    Target(String, String),
    Scoped,
    Invalid(String),
}

impl Overrides {
    pub fn parse(manifest: &Value) -> Self {
        let mut rules = Self::default();
        if let Some(overrides) = manifest["overrides"].as_object() {
            rules.parse_field(manifest, overrides, Field::Overrides);
        }
        if let Some(resolutions) = manifest["resolutions"].as_object() {
            rules.parse_field(manifest, resolutions, Field::Resolutions);
        }
        rules
    }

    fn parse_field(&mut self, manifest: &Value, rules: &Map<String, Value>, field: Field) {
        for (key, value) in rules {
            if key.starts_with("//") {
                continue;
            }
            if key.is_empty() {
                warn(field.missing_name());
                continue;
            }
            if let Some(spec) = value.as_str() {
                self.put_string(manifest, key, spec, field);
                continue;
            }
            let Some(children) = value
                .as_object()
                .filter(|_| matches!(field, Field::Overrides))
            else {
                warn(&format!("Invalid {} value for \"{key}\"", field.label()));
                continue;
            };
            self.put_nested(manifest, key, children);
        }
    }

    /// `{ "parent": { ".": spec, "child": spec } }`: only `.` is a rule for the key itself.
    fn put_nested(&mut self, manifest: &Value, key: &str, children: &Map<String, Value>) {
        for (child, value) in children {
            if child.starts_with("//") {
                continue;
            }
            if child != "." {
                warn(&format!(
                    "bun-wasm does not apply parent-scoped override \"{key}\" > \"{child}\""
                ));
                continue;
            }
            match value.as_str() {
                Some(spec) => self.put(manifest, segment(key), spec, Field::Overrides),
                None => warn(&format!("Invalid override value for \"{child}\"")),
            }
        }
    }

    fn put_string(&mut self, manifest: &Value, key: &str, spec: &str, field: Field) {
        match selector(key) {
            Selector::Scoped => warn(&format!(
                "bun-wasm does not apply parent-scoped override \"{key}\""
            )),
            selector => self.put(manifest, selector, spec, field),
        }
    }

    fn put(&mut self, manifest: &Value, selector: Selector, spec: &str, field: Field) {
        let (name, range) = match selector {
            Selector::Target(name, range) => (name, range),
            Selector::Scoped => return,
            Selector::Invalid(message) => return warn(&message),
        };
        if !range.is_empty() && !selector_range(&range) {
            return warn(&format!("Invalid version range \"{range}\" for \"{name}\""));
        }
        let Some(spec) = override_spec(manifest, &name, spec, field) else {
            return;
        };
        // Where both fields define a selector, the `overrides` rule wins.
        let keep = matches!(field, Field::Resolutions);
        if range.is_empty() {
            insert(&mut self.flat, name, spec, keep);
        } else {
            insert(&mut self.ranged, (name, range), spec, keep);
        }
    }

    /// The spec to resolve for a dependency `name` declared as `declared`.
    pub fn apply(&self, name: &str, declared: &str) -> Option<&str> {
        if declared.starts_with("npm:") || declared.starts_with("workspace:") {
            return None;
        }
        let ranged = self
            .ranged
            .range((name.to_owned(), String::new())..)
            .take_while(|((rule, _), _)| rule == name)
            .find(|((_, range), _)| intersects(range, declared));
        ranged
            .map(|(_, spec)| spec.as_str())
            .or_else(|| self.flat.get(name).map(String::as_str))
    }

    /// bun.lock's `overrides`: plain rules as strings, ranged rules as `{ ".": spec }` objects.
    pub fn lock_value(&self) -> Option<Value> {
        if self.flat.is_empty() && self.ranged.is_empty() {
            return None;
        }
        let mut keys: Vec<(&str, &str, Value)> = self
            .flat
            .iter()
            .map(|(name, spec)| (name.as_str(), "", Value::from(spec.as_str())))
            .collect();
        for ((name, range), spec) in &self.ranged {
            let mut dot = Map::new();
            dot.insert(".".into(), spec.as_str().into());
            keys.push((name.as_str(), range.as_str(), Value::Object(dot)));
        }
        keys.sort_by(|a, b| (a.0, a.1).cmp(&(b.0, b.1)));
        let rows = keys.into_iter().map(|(name, range, value)| {
            let key = if range.is_empty() {
                name.to_owned()
            } else {
                format!("{name}@{range}")
            };
            (key, value)
        });
        Some(Value::Object(rows.collect()))
    }
}

fn insert<K: Ord>(rules: &mut BTreeMap<K, String>, key: K, spec: String, keep: bool) {
    if keep && rules.contains_key(&key) {
        return;
    }
    rules.insert(key, spec);
}

fn warn(message: &str) {
    eprintln!("warn: {}", super::io::redact(message));
}

/// pnpm's `parent>child`, yarn's `parent/child` and `**/child`, or one package segment.
fn selector(key: &str) -> Selector {
    if pnpm_delimiter(key).is_some() {
        return Selector::Scoped;
    }
    let mut segments = Vec::new();
    let mut tokens = key.split('/');
    while let Some(token) = tokens.next() {
        if token == "**" {
            continue;
        }
        if !token.starts_with('@') {
            segments.push(token.to_owned());
            continue;
        }
        let Some(name) = tokens.next() else {
            return Selector::Invalid(format!("Invalid package name \"{key}\""));
        };
        segments.push(format!("{token}/{name}"));
    }
    match segments.as_slice() {
        [single] => segment(single),
        [] => Selector::Invalid("Missing overridden package name".into()),
        _ => Selector::Scoped,
    }
}

/// The first `>` not after a space, `|`, `@`, or `:`.
fn pnpm_delimiter(key: &str) -> Option<usize> {
    let bytes = key.as_bytes();
    (1..bytes.len()).find(|&i| bytes[i] == b'>' && !b" |@:".contains(&bytes[i - 1]))
}

fn segment(segment: &str) -> Selector {
    let split = segment
        .char_indices()
        .find_map(|(i, ch)| (i > 0 && ch == '@').then_some(i));
    let (name, range) = split.map_or((segment, ""), |i| (&segment[..i], &segment[i + 1..]));
    if name.is_empty() || name.starts_with('@') && !name.contains('/') {
        return Selector::Invalid(format!("Invalid package name \"{segment}\""));
    }
    if split.is_some() && range.is_empty() {
        return Selector::Invalid(format!("Missing version range after \"{segment}\""));
    }
    let range = range
        .strip_prefix("npm:")
        .filter(|rest| selector_range(rest))
        .unwrap_or(range);
    if range.starts_with("npm:") {
        return Selector::Invalid(format!(
            "bun-wasm does not apply npm alias override selector \"{segment}\""
        ));
    }
    Selector::Target(name.into(), range.into())
}

fn selector_range(range: &str) -> bool {
    let bytes = range.as_bytes();
    query::parse(bytes, SlicedString::init(bytes, bytes)).is_ok_and(|group| !group.has_skipped())
}

fn intersects(selector: &str, declared: &str) -> bool {
    let (a, b) = (selector.as_bytes(), declared.as_bytes());
    let Ok(selector) = query::parse(a, SlicedString::init(a, a)) else {
        return false;
    };
    let Ok(declared) = query::parse(b, SlicedString::init(b, b)) else {
        return false;
    };
    !declared.has_skipped() && selector.intersects(a, &declared, b)
}

/// A `$name` value takes the version the root manifest declares for `name`.
fn override_spec(manifest: &Value, key: &str, spec: &str, field: Field) -> Option<String> {
    if spec.is_empty() {
        warn(&format!("Missing {} value", field.label()));
        return None;
    }
    if spec == "-" {
        warn(&format!("Removing \"{key}\" with \"-\" is not supported"));
        return None;
    }
    if spec.starts_with("patch:") {
        warn(&format!(
            "Bun currently does not support patched package \"{}\"",
            match field {
                Field::Overrides => "overrides",
                Field::Resolutions => "resolutions",
            }
        ));
        return None;
    }
    let Some(reference) = spec.strip_prefix('$') else {
        return Some(spec.into());
    };
    let declared = resolve::dependencies(manifest, false, true).remove(reference);
    if declared.is_none() {
        warn(&format!(
            "Could not resolve \"{spec}\": \"{reference}\" is not in dependencies"
        ));
    }
    declared.map(|(range, _, _)| range)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn ranged_rules_need_an_intersecting_declaration() {
        let rules = Overrides::parse(&json!({
            "dependencies": { "foo": "^2.0.0" },
            "overrides": {
                "no-lower-bound@^99999999999999999999": "0.5.0",
                "one-alternative@^1.0.0 || ^99999999999999999999": "0.5.0",
                "selector-fits@^1.0.0": "0.5.0",
                "flat": "$foo",
                "parent>child": "1.0.0",
                "parent": { ".": "3.0.0", "child": "1.0.0" },
            },
            "resolutions": { "**/flat": "9.9.9", "selector-fits@npm:^1.0.0": "9.9.9" },
        }));
        let applied = [
            ("no-lower-bound", "<2.0.0"),
            ("one-alternative", "^1.0.0"),
            ("selector-fits", "<2.0.0"),
            ("selector-fits", ">=2.0.0"),
            ("selector-fits", "latest"),
            ("flat", "latest"),
            ("flat", "npm:other@1"),
            ("parent", "*"),
            ("child", "*"),
        ]
        .map(|(name, declared)| rules.apply(name, declared));
        assert_eq!(
            applied,
            [
                None,
                None,
                Some("0.5.0"),
                None,
                None,
                Some("^2.0.0"),
                None,
                Some("3.0.0"),
                None
            ]
        );
        assert_eq!(
            rules.lock_value().unwrap(),
            json!({
                "flat": "^2.0.0",
                "no-lower-bound@^99999999999999999999": { ".": "0.5.0" },
                "one-alternative@^1.0.0 || ^99999999999999999999": { ".": "0.5.0" },
                "parent": "3.0.0",
                "selector-fits@^1.0.0": { ".": "0.5.0" },
            })
        );
    }

    #[test]
    fn selectors_follow_bun_syntax() {
        let target = |key: &str| match selector(key) {
            Selector::Target(name, range) => format!("{name}|{range}"),
            Selector::Scoped => "scoped".into(),
            Selector::Invalid(message) => message,
        };
        assert_eq!(
            [
                "@scope/pkg@^1",
                "**/@scope/pkg",
                "a/b",
                "a>b",
                "pkg@>=1",
                "@scope",
                "pkg@"
            ]
            .map(target),
            [
                "@scope/pkg|^1",
                "@scope/pkg|",
                "scoped",
                "scoped",
                "pkg|>=1",
                "Invalid package name \"@scope\"",
                "Missing version range after \"pkg@\"",
            ]
        );
    }
}
