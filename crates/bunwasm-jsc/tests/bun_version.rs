//! The Bun version reader shared by the runtime and JSC build scripts.
#[path = "../../bunwasm-runtime/build/bun_version.rs"]
#[allow(dead_code)]
mod bun_version;

use bun_version::package_version;

#[test]
fn reads_the_first_version_string() {
    let text =
        r#"{ "name": "bun", "version": "1.4.5", "dependencies": { "x": { "version": "9.9.9" } } }"#;
    assert_eq!(package_version(text).as_deref(), Some("1.4.5"));
}

#[test]
fn tolerates_whitespace_around_the_separator() {
    assert_eq!(
        package_version("{\"version\" :\n  \"1.4.5-canary.1\"}").as_deref(),
        Some("1.4.5-canary.1")
    );
}

#[test]
fn rejects_missing_or_unterminated_versions() {
    assert_eq!(package_version(r#"{ "name": "bun" }"#), None);
    assert_eq!(package_version(r#"{ "version": "1.4"#), None);
    assert_eq!(package_version(r#"{ "version" }"#), None);
}
