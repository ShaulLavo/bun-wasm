//! Declarative WebAssembly platform-distribution manifest for `bun-pm.wasm`.
//!
//! Keeps every package substitution, native-binding promotion, and temporary
//! runtime pin in one auditable table instead of scattering heuristics through
//! upstream `bun_install`.

use serde_json::{Map, Value};

/// Replaces a native npm package with its official WebAssembly package while
/// preserving the declared dependency name in `node_modules` and `package.json`.
pub struct PackageSubstitution {
    pub package: &'static str,
    pub replacement: &'static str,
    /// Optional major-version constraint (e.g. `Some(4)` matches `4.*`, `^4`, `~4`).
    pub major_filter: Option<u64>,
}

/// Promotes a package's `@<pkg>/binding-wasm32-wasi` binding into required
/// `dependencies` when upstream only lists native OS/CPU optional bindings.
pub struct NativeBindingPromotion {
    pub package: &'static str,
    pub wasm_binding: &'static str,
}

/// Exact dependency version pin for a known upstream wasm-binding compatibility bug.
pub struct DependencyVersionPin {
    pub package: &'static str,
    pub version: &'static str,
    pub dependency: &'static str,
    pub from_ranges: &'static [&'static str],
    pub pinned: &'static str,
    pub required_peers: &'static [(&'static str, &'static str)],
}

pub const PACKAGE_SUBSTITUTIONS: &[PackageSubstitution] = &[
    PackageSubstitution {
        package: "esbuild",
        replacement: "esbuild-wasm",
        major_filter: None,
    },
    PackageSubstitution {
        package: "lightningcss",
        replacement: "lightningcss-wasm",
        major_filter: None,
    },
    PackageSubstitution {
        package: "rollup",
        replacement: "@rollup/wasm-node",
        major_filter: Some(4),
    },
];

pub const NATIVE_BINDING_PROMOTIONS: &[NativeBindingPromotion] = &[
    NativeBindingPromotion {
        package: "rolldown",
        wasm_binding: "@rolldown/binding-wasm32-wasi",
    },
    NativeBindingPromotion {
        package: "oxc-parser",
        wasm_binding: "@oxc-parser/binding-wasm32-wasi",
    },
    NativeBindingPromotion {
        package: "oxc-transform",
        wasm_binding: "@oxc-transform/binding-wasm32-wasi",
    },
];

pub const DEPENDENCY_VERSION_PINS: &[DependencyVersionPin] = &[DependencyVersionPin {
    package: "@rolldown/binding-wasm32-wasi",
    version: "1.2.15",
    dependency: "@napi-rs/wasm-runtime",
    from_ranges: &["~1.2.5", "1.2.5"],
    pinned: "1.2.5",
    required_peers: &[
        ("@emnapi/core", "2.0.0-alpha.5"),
        ("@emnapi/runtime", "2.0.0-alpha.5"),
    ],
}];

fn matches_major_filter(resolved_version: &str, major: u64) -> bool {
    let trimmed = resolved_version.trim();
    if trimmed.is_empty() {
        return false;
    }
    let Some((major_str, rest)) = trimmed.split_once('.') else {
        return false;
    };
    if major_str.is_empty()
        || !major_str.bytes().all(|b| b.is_ascii_digit())
        || rest.is_empty()
        || rest.contains("||")
        || rest.bytes().any(|b| b.is_ascii_whitespace())
    {
        return false;
    }
    major_str.parse::<u64>().ok() == Some(major)
}

pub fn lookup_package_substitution(
    package_name: &str,
    version_literal: &str,
) -> Option<&'static str> {
    for entry in PACKAGE_SUBSTITUTIONS {
        if entry.package != package_name {
            continue;
        }
        if let Some(major) = entry.major_filter
            && !matches_major_filter(version_literal, major)
        {
            continue;
        }
        return Some(entry.replacement);
    }
    None
}

const NEXT_SWC_WASM_BACKEND: &str = "@next/swc-wasm-nodejs";

fn should_adapt_packument(package_name: &str) -> bool {
    package_name == "next"
        || NATIVE_BINDING_PROMOTIONS
            .iter()
            .any(|entry| entry.package == package_name)
        || DEPENDENCY_VERSION_PINS
            .iter()
            .any(|entry| entry.package == package_name)
}

