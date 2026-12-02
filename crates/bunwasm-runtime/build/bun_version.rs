//! Bun's package version from the vendored `package.json`, exported to the crate being built
//! as `BUNWASM_BUN_VERSION`. Shared by the runtime and JSC build scripts.
use std::path::Path;

/// Emits the rerun directive and `BUNWASM_BUN_VERSION`; unreadable metadata yields `0.0.0`.
pub fn emit(bun_dir: &Path) {
    let package_json = bun_dir.join("package.json");
    println!("cargo:rerun-if-changed={}", package_json.display());
    let version = std::fs::read_to_string(&package_json)
        .ok()
        .and_then(|text| package_version(&text))
        .unwrap_or_else(|| "0.0.0".to_owned());
    println!("cargo:rustc-env=BUNWASM_BUN_VERSION={version}");
}

/// The string after the first `"version"` key, without parsing the rest of the JSON.
pub fn package_version(text: &str) -> Option<String> {
    let start = text.find("\"version\"")?;
    let rest = &text[start + 9..];
    let open = rest.find('"')? + 1;
    let close = rest[open..].find('"')? + open;
    Some(rest[open..close].to_owned())
}