/// Adds Next's official `@next/swc-wasm-nodejs` compiler to Next 15 and 16
/// metadata when all native optional `@next/swc-*` packages match Next's exact
/// version and no `@next/swc-wasm-nodejs` entry is already declared.
fn promote_next_swc(package_name: &str, version_key: &str, meta: &mut Map<String, Value>) -> bool {
    if package_name != "next" {
        return false;
    }
    let version = meta
        .get("version")
        .and_then(Value::as_str)
        .unwrap_or(version_key)
        .to_owned();
    if !version.starts_with("15.") && !version.starts_with("16.") {
        return false;
    }
    let already_declared = ["dependencies", "optionalDependencies"]
        .iter()
        .any(|field| {
            meta.get(*field)
                .and_then(Value::as_object)
                .is_some_and(|map| map.contains_key(NEXT_SWC_WASM_BACKEND))
        });
    if already_declared {
        return false;
    }
    let Some(optional) = meta.get("optionalDependencies").and_then(Value::as_object) else {
        return false;
    };
    let mut saw_native = false;
    for (dep_name, dep_ver) in optional {
        if !dep_name.starts_with("@next/swc-") || dep_name.starts_with("@next/swc-wasm-") {
            continue;
        }
        if dep_ver.as_str() != Some(version.as_str()) {
            return false;
        }
        saw_native = true;
    }
    if !saw_native {
        return false;
    }
    let deps = meta
        .entry("dependencies")
        .or_insert_with(|| Value::Object(Map::new()));
    let Some(deps_obj) = deps.as_object_mut() else {
        return false;
    };
    deps_obj.insert(NEXT_SWC_WASM_BACKEND.to_owned(), Value::String(version));
    true
}

fn promote_wasm_binding(
    package_name: &str,
    version_key: &str,
    meta: &mut Map<String, Value>,
) -> bool {
    let Some(promotion) = NATIVE_BINDING_PROMOTIONS
        .iter()
        .find(|entry| entry.package == package_name)
    else {
        return false;
    };
    let version = meta
        .get("version")
        .and_then(Value::as_str)
        .unwrap_or(version_key)
        .to_owned();
    let Some(optional) = meta.get("optionalDependencies").and_then(Value::as_object) else {
        return false;
    };
    let prefix = format!("@{package_name}/binding-");
    let wasm_prefix = format!("{prefix}wasm32-");
    let mut saw_native = false;
    for (dep_name, dep_ver) in optional {
        if !dep_name.starts_with(&prefix) || dep_name.starts_with(&wasm_prefix) {
            continue;
        }
        if dep_ver.as_str() != Some(version.as_str()) {
            return false;
        }
        saw_native = true;
    }
    if !saw_native {
        return false;
    }
    if let Some(opt_mut) = meta
        .get_mut("optionalDependencies")
        .and_then(Value::as_object_mut)
    {
        opt_mut.remove(promotion.wasm_binding);
    }
    let deps = meta
        .entry("dependencies")
        .or_insert_with(|| Value::Object(Map::new()));
    let Some(deps_obj) = deps.as_object_mut() else {
        return false;
    };
    deps_obj.insert(promotion.wasm_binding.to_owned(), Value::String(version));
    true
}

fn apply_version_pins(
    package_name: &str,
    version_key: &str,
    meta: &mut Map<String, Value>,
) -> bool {
    let mut changed = false;
    let version = meta
        .get("version")
        .and_then(Value::as_str)
        .unwrap_or(version_key)
        .to_owned();
    for pin in DEPENDENCY_VERSION_PINS {
        if pin.package != package_name || pin.version != version {
            continue;
        }
        let Some(deps) = meta.get_mut("dependencies").and_then(Value::as_object_mut) else {
            continue;
        };
        let peers_match = pin
            .required_peers
            .iter()
            .all(|(k, v)| deps.get(*k).and_then(Value::as_str) == Some(*v));
        if !peers_match {
            continue;
        }
        let current = deps.get(pin.dependency).and_then(Value::as_str);
        if current.is_some_and(|val| pin.from_ranges.contains(&val)) {
            deps.insert(
                pin.dependency.to_owned(),
                Value::String(pin.pinned.to_owned()),
            );
            changed = true;
        }
    }
    changed
}

const ROOT_PACKUMENT_FIELDS: [&str; 6] =
    ["error", "name", "modified", "dist-tags", "time", "versions"];

const VERSION_PACKUMENT_FIELDS: [&str; 17] = [
    "name",
    "version",
    "dist",
    "bin",
    "directories",
    "dependencies",
    "optionalDependencies",
    "devDependencies",
    "peerDependencies",
    "peerDependenciesMeta",
    "bundleDependencies",
    "bundledDependencies",
    "deprecated",
    "os",
    "cpu",
    "libc",
    "hasInstallScript",
];

const DIST_PACKUMENT_FIELDS: [&str; 5] = [
    "tarball",
    "integrity",
    "shasum",
    "fileCount",
    "unpackedSize",
];

fn retain_fields(map: &mut Map<String, Value>, allowed: &[&str]) -> bool {
    let before = map.len();
    map.retain(|key, _| allowed.contains(&key.as_str()));
    map.len() != before
}

fn has_lifecycle_script(meta: &Map<String, Value>) -> bool {
    let Some(scripts) = meta.get("scripts").and_then(Value::as_object) else {
        return false;
    };
    ["preinstall", "install", "postinstall"]
        .iter()
        .filter_map(|name| scripts.get(*name)?.as_str())
        .any(|cmd| !cmd.is_empty())
}

fn prune_version_fields(meta: &mut Map<String, Value>) -> bool {
    let mut changed = false;
    if !meta.get("hasInstallScript").is_some_and(Value::is_boolean) && has_lifecycle_script(meta) {
        meta.insert("hasInstallScript".to_owned(), Value::Bool(true));
        changed = true;
    }
    changed |= retain_fields(meta, &VERSION_PACKUMENT_FIELDS);
    if let Some(dist) = meta.get_mut("dist").and_then(Value::as_object_mut) {
        changed |= retain_fields(dist, &DIST_PACKUMENT_FIELDS);
    }
    if let Some(dirs) = meta.get_mut("directories").and_then(Value::as_object_mut) {
        changed |= retain_fields(dirs, &["bin"]);
    }
    changed
}

fn prune_unused_packument_fields(root: &mut Value) -> bool {
    let Some(obj) = root.as_object_mut() else {
        return false;
    };
    let mut changed = retain_fields(obj, &ROOT_PACKUMENT_FIELDS);
    let Some(versions) = obj.get_mut("versions").and_then(Value::as_object_mut) else {
        return changed;
    };
    for entry in versions.values_mut() {
        if let Some(meta) = entry.as_object_mut() {
            changed |= prune_version_fields(meta);
        }
    }
    changed
}

fn contains_embedded_npm_auth(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains(":_authtoken=")
        || lower.contains(":_auth=")
        || lower.contains(":_password=")
        || lower.contains(":username=")
        || lower.contains(":_username=")
}

fn value_contains_unsafe_text(value: &Value, secrets: &[&str]) -> bool {
    match value {
        Value::String(text) => {
            contains_embedded_npm_auth(text) || secrets.iter().any(|secret| text.contains(secret))
        }
        Value::Array(items) => items
            .iter()
            .any(|item| value_contains_unsafe_text(item, secrets)),
        Value::Object(map) => map.iter().any(|(key, item)| {
            contains_embedded_npm_auth(key)
                || secrets.iter().any(|secret| key.contains(secret))
                || value_contains_unsafe_text(item, secrets)
        }),
        _ => false,
    }
}

fn sanitize_dist_tarball(meta: &mut Map<String, Value>) -> Result<bool, ()> {
    let Some(dist) = meta.get_mut("dist").and_then(Value::as_object_mut) else {
        return Ok(false);
    };
    let Some(raw) = dist.get("tarball").and_then(Value::as_str) else {
        return Ok(false);
    };
    if contains_embedded_npm_auth(raw) {
        return Err(());
    }
    let Ok(mut parsed) = url::Url::parse(raw) else {
        return Ok(false);
    };
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(());
    }
    if parsed.username().is_empty() && parsed.password().is_none() {
        return Ok(false);
    }
    let _ = parsed.set_username("");
    let _ = parsed.set_password(None);
    dist.insert("tarball".to_owned(), Value::String(parsed.into()));
    Ok(true)
}

/// Dependency groups whose URL specifiers decide whether a registry release stays
/// eligible, and whether a Git commit fragment is allowed. Upstream never installs a
/// registry release's `devDependencies`, so a `#<commit>` pin there is fine, but
/// `bun pm view` prints them, so any other fragment, query or userinfo still drops
/// the release.
const DEP_URL_FIELDS: [(&str, bool); 4] = [
    ("dependencies", false),
    ("optionalDependencies", false),
    ("peerDependencies", false),
    ("devDependencies", true),
];

/// A Git object name: abbreviated or full SHA-1, or full SHA-256.
fn is_git_commit_fragment(fragment: &str) -> bool {
    (7..=64).contains(&fragment.len()) && fragment.bytes().all(|b| b.is_ascii_hexdigit())
}

fn unsupported_dependency_url(value: &str, allow_commit_fragment: bool) -> bool {
    if !value.starts_with("http://") && !value.starts_with("https://") {
        return false;
    }
    if contains_embedded_npm_auth(value) {
        return true;
    }
    let Ok(parsed) = url::Url::parse(value) else {
        return true;
    };
    !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed
            .fragment()
            .is_some_and(|fragment| !allow_commit_fragment || !is_git_commit_fragment(fragment))
}

fn validate_dependency_urls(meta: &Map<String, Value>) -> Result<(), ()> {
    for (field, allow_commit_fragment) in DEP_URL_FIELDS {
        let Some(map) = meta.get(field).and_then(Value::as_object) else {
            continue;
        };
        if map
            .values()
            .filter_map(Value::as_str)
            .any(|value| unsupported_dependency_url(value, allow_commit_fragment))
        {
            return Err(());
        }
    }
    Ok(())
}

fn collect_configured_secrets<'a>(token: &'a [u8], auth: &'a [u8], user: &'a [u8]) -> Vec<&'a str> {
    let mut secrets = Vec::new();
    for raw in [token, auth] {
        if let Ok(text) = core::str::from_utf8(raw)
            && !text.is_empty()
        {
            secrets.push(text);
        }
    }
    if let Ok(user_str) = core::str::from_utf8(user)
        && let Some((_, password)) = user_str.split_once(':')
        && !password.is_empty()
    {
        secrets.push(password);
    }
    secrets
}

pub fn adapt_packument_with_secrets(
    expected_name: &str,
    json_buffer: &[u8],
    secrets: &[&str],
) -> Result<Option<Vec<u8>>, ()> {
    let may_need_scan = should_adapt_packument(expected_name)
        || !secrets.is_empty()
        || json_buffer
            .iter()
            .any(|&b| matches!(b, b'@' | b'?' | b'\\' | b'='));
    if !may_need_scan {
        return Ok(None);
    }
    let Ok(mut root) = serde_json::from_slice::<Value>(json_buffer) else {
        return Ok(None);
    };
    let mut changed = prune_unused_packument_fields(&mut root);
    if value_contains_unsafe_text(&root, secrets) {
        return Err(());
    }
    let Some(versions) = root.get_mut("versions").and_then(Value::as_object_mut) else {
        return Ok(changed.then(|| serde_json::to_vec(&root).ok()).flatten());
    };
    let mut dropped_keys: Vec<String> = Vec::new();
    for (version_key, entry) in versions.iter_mut() {
        let Some(meta) = entry.as_object_mut() else {
            continue;
        };
        let valid_deps = validate_dependency_urls(meta).is_ok();
        let tarball_sanitized = valid_deps.then(|| sanitize_dist_tarball(meta));
        let Some(Ok(tarball_changed)) = tarball_sanitized else {
            dropped_keys.push(version_key.clone());
            changed = true;
            continue;
        };
        changed |= tarball_changed;
        if should_adapt_packument(expected_name) {
            changed |= apply_version_pins(expected_name, version_key, meta);
            changed |= promote_wasm_binding(expected_name, version_key, meta);
            changed |= promote_next_swc(expected_name, version_key, meta);
        }
    }
    for key in &dropped_keys {
        versions.remove(key);
    }
    if !dropped_keys.is_empty() && versions.is_empty() {
        return Err(());
    }
    if !changed {
        return Ok(None);
    }
    Ok(serde_json::to_vec(&root).ok())
}

#[cfg(test)]
pub fn adapt_packument_bytes(expected_name: &str, json_buffer: &[u8]) -> Option<Vec<u8>> {
    adapt_packument_with_secrets(expected_name, json_buffer, &[])
        .ok()
        .flatten()
}

#[unsafe(no_mangle)]
pub fn __bun_wasi_substitute_package(
    package_name: &[u8],
    version_literal: &[u8],
) -> Option<&'static str> {
    let name = core::str::from_utf8(package_name).ok()?;
    let literal = core::str::from_utf8(version_literal).ok()?;
    lookup_package_substitution(name, literal)
}

#[unsafe(no_mangle)]
pub fn __bun_wasi_adapt_packument_json(
    expected_name: &[u8],
    json_buffer: &[u8],
    scope_token: &[u8],
    scope_auth: &[u8],
    scope_user: &[u8],
) -> Result<Option<Vec<u8>>, ()> {
    let Ok(name) = core::str::from_utf8(expected_name) else {
        return Ok(None);
    };
    let secrets = collect_configured_secrets(scope_token, scope_auth, scope_user);
    adapt_packument_with_secrets(name, json_buffer, &secrets)
}

/// Returns Wasm companion `(name, version)` dependencies that an existing
/// lockfile package is missing (or still marks optional when promotion makes it
/// required), mirroring `promote_next_swc` and `promote_wasm_binding`.
pub fn lockfile_extra_dependencies(
    package_name: &str,
    version: &str,
    existing_deps: &[(&str, &str, bool)],
) -> Vec<(&'static str, String)> {
    let mut extras = Vec::new();
    if package_name == "next" && (version.starts_with("15.") || version.starts_with("16.")) {
        let already_declared = existing_deps
            .iter()
            .any(|(name, _, _)| *name == NEXT_SWC_WASM_BACKEND);
        if !already_declared
            && all_matching_native_optional(existing_deps, "@next/swc-", "@next/swc-wasm-", version)
        {
            extras.push((NEXT_SWC_WASM_BACKEND, version.to_owned()));
        }
    }
    if let Some(promotion) = NATIVE_BINDING_PROMOTIONS
        .iter()
        .find(|entry| entry.package == package_name)
    {
        let already_required = existing_deps
            .iter()
            .any(|(name, _, is_optional)| *name == promotion.wasm_binding && !*is_optional);
        let prefix = format!("@{package_name}/binding-");
        let wasm_prefix = format!("{prefix}wasm32-");
        if !already_required
            && all_matching_native_optional(existing_deps, &prefix, &wasm_prefix, version)
        {
            extras.push((promotion.wasm_binding, version.to_owned()));
        }
    }
    extras
}

fn all_matching_native_optional(
    existing_deps: &[(&str, &str, bool)],
    native_prefix: &str,
    wasm_prefix: &str,
    version: &str,
) -> bool {
    let mut saw_native = false;
    for &(dep_name, dep_ver, is_optional) in existing_deps {
        if !is_optional || !dep_name.starts_with(native_prefix) || dep_name.starts_with(wasm_prefix)
        {
            continue;
        }
        if dep_ver != version {
            return false;
        }
        saw_native = true;
    }
    saw_native
}

#[unsafe(no_mangle)]
pub fn __bun_wasi_lockfile_extra_dependencies(
    package_name: &[u8],
    version: &[u8],
    existing_deps: &[(&[u8], &[u8], bool)],
) -> Vec<(&'static str, String)> {
    let Ok(name) = core::str::from_utf8(package_name) else {
        return Vec::new();
    };
    let Ok(ver) = core::str::from_utf8(version) else {
        return Vec::new();
    };
    let mut decoded = Vec::with_capacity(existing_deps.len());
    for &(dep_name, dep_ver, is_optional) in existing_deps {
        if let (Ok(n), Ok(v)) = (
            core::str::from_utf8(dep_name),
            core::str::from_utf8(dep_ver),
        ) {
            decoded.push((n, v, is_optional));
        }
    }
    lockfile_extra_dependencies(name, ver, &decoded)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn substitutes_declared_wasm_packages() {
        assert_eq!(
            lookup_package_substitution("esbuild", ""),
            Some("esbuild-wasm")
        );
        assert_eq!(
            lookup_package_substitution("esbuild", "^0.25.0"),
            Some("esbuild-wasm")
        );
        assert_eq!(
            lookup_package_substitution("lightningcss", "1.30.0"),
            Some("lightningcss-wasm")
        );
        assert_eq!(
            lookup_package_substitution("rollup", "4.30.0"),
            Some("@rollup/wasm-node")
        );
        // Unresolved ranges and union ranges must not trigger major-filtered substitution before resolution.
        assert_eq!(lookup_package_substitution("rollup", ""), None);
        assert_eq!(lookup_package_substitution("rollup", "^4.30.0"), None);
        assert_eq!(lookup_package_substitution("rollup", "^4 || ^3"), None);
        assert_eq!(lookup_package_substitution("rollup", "^3 || ^4"), None);
        assert_eq!(lookup_package_substitution("rollup", "3.29.5"), None);
        assert_eq!(lookup_package_substitution("is-odd", "3.0.1"), None);
    }

    #[test]
    fn promotes_wasm_binding_for_rolldown_and_oxc() {
        let packument = json!({
            "name": "rolldown",
            "versions": {
                "1.0.0": {
                    "name": "rolldown",
                    "version": "1.0.0",
                    "optionalDependencies": {
                        "@rolldown/binding-linux-x64-gnu": "1.0.0",
                        "@rolldown/binding-wasm32-wasi": "1.0.0"
                    }
                }
            }
        });
        let raw = serde_json::to_vec(&packument).unwrap();
        let adapted = adapt_packument_bytes("rolldown", &raw).expect("packument adapted");
        let parsed: Value = serde_json::from_slice(&adapted).unwrap();
        assert_eq!(
            parsed["versions"]["1.0.0"]["dependencies"]["@rolldown/binding-wasm32-wasi"],
            "1.0.0"
        );
        assert!(
            parsed["versions"]["1.0.0"]["optionalDependencies"]
                .get("@rolldown/binding-wasm32-wasi")
                .is_none()
        );
    }

    #[test]
    fn pins_rolldown_napi_wasm_runtime_when_peers_match() {
        let packument = json!({
            "name": "@rolldown/binding-wasm32-wasi",
            "versions": {
                "1.2.15": {
                    "name": "@rolldown/binding-wasm32-wasi",
                    "version": "1.2.15",
                    "dependencies": {
                        "@napi-rs/wasm-runtime": "~1.2.5",
                        "@emnapi/core": "2.0.0-alpha.5",
                        "@emnapi/runtime": "2.0.0-alpha.5"
                    }
                }
            }
        });
        let raw = serde_json::to_vec(&packument).unwrap();
        let adapted =
            adapt_packument_bytes("@rolldown/binding-wasm32-wasi", &raw).expect("packument pinned");
        let parsed: Value = serde_json::from_slice(&adapted).unwrap();
        assert_eq!(
            parsed["versions"]["1.2.15"]["dependencies"]["@napi-rs/wasm-runtime"],
            "1.2.5"
        );
    }

    #[test]
    fn leaves_unlisted_packages_untouched() {
        let raw = br#"{"name":"is-odd","versions":{"3.0.1":{"name":"is-odd","version":"3.0.1"}}}"#;
        assert!(adapt_packument_bytes("is-odd", raw).is_none());
    }

    #[test]
    fn adds_matching_wasm_swc_for_next_15_and_16() {
        for version in ["15.5.6", "16.4.3"] {
            let packument = json!({
                "name": "next",
                "versions": {
                    version: {
                        "name": "next",
                        "version": version,
                        "dependencies": { "@next/env": version },
                        "optionalDependencies": {
                            "@next/swc-linux-x64-gnu": version,
                            "@next/swc-darwin-arm64": version
                        }
                    }
                }
            });
            let raw = serde_json::to_vec(&packument).unwrap();
            let adapted = adapt_packument_bytes("next", &raw).expect("next packument adapted");
            let parsed: Value = serde_json::from_slice(&adapted).unwrap();
            assert_eq!(
                parsed["versions"][version]["dependencies"]["@next/swc-wasm-nodejs"],
                version
            );
            // Idempotent when applied again.
            assert!(adapt_packument_bytes("next", &adapted).is_none());
        }
    }

    #[test]
    fn skips_unqualified_or_already_declared_next_swc() {
        let cases = [
            json!({
                "name": "next",
                "versions": {
                    "14.2.33": {
                        "name": "next",
                        "version": "14.2.33",
                        "optionalDependencies": { "@next/swc-linux-x64-gnu": "14.2.33" }
                    }
                }
            }),
            json!({
                "name": "next",
                "versions": {
                    "16.4.3": {
                        "name": "next",
                        "version": "16.4.3",
                        "optionalDependencies": { "@next/swc-linux-x64-gnu": "15.5.6" }
                    }
                }
            }),
            json!({
                "name": "next",
                "versions": {
                    "16.4.3": {
                        "name": "next",
                        "version": "16.4.3",
                        "optionalDependencies": {
                            "@next/swc-linux-x64-gnu": "16.4.3",
                            "@next/swc-wasm-nodejs": "16.4.3"
                        }
                    }
                }
            }),
        ];
        for case in cases {
            let raw = serde_json::to_vec(&case).unwrap();
            assert!(adapt_packument_bytes("next", &raw).is_none());
        }
    }

    #[test]
    fn lockfile_extra_dependencies_matches_next_and_native_bindings() {
        let next_deps = [
            ("@next/env", "16.4.3", false),
            ("@next/swc-linux-x64-gnu", "16.4.3", true),
            ("@next/swc-darwin-arm64", "16.4.3", true),
        ];
        assert_eq!(
            lockfile_extra_dependencies("next", "16.4.3", &next_deps),
            vec![("@next/swc-wasm-nodejs", "16.4.3".to_owned())]
        );
        let next_already = [
            ("@next/swc-linux-x64-gnu", "16.4.3", true),
            ("@next/swc-wasm-nodejs", "16.4.3", false),
        ];
        assert!(lockfile_extra_dependencies("next", "16.4.3", &next_already).is_empty());

        let rolldown_deps = [
            ("@rolldown/binding-linux-x64-gnu", "1.0.0", true),
            ("@rolldown/binding-wasm32-wasi", "1.0.0", true),
        ];
        assert_eq!(
            lockfile_extra_dependencies("rolldown", "1.0.0", &rolldown_deps),
            vec![("@rolldown/binding-wasm32-wasi", "1.0.0".to_owned())]
        );
        let rolldown_done = [
            ("@rolldown/binding-linux-x64-gnu", "1.0.0", true),
            ("@rolldown/binding-wasm32-wasi", "1.0.0", false),
        ];
        assert!(lockfile_extra_dependencies("rolldown", "1.0.0", &rolldown_done).is_empty());
    }

    #[test]
    fn omits_unsafe_unused_release_while_preserving_clean_versions() {
        let packument = json!({
            "name": "repro-dep",
            "dist-tags": { "latest": "2.0.0" },
            "versions": {
                "1.0.0": {
                    "name": "repro-dep",
                    "version": "1.0.0",
                    "dist": {
                        "tarball": "http://127.0.0.1/tarballs/repro-dep-1.0.0.tgz?download=1"
                    }
                },
                "2.0.0": {
                    "name": "repro-dep",
                    "version": "2.0.0",
                    "dist": {
                        "tarball": "http://127.0.0.1/tarballs/repro-dep-2.0.0.tgz"
                    }
                }
            }
        });
        let raw = serde_json::to_vec(&packument).unwrap();
        let adapted = adapt_packument_with_secrets("repro-dep", &raw, &[])
            .unwrap()
            .expect("unsafe 1.0.0 entry should be pruned");
        let text = String::from_utf8(adapted).unwrap();
        assert!(!text.contains("download=1"));
        let parsed: Value = serde_json::from_str(&text).unwrap();
        assert!(parsed["versions"].get("1.0.0").is_none());
        assert!(parsed["versions"].get("2.0.0").is_some());

        let only_unsafe = json!({
            "name": "only-bad",
            "versions": {
                "1.0.0": {
                    "name": "only-bad",
                    "version": "1.0.0",
                    "dist": {
                        "tarball": "http://127.0.0.1/tarballs/only-bad-1.0.0.tgz?token=secret"
                    }
                }
            }
        });
        let raw_bad = serde_json::to_vec(&only_unsafe).unwrap();
        assert!(adapt_packument_with_secrets("only-bad", &raw_bad, &[]).is_err());
    }

    fn acorn_import_attributes(dev_url: &str) -> Value {
        json!({
            "name": "acorn-import-attributes",
            "dist-tags": { "latest": "1.9.5" },
            "versions": {
                "1.9.5": {
                    "name": "acorn-import-attributes",
                    "version": "1.9.5",
                    "peerDependencies": { "acorn": "^8" },
                    "devDependencies": { "@babel/core": "^7.15.0", "test262": dev_url },
                    "dist": {
                        "tarball": "https://registry.npmjs.org/acorn-import-attributes/-/acorn-import-attributes-1.9.5.tgz"
                    }
                }
            }
        })
    }

    #[test]
    fn keeps_releases_whose_dev_dependencies_name_git_urls() {
        // acorn-import-attributes 1.9.2-1.9.5 (required by nitropack 2.x) pin
        // test262 to a GitHub commit in devDependencies. Registry installs never
        // read devDependencies, so those releases must stay resolvable.
        let git_ref = "https://github.com/tc39/test262#47ab262658cd97ae35c9a537808cac18fa4ab567";
        let packument = acorn_import_attributes(git_ref);
        let raw = serde_json::to_vec(&packument).unwrap();
        let effective = adapt_packument_with_secrets("acorn-import-attributes", &raw, &[])
            .expect("dev-only URLs must not reject the packument")
            .unwrap_or(raw);
        let parsed: Value = serde_json::from_slice(&effective).unwrap();
        let release = &parsed["versions"]["1.9.5"];
        assert_eq!(release["peerDependencies"]["acorn"], "^8");
        assert_eq!(release["devDependencies"]["test262"], git_ref);

        // The same URL in an installed dependency group still drops the release.
        let mut installed = packument.clone();
        installed["versions"]["1.9.5"]["dependencies"] =
            installed["versions"]["1.9.5"]["devDependencies"].clone();
        let raw_installed = serde_json::to_vec(&installed).unwrap();
        assert!(
            adapt_packument_with_secrets("acorn-import-attributes", &raw_installed, &[]).is_err()
        );
    }

    #[test]
    fn rejects_credentials_echoed_in_dev_dependencies() {
        // `bun pm view` prints the selected release, devDependencies included.
        for dev_url in [
            "https://packages.example/test262.tgz#fixture-secret",
            "https://packages.example/:_authToken=other/test262.tgz",
            "https://fixture-user:fixture-password@packages.example/test262.tgz",
            "https://packages.example/test262.tgz?token=fixture-password",
            "https://packages.example/callback#access_token=fixture-password&token_type=bearer",
            // Only a Git commit fragment is allowed, not other Git ref syntax.
            "https://github.com/tc39/test262#semver:^1.0.0",
        ] {
            let raw = serde_json::to_vec(&acorn_import_attributes(dev_url)).unwrap();
            assert!(
                adapt_packument_with_secrets("acorn-import-attributes", &raw, &["fixture-secret"])
                    .is_err(),
                "{dev_url}"
            );
        }
    }

    #[test]
    fn discards_unused_metadata_fields_before_secret_scan() {
        let benign = json!({
            "name": "desc-pkg",
            "description": "a sample package",
            "readme": "sample usage",
            "dist-tags": { "latest": "1.0.0" },
            "versions": {
                "1.0.0": {
                    "name": "desc-pkg",
                    "version": "1.0.0",
                    "description": "a sample fixture",
                    "scripts": { "postinstall": "echo sample" },
                    "dist": {
                        "tarball": "http://127.0.0.1/tarballs/desc-pkg-1.0.0.tgz",
                        "extraNote": "sample"
                    }
                }
            }
        });
        let raw = serde_json::to_vec(&benign).unwrap();
        let adapted = adapt_packument_with_secrets("desc-pkg", &raw, &["sample"])
            .expect("unused description must not trigger secret rejection")
            .expect("unused fields should be pruned");
        let parsed: Value = serde_json::from_slice(&adapted).unwrap();
        assert!(parsed.get("description").is_none());
        assert!(parsed.get("readme").is_none());
        assert!(parsed["versions"]["1.0.0"].get("description").is_none());
        assert!(parsed["versions"]["1.0.0"].get("scripts").is_none());
        assert_eq!(parsed["versions"]["1.0.0"]["hasInstallScript"], true);
        assert!(
            parsed["versions"]["1.0.0"]["dist"]
                .get("extraNote")
                .is_none()
        );

        let echoed_in_bin = json!({
            "name": "desc-pkg",
            "dist-tags": { "latest": "1.0.0" },
            "versions": {
                "1.0.0": {
                    "name": "desc-pkg",
                    "version": "1.0.0",
                    "bin": { "cli": "bin/sample" },
                    "dist": { "tarball": "http://127.0.0.1/tarballs/desc-pkg-1.0.0.tgz" }
                }
            }
        });
        let raw_echo = serde_json::to_vec(&echoed_in_bin).unwrap();
        assert!(adapt_packument_with_secrets("desc-pkg", &raw_echo, &["sample"]).is_err());
    }
}
