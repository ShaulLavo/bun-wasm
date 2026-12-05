use super::*;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

static NEXT_FIXTURE: AtomicU64 = AtomicU64::new(0);

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let id = NEXT_FIXTURE.fetch_add(1, Ordering::Relaxed);
        let path =
            std::env::temp_dir().join(format!("bun-wasm-resolve-{}-{id}", std::process::id()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn path(&self, relative: &str) -> String {
        self.0.join(relative).to_str().unwrap().to_owned()
    }

    fn write(&self, relative: &str, contents: &str) {
        let path = self.0.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, contents).unwrap();
    }

    fn file(&self, relative: &str) {
        self.write(relative, "export default 'fixture';\n");
    }

    fn resolves(&self, spec: &str, from: &str, expected: &str) {
        for kind in [Kind::Import, Kind::Require] {
            assert_eq!(
                Resolver::new().resolve(spec, &self.path(from), kind),
                Ok(Resolved::File(self.path(expected))),
                "{kind:?} {spec} from {from}"
            );
        }
    }

    fn rejects(&self, spec: &str, from: &str) {
        for kind in [Kind::Import, Kind::Require] {
            let result = Resolver::new().resolve(spec, &self.path(from), kind);
            assert!(result.is_err(), "{kind:?} {spec} from {from}: {result:?}");
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
fn package_patterns_use_suffix_specificity_in_either_key_order() {
    for keys in [
        r#""./feature/*":"./general/*.js","./feature/*.js":"./specific/*.js""#,
        r#""./feature/*.js":"./specific/*.js","./feature/*":"./general/*.js""#,
    ] {
        let fixture = Fixture::new();
        fixture.write(
            "node_modules/pattern-pkg/package.json",
            &format!(r#"{{"exports":{{{keys}}}}}"#),
        );
        fixture.file("node_modules/pattern-pkg/general/item.js.js");
        fixture.file("node_modules/pattern-pkg/specific/item.js");
        fixture.resolves(
            "pattern-pkg/feature/item.js",
            "index.ts",
            "node_modules/pattern-pkg/specific/item.js",
        );
        fixture.write(
            "package.json",
            &format!(
                r##"{{"imports":{{{}}}}}"##,
                keys.replace("./feature/", "#feature/")
            ),
        );
        fixture.file("general/item.js.js");
        fixture.file("specific/item.js");
        fixture.resolves("#feature/item.js", "index.ts", "specific/item.js");
    }
}

#[test]
fn package_patterns_preserve_exact_prefix_and_selected_target_priority() {
    let fixture = Fixture::new();
    fixture.write(
        "node_modules/p/package.json",
        r#"{"exports":{
        "./feature/*":"./general/*.js",
        "./feature/*.js":"./suffix/*.js",
        "./feature/deep/*":"./prefix/*.js",
        "./feature/exact.js":"./exact.js",
        "./feature/missing.js":"./missing.js"
    }}"#,
    );
    for path in [
        "general/exact.js.js",
        "suffix/exact.js",
        "exact.js",
        "prefix/item.js.js",
        "suffix/deep/item.js",
        "suffix/missing.js",
    ] {
        fixture.file(&format!("node_modules/p/{path}"));
    }
    fixture.resolves("p/feature/exact.js", "index.ts", "node_modules/p/exact.js");
    fixture.resolves(
        "p/feature/deep/item.js",
        "index.ts",
        "node_modules/p/prefix/item.js.js",
    );
    fixture.rejects("p/feature/missing.js", "index.ts");
    fixture.rejects("p/feature/absent.js", "index.ts");
}

#[test]
fn package_patterns_do_not_fall_back_after_more_specific_missing_or_null_targets() {
    let fixture = Fixture::new();
    fixture.write(
        "node_modules/p/package.json",
        r#"{"exports":{
        "./feature/*":"./general/*.js",
        "./feature/*.js":"./missing/*.js",
        "./feature/*.json":null
    }}"#,
    );
    fixture.file("node_modules/p/general/item.js.js");
    fixture.file("node_modules/p/general/item.json.js");
    fixture.rejects("p/feature/item.js", "index.ts");
    fixture.rejects("p/feature/item.json", "index.ts");
}

#[test]
fn package_lookup_stops_at_selected_nearest_package() {
    for manifest in [
        r#"{"exports":{".":"./index.js"}}"#,
        r#"{"exports":{"./extra":"./missing.js"}}"#,
        r#"{"exports":{".":"./missing.js","./extra":"./missing.js"}}"#,
        r#"{"exports":{".":null,"./extra":null}}"#,
    ] {
        let fixture = Fixture::new();
        fixture.write("app/node_modules/p/package.json", manifest);
        fixture.write(
            "node_modules/p/package.json",
            r#"{"exports":{".":"./index.js","./extra":"./extra.js"}}"#,
        );
        fixture.file("node_modules/p/index.js");
        fixture.file("node_modules/p/extra.js");
        fixture.rejects("p", "app/index.ts");
        fixture.rejects("p/extra", "app/index.ts");
    }
}

#[test]
fn legacy_package_lookup_keeps_bun_ancestor_fallback() {
    for manifest in [r#"{"main":"./missing.js"}"#, r#"{}"#, r#"{"exports":null}"#] {
        let fixture = Fixture::new();
        fixture.write("app/node_modules/p/package.json", manifest);
        fixture.write(
            "node_modules/p/package.json",
            r#"{"exports":{".":"./index.js","./extra":"./extra.js"}}"#,
        );
        fixture.file("node_modules/p/index.js");
        fixture.file("node_modules/p/extra.js");
        fixture.resolves("p", "app/index.ts", "node_modules/p/index.js");
        fixture.resolves("p/extra", "app/index.ts", "node_modules/p/extra.js");
    }
}

#[test]
fn package_lookup_skips_absent_packages_and_selects_nearest_success() {
    let fixture = Fixture::new();
    fixture.write(
        "node_modules/@scope/p/package.json",
        r#"{"exports":{".":"./index.js","./extra":"./extra.js"}}"#,
    );
    fixture.file("node_modules/@scope/p/index.js");
    fixture.file("node_modules/@scope/p/extra.js");
    fixture.resolves("@scope/p", "app/index.ts", "node_modules/@scope/p/index.js");
    fixture.resolves(
        "@scope/p/extra",
        "app/index.ts",
        "node_modules/@scope/p/extra.js",
    );
    fixture.write(
        "app/node_modules/@scope/p/package.json",
        r#"{"exports":{".":"./index.js","./extra":"./extra.js"}}"#,
    );
    fixture.file("app/node_modules/@scope/p/index.js");
    fixture.file("app/node_modules/@scope/p/extra.js");
    fixture.resolves(
        "@scope/p",
        "app/index.ts",
        "app/node_modules/@scope/p/index.js",
    );
    fixture.resolves(
        "@scope/p/extra",
        "app/index.ts",
        "app/node_modules/@scope/p/extra.js",
    );
}

#[test]
fn package_self_reference_failure_is_terminal() {
    for exports in [
        r#"{".":"./index.js"}"#,
        r#"{".":"./missing.js","./extra":"./missing.js"}"#,
        r#"{"bun":null,"default":"./index.js"}"#,
    ] {
        let fixture = Fixture::new();
        fixture.write(
            "app/package.json",
            &format!(r#"{{"name":"self-pkg","exports":{exports}}}"#),
        );
        fixture.file("app/index.js");
        fixture.write(
            "app/node_modules/self-pkg/package.json",
            r#"{"exports":{".":"./index.js","./extra":"./extra.js"}}"#,
        );
        fixture.file("app/node_modules/self-pkg/index.js");
        fixture.file("app/node_modules/self-pkg/extra.js");
        fixture.rejects("self-pkg/extra", "app/consumer.ts");
    }
}

#[test]
fn package_self_reference_success_and_unselected_scope() {
    let fixture = Fixture::new();
    fixture.write(
        "app/package.json",
        r#"{"name":"self-pkg","exports":"./own.js"}"#,
    );
    fixture.file("app/own.js");
    fixture.write(
        "app/node_modules/other/package.json",
        r#"{"main":"./index.js"}"#,
    );
    fixture.file("app/node_modules/other/index.js");
    fixture.resolves("self-pkg", "app/nested/index.ts", "app/own.js");
    fixture.resolves(
        "other",
        "app/nested/index.ts",
        "app/node_modules/other/index.js",
    );
}

fn target_fixture(target: &str) -> Fixture {
    let fixture = Fixture::new();
    fixture.write(
        "node_modules/p/package.json",
        &format!(r#"{{"exports":{target}}}"#),
    );
    fixture.write(
        "package.json",
        &format!(r##"{{"imports":{{"#target":{target}}}}}"##),
    );
    fixture.file("node_modules/p/fallback.js");
    fixture.file("fallback.js");
    fixture
}

#[test]
fn selected_null_and_invalid_conditions_are_terminal() {
    for target in [
        r#"{"bun":null,"node":null,"default":"./fallback.js"}"#,
        r#"{"node":null,"default":"./fallback.js"}"#,
        r#"{"bun":{"node":null,"default":"./fallback.js"},"default":"./fallback.js"}"#,
        r#"{"bun":42,"default":"./fallback.js"}"#,
        r#"{"bun":false,"default":"./fallback.js"}"#,
        r#"{"bun":[],"default":"./fallback.js"}"#,
        r#"{"bun":[42,null],"default":"./fallback.js"}"#,
    ] {
        let fixture = target_fixture(target);
        fixture.rejects("p", "index.ts");
        fixture.rejects("#target", "index.ts");
    }
}

#[test]
fn unmatched_conditions_and_array_fallbacks_are_preserved() {
    for target in [
        r#"{"browser":null,"default":"./fallback.js"}"#,
        r#"{"bun":{"browser":null},"default":"./fallback.js"}"#,
        r#"{"default":"./fallback.js","bun":null}"#,
        r#"[{"browser":"./missing.js"},"./fallback.js"]"#,
        r#"{"bun":[{"browser":null}],"default":"./fallback.js"}"#,
    ] {
        let fixture = target_fixture(target);
        fixture.resolves("p", "index.ts", "node_modules/p/fallback.js");
        fixture.resolves("#target", "index.ts", "fallback.js");
    }
    // Native Bun rejects non-string/null/matched-null array entries rather than falling through.
    for target in [
        r#"[null,"./fallback.js"]"#,
        r#"[42,"./fallback.js"]"#,
        r#"[true,"./fallback.js"]"#,
        r#"[{"bun":null},"./fallback.js"]"#,
    ] {
        let fixture = target_fixture(target);
        fixture.rejects("p", "index.ts");
        fixture.rejects("#target", "index.ts");
    }
}

#[test]
fn array_fallback_does_not_retry_a_missing_selected_file() {
    let fixture = target_fixture(r#"["./missing.js","./fallback.js"]"#);
    fixture.rejects("p", "index.ts");
    fixture.rejects("#target", "index.ts");
}

#[test]
fn import_and_require_conditions_keep_manifest_order() {
    let fixture = target_fixture(
        r#"{"import":"./import.js","require":"./require.js","default":"./fallback.js"}"#,
    );
    for path in [
        "import.js",
        "require.js",
        "node_modules/p/import.js",
        "node_modules/p/require.js",
    ] {
        fixture.file(path);
    }
    for (kind, path) in [(Kind::Import, "import.js"), (Kind::Require, "require.js")] {
        assert_eq!(
            Resolver::new().resolve("p", &fixture.path("index.ts"), kind),
            Ok(Resolved::File(
                fixture.path(&format!("node_modules/p/{path}"))
            ))
        );
        assert_eq!(
            Resolver::new().resolve("#target", &fixture.path("index.ts"), kind),
            Ok(Resolved::File(fixture.path(path)))
        );
    }
}

#[test]
fn invalid_targets_in_arrays_and_conditions_are_rejected() {
    for target in [
        r#"["../outside.js","./fallback.js"]"#,
        r#"["./nested/../fallback.js","./fallback.js"]"#,
        r#"["./node_modules/hidden.js","./fallback.js"]"#,
        r#"{"bun":"./nested/../fallback.js","default":"./fallback.js"}"#,
        r#"{"bun":"../outside.js","default":"./fallback.js"}"#,
    ] {
        let fixture = target_fixture(target);
        fixture.file("node_modules/outside.js");
        fixture.rejects("p", "index.ts");
        fixture.rejects("#target", "index.ts");
    }
}

#[test]
fn pattern_captures_flow_through_import_and_require_conditions() {
    let fixture = Fixture::new();
    let target = r#"{"bun":{"browser":null},"import":"./import-*.js","require":"./require-*.js"}"#;
    fixture.write(
        "node_modules/p/package.json",
        &format!(r#"{{"exports":{{"./feature/*":{target}}}}}"#),
    );
    fixture.write(
        "package.json",
        &format!(r##"{{"imports":{{"#feature/*":{target}}}}}"##),
    );
    for file in [
        "import-item.js",
        "require-item.js",
        "node_modules/p/import-item.js",
        "node_modules/p/require-item.js",
    ] {
        fixture.file(file);
    }
    for (kind, path) in [
        (Kind::Import, "import-item.js"),
        (Kind::Require, "require-item.js"),
    ] {
        assert_eq!(
            Resolver::new().resolve("p/feature/item", &fixture.path("index.ts"), kind),
            Ok(Resolved::File(
                fixture.path(&format!("node_modules/p/{path}"))
            ))
        );
        assert_eq!(
            Resolver::new().resolve("#feature/item", &fixture.path("index.ts"), kind),
            Ok(Resolved::File(fixture.path(path)))
        );
    }
}

#[test]
fn patterns_match_upstream_bun_star_rules_and_reject_empty_captures() {
    let fixture = Fixture::new();
    fixture.write(
        "node_modules/p/package.json",
        r#"{"exports":{
        "./feature/*b*":"./matched.js",
        "./feature/*":"./general/*.js",
        "./empty/*.js":"./empty/*.js"
    }}"#,
    );
    fixture.file("node_modules/p/matched.js");
    fixture.file("node_modules/p/general/axb*.js");
    fixture.file("node_modules/p/empty/.js");
    // Native Bun matches the `./feature/*b*` key for `p/feature/axb*`.
    fixture.resolves("p/feature/axb*", "index.ts", "node_modules/p/matched.js");
    fixture.rejects("p/empty/.js", "index.ts");
}

#[test]
fn selected_self_reference_root_failure_does_not_load_a_shadow_package() {
    for target in [r#""./missing.js""#, r#"{"bun":null,"default":"./own.js"}"#] {
        let fixture = Fixture::new();
        fixture.write(
            "app/package.json",
            &format!(r#"{{"name":"self-pkg","exports":{target}}}"#),
        );
        fixture.file("app/own.js");
        fixture.write(
            "app/node_modules/self-pkg/package.json",
            r#"{"exports":"./index.js"}"#,
        );
        fixture.file("app/node_modules/self-pkg/index.js");
        fixture.rejects("self-pkg", "app/index.ts");
    }
}

#[test]
fn imports_can_still_select_external_packages_and_builtins() {
    let fixture = Fixture::new();
    fixture.write(
        "package.json",
        r##"{"imports":{"#dep":"dep","#builtin":"node:fs"}}"##,
    );
    fixture.write(
        "node_modules/dep/package.json",
        r#"{"exports":"./index.js"}"#,
    );
    fixture.file("node_modules/dep/index.js");
    fixture.resolves("#dep", "index.ts", "node_modules/dep/index.js");
    for kind in [Kind::Import, Kind::Require] {
        assert_eq!(
            Resolver::new().resolve("#builtin", &fixture.path("index.ts"), kind),
            Ok(Resolved::Builtin("node:fs".to_owned()))
        );
    }
}

#[test]
fn invalid_pattern_captures_are_terminal_before_array_fallback() {
    let fixture = Fixture::new();
    let target = r#"["./*.js","./fallback.js"]"#;
    fixture.write(
        "node_modules/p/package.json",
        &format!(r#"{{"exports":{{"./feature/*":{target}}}}}"#),
    );
    fixture.write(
        "package.json",
        &format!(r##"{{"imports":{{"#feature/*":{target}}}}}"##),
    );
    fixture.file("node_modules/p/fallback.js");
    fixture.file("fallback.js");
    fixture.rejects("p/feature/../outside", "index.ts");
    fixture.rejects("#feature/../outside", "index.ts");
}

#[test]
fn null_exports_field_does_not_activate_package_exports_or_self_reference() {
    let fixture = Fixture::new();
    fixture.write("app/package.json", r#"{"name":"p","exports":null}"#);
    fixture.write(
        "app/node_modules/p/package.json",
        r#"{"exports":null,"main":"./own.js"}"#,
    );
    fixture.file("app/node_modules/p/own.js");
    fixture.resolves("p", "app/consumer.ts", "app/node_modules/p/own.js");
}

#[test]
fn missing_package_keeps_one_malformed_manifest_diagnostic() {
    let fixture = Fixture::new();
    fixture.write("app/node_modules/p/package.json", r#"{"exports":"#);
    for kind in [Kind::Import, Kind::Require] {
        let resolver = Resolver::new();
        assert!(
            resolver
                .resolve("p", &fixture.path("app/index.ts"), kind)
                .is_err()
        );
        let notes = resolver.notes();
        assert_eq!(notes.len(), 1);
        assert_eq!(
            notes[0].file,
            fixture.path("app/node_modules/p/package.json")
        );
    }
}

#[test]
fn custom_conditions_precede_builtin_defaults_for_exports_and_imports() {
    let fixture = Fixture::new();
    fixture.write(
        "node_modules/p/package.json",
        r#"{"exports":{"custom":"./custom.js","node":"./node.js","default":"./default.js"}}"#,
    );
    fixture.write(
        "package.json",
        r##"{"imports":{"#p":{"custom":"./custom.js","node":"./node.js","default":"./default.js"}}}"##,
    );
    for path in [
        "node_modules/p/custom.js",
        "node_modules/p/node.js",
        "node_modules/p/default.js",
        "custom.js",
        "node.js",
        "default.js",
    ] {
        fixture.file(path);
    }

    for kind in [Kind::Import, Kind::Require] {
        let resolver = Resolver::with_conditions(vec!["custom".to_owned()]);
        assert_eq!(
            resolver.resolve("p", &fixture.path("index.ts"), kind),
            Ok(Resolved::File(fixture.path("node_modules/p/custom.js")))
        );
        assert_eq!(
            resolver.resolve("#p", &fixture.path("index.ts"), kind),
            Ok(Resolved::File(fixture.path("custom.js")))
        );
    }

    for kind in [Kind::Import, Kind::Require] {
        assert_eq!(
            Resolver::new().resolve("p", &fixture.path("index.ts"), kind),
            Ok(Resolved::File(fixture.path("node_modules/p/node.js")))
        );
    }
}

#[test]
fn require_keeps_found_targets_and_retries_failures() {
    let fixture = Fixture::new();
    fixture.file("lib/a.js");
    let resolver = Resolver::new();
    let from = fixture.path("index.js");
    assert_eq!(
        resolver.resolve("./lib/a", &from, Kind::Require),
        Ok(Resolved::File(fixture.path("lib/a.js")))
    );
    assert!(resolver.resolve("./lib/b", &from, Kind::Require).is_err());

    // A change this process did not make keeps a found target, like Node's Module._pathCache;
    // a failure is probed again.
    fixture.file("lib/a.ts");
    fs::remove_file(fixture.path("lib/a.js")).unwrap();
    fixture.file("lib/b.js");
    assert_eq!(
        resolver.resolve("./lib/a", &from, Kind::Require),
        Ok(Resolved::File(fixture.path("lib/a.js")))
    );
    assert_eq!(
        resolver.resolve("./lib/b", &from, Kind::Require),
        Ok(Resolved::File(fixture.path("lib/b.js")))
    );
    // Imports resolve against the current files, and the key includes the importing directory.
    assert_eq!(
        resolver.resolve("./lib/a", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("lib/a.ts")))
    );
    assert_eq!(
        resolver.resolve("./a", &fixture.path("lib/index.js"), Kind::Require),
        Ok(Resolved::File(fixture.path("lib/a.ts")))
    );
    // A path change through the runtime's natives forgets every remembered target.
    resolver.forget_required();
    assert_eq!(
        resolver.resolve("./lib/a", &from, Kind::Require),
        Ok(Resolved::File(fixture.path("lib/a.ts")))
    );
}

#[test]
fn resolver_generation_moves_on_every_change_a_reused_import_could_miss() {
    let fixture = Fixture::new();
    fixture.file("a.js");
    let resolver = Resolver::new();
    let from = fixture.path("index.js");
    let mut seen = resolver.generation();
    let mut moved = |resolver: &Resolver| {
        let now = resolver.generation();
        let changed = now != seen;
        seen = now;
        changed
    };
    // Resolving, found or not, changes nothing.
    let _ = resolver.resolve("./a", &from, Kind::Import);
    let _ = resolver.resolve("./missing", &from, Kind::Import);
    assert!(!moved(&resolver));
    resolver.forget_required();
    assert!(moved(&resolver), "a path change");
    resolver.register_mock("./a", &from);
    assert!(moved(&resolver), "mock.module");
    resolver.register_object_module("virtual");
    assert!(moved(&resolver), "a plugin module");
    resolver.clear_object_modules();
    assert!(moved(&resolver), "Bun.plugin.clearAll");
}

#[test]
fn plugin_module_registration_overrides_a_remembered_imports_alias() {
    let fixture = Fixture::new();
    fixture.write("package.json", r##"{"imports":{"#alias":"virtual"}}"##);
    fixture.file("node_modules/virtual/index.js");
    let resolver = Resolver::new();
    let from = fixture.path("index.js");
    let file = Ok(Resolved::File(
        fixture.path("node_modules/virtual/index.js"),
    ));
    assert_eq!(resolver.resolve("#alias", &from, Kind::Require), file);
    let key = resolver.register_object_module("virtual");
    assert_eq!(
        resolver.resolve("#alias", &from, Kind::Require),
        Ok(Resolved::Builtin(key))
    );
    resolver.clear_object_modules();
    assert_eq!(resolver.resolve("#alias", &from, Kind::Require), file);
}

#[test]
fn mocked_file_replaces_every_specifier_that_resolves_to_it() {
    let fixture = Fixture::new();
    fixture.file("lib/dep.ts");
    fixture.file("other.ts");
    let resolver = Resolver::new();
    let from = fixture.path("index.ts");
    // A remembered require() target is mocked too.
    assert_eq!(
        resolver.resolve("./lib/dep", &from, Kind::Require),
        Ok(Resolved::File(fixture.path("lib/dep.ts")))
    );
    let first = resolver.register_mock("./lib/dep", &from);
    for (spec, kind) in [
        ("./lib/dep", Kind::Require),
        ("./lib/dep.ts", Kind::Import),
        ("./lib/dep", Kind::Import),
    ] {
        assert_eq!(
            resolver.resolve(spec, &from, kind),
            Ok(Resolved::Builtin(first.clone()))
        );
    }
    // A second mock through another spelling replaces the first everywhere.
    let second = resolver.register_mock("./lib/dep.ts", &from);
    assert_ne!(first, second);
    for (spec, kind) in [("./lib/dep", Kind::Require), ("./lib/dep", Kind::Import)] {
        assert_eq!(
            resolver.resolve(spec, &from, kind),
            Ok(Resolved::Builtin(second.clone()))
        );
    }
    assert_eq!(
        resolver.mock_target(&second),
        Some(fixture.path("lib/dep.ts"))
    );
    assert_eq!(
        resolver.resolve("./other", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("other.ts")))
    );
    resolver.clear_object_modules();
    assert_eq!(
        resolver.resolve("./lib/dep", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("lib/dep.ts")))
    );
}

#[test]
fn mocks_of_missing_files_and_builtins_use_their_normalized_names() {
    let fixture = Fixture::new();
    fixture.file("a/index.ts");
    fixture.file("b/index.ts");
    let resolver = Resolver::new();
    let in_a = fixture.path("a/index.ts");
    let in_b = fixture.path("b/index.ts");
    let missing = resolver.register_mock("./missing.ts", &in_a);
    assert_eq!(
        resolver.resolve("./missing.ts", &in_a, Kind::Import),
        Ok(Resolved::Builtin(missing.clone()))
    );
    assert_eq!(
        resolver.resolve("../a/missing.ts", &in_b, Kind::Require),
        Ok(Resolved::Builtin(missing))
    );
    assert!(
        resolver
            .resolve("./missing.ts", &in_b, Kind::Import)
            .is_err()
    );
    let url = format!("file://{}", fixture.path("a/missing.ts"));
    assert!(matches!(
        resolver.resolve(&url, &in_b, Kind::Import),
        Ok(Resolved::Builtin(_))
    ));
    let fs = resolver.register_mock("fs/promises", &in_a);
    assert_eq!(
        resolver.resolve("node:fs/promises", &in_b, Kind::Import),
        Ok(Resolved::Builtin(fs.clone()))
    );
    assert_eq!(
        resolver.resolve("fs/promises", &in_b, Kind::Import),
        Ok(Resolved::Builtin(fs.clone()))
    );
    // require() of a builtin keeps the real module, as in Bun.
    assert_eq!(
        resolver.resolve("fs/promises", &in_b, Kind::Require),
        Ok(Resolved::Builtin("node:fs/promises".to_owned()))
    );
    assert_eq!(
        resolver.mock_target(&fs),
        Some("node:fs/promises".to_owned())
    );
}

#[test]
fn package_mocks_replace_the_import_entry() {
    let fixture = Fixture::new();
    fixture.write(
        "node_modules/dual/package.json",
        r#"{"name":"dual","exports":{"import":"./esm.mjs","require":"./cjs.cjs"}}"#,
    );
    fixture.file("node_modules/dual/esm.mjs");
    fixture.file("node_modules/dual/cjs.cjs");
    let resolver = Resolver::new();
    let from = fixture.path("index.ts");
    let key = resolver.register_mock("dual", &from);
    assert_eq!(
        resolver.mock_target(&key),
        Some(fixture.path("node_modules/dual/esm.mjs"))
    );
    assert_eq!(
        resolver.resolve("dual", &from, Kind::Import),
        Ok(Resolved::Builtin(key))
    );
}

#[cfg(unix)]
#[test]
fn canonicalizes_isolated_store_symlinks_for_transitive_dependencies() {
    use std::os::unix::fs::symlink;

    let fixture = Fixture::new();
    fixture.write(
        "node_modules/.bun/is-odd@3.0.1/node_modules/is-odd/package.json",
        r#"{"name":"is-odd","main":"index.js"}"#,
    );
    fixture.write(
        "node_modules/.bun/is-odd@3.0.1/node_modules/is-odd/index.js",
        "module.exports = require('is-number');\n",
    );
    fixture.write(
        "node_modules/.bun/is-number@7.0.0/node_modules/is-number/package.json",
        r#"{"name":"is-number","main":"index.js"}"#,
    );
    fixture.write(
        "node_modules/.bun/is-number@7.0.0/node_modules/is-number/index.js",
        "module.exports = true;\n",
    );
    symlink(
        "../../is-number@7.0.0/node_modules/is-number",
        fixture.path("node_modules/.bun/is-odd@3.0.1/node_modules/is-number"),
    )
    .unwrap();
    symlink(
        ".bun/is-odd@3.0.1/node_modules/is-odd",
        fixture.path("node_modules/is-odd"),
    )
    .unwrap();
    fixture.file("index.ts");

    let canonical_odd = std::fs::canonicalize(
        fixture.path("node_modules/.bun/is-odd@3.0.1/node_modules/is-odd/index.js"),
    )
    .unwrap()
    .to_string_lossy()
    .into_owned();
    let canonical_num = std::fs::canonicalize(
        fixture.path("node_modules/.bun/is-number@7.0.0/node_modules/is-number/index.js"),
    )
    .unwrap()
    .to_string_lossy()
    .into_owned();

    let resolver = Resolver::new();
    let from = fixture.path("index.ts");
    for kind in [Kind::Require, Kind::Import] {
        let odd = resolver.resolve("is-odd", &from, kind).unwrap();
        assert_eq!(odd, Resolved::File(canonical_odd.clone()));
        assert_eq!(
            resolver.resolve("is-number", &canonical_odd, kind),
            Ok(Resolved::File(canonical_num.clone()))
        );
    }
    // Resolving directly from the symlinked entry path still locates sibling isolated deps.
    let symlink_entry = fixture.path("node_modules/is-odd/index.js");
    assert_eq!(
        resolver.resolve("is-number", &symlink_entry, Kind::Require),
        Ok(Resolved::File(canonical_num))
    );
}

#[test]
fn tsconfig_paths_and_base_url_resolve_aliases() {
    let fixture = Fixture::new();
    fixture.write(
        "tsconfig.json",
        r#"{
  "compilerOptions": {
    "baseUrl": "./src",
    "paths": {
      "@/*": ["./*"],
      "@multi/*": ["./missing/*", "./features/*"],
      "app-config": ["./config.ts"]
    }
  }
}"#,
    );
    fixture.file("src/utils/math.ts");
    fixture.file("src/features/widget.tsx");
    fixture.file("src/config.ts");
    fixture.file("src/base_only.ts");
    fixture.file("src/nested/entry.ts");

    fixture.resolves("@/utils/math", "src/nested/entry.ts", "src/utils/math.ts");
    fixture.resolves(
        "@multi/widget",
        "src/nested/entry.ts",
        "src/features/widget.tsx",
    );
    fixture.resolves("app-config", "src/nested/entry.ts", "src/config.ts");
    fixture.resolves("base_only", "src/nested/entry.ts", "src/base_only.ts");
}

#[test]
fn manifest_and_tsconfig_mutations_take_effect_after_forget_required() {
    let fixture = Fixture::new();
    fixture.write("package.json", r#"{"type":"commonjs"}"#);
    fixture.write("node_modules/p/package.json", r#"{"exports":"./v1.js"}"#);
    fixture.file("node_modules/p/v1.js");
    fixture.file("node_modules/p/v2.js");
    fixture.write(
        "tsconfig.json",
        r#"{"compilerOptions":{"paths":{"@alias/*":["./v1/*"]}}}"#,
    );
    fixture.file("v1/mod.ts");
    fixture.file("v2/mod.ts");
    fixture.file("index.ts");

    let resolver = Resolver::new();
    let from = fixture.path("index.ts");
    assert_eq!(resolver.package_type_is_module(&from), Some(false));
    assert_eq!(
        resolver.resolve("p", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("node_modules/p/v1.js")))
    );
    assert_eq!(
        resolver.resolve("@alias/mod", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("v1/mod.ts")))
    );

    // Mutate package.json ("type" and exports) and tsconfig.json paths, then invalidate.
    fixture.write("package.json", r#"{"type":"module"}"#);
    fixture.write("node_modules/p/package.json", r#"{"exports":"./v2.js"}"#);
    fixture.write(
        "tsconfig.json",
        r#"{"compilerOptions":{"paths":{"@alias/*":["./v2/*"]}}}"#,
    );
    resolver.forget_required();

    assert_eq!(resolver.package_type_is_module(&from), Some(true));
    assert_eq!(
        resolver.resolve("p", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("node_modules/p/v2.js")))
    );
    assert_eq!(
        resolver.resolve("p", &from, Kind::Require),
        Ok(Resolved::File(fixture.path("node_modules/p/v2.js")))
    );
    assert_eq!(
        resolver.resolve("@alias/mod", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("v2/mod.ts")))
    );
}

#[test]
fn external_filesystem_changes_are_visible_without_forget_required() {
    let fixture = Fixture::new();
    fixture.write("package.json", r#"{"type":"commonjs"}"#);
    fixture.file("sub/order.js");
    fixture.file("index.ts");

    let resolver = Resolver::new();
    let from = fixture.path("index.ts");

    assert!(resolver.resolve("added", &from, Kind::Import).is_err());
    assert!(resolver.resolve("added", &from, Kind::Require).is_err());
    assert_eq!(
        resolver.resolve("./sub/order", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("sub/order.js")))
    );
    assert_eq!(resolver.package_type_is_module(&from), Some(false));

    // Mutate disk without calling `forget_required()` (simulating external host writes).
    fixture.file("node_modules/added/index.js");
    fixture.file("sub/order.ts");
    fixture.write("package.json", r#"{"type":"module"}"#);

    assert_eq!(
        resolver.resolve("added", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("node_modules/added/index.js")))
    );
    assert_eq!(
        resolver.resolve("added", &from, Kind::Require),
        Ok(Resolved::File(fixture.path("node_modules/added/index.js")))
    );
    assert_eq!(
        resolver.resolve("./sub/order", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("sub/order.ts")))
    );
    assert_eq!(resolver.package_type_is_module(&from), Some(true));
}

#[test]
fn repeated_malformed_manifest_preserves_diagnostic_and_recovers() {
    let fixture = Fixture::new();
    fixture.write("node_modules/broken/package.json", "{");
    fixture.file("index.ts");

    let resolver = Resolver::new();
    let from = fixture.path("index.ts");

    for attempt in 0..2 {
        assert!(
            resolver.resolve("broken", &from, Kind::Import).is_err(),
            "attempt {attempt} should fail"
        );
        let notes = resolver.notes();
        assert_eq!(notes.len(), 1, "attempt {attempt} should emit one note");
        assert_eq!(notes[0].message, "Expected \"}\" but found end of file");
        assert!(notes[0].file.ends_with("/broken/package.json"));
    }

    fixture.write("node_modules/broken/package.json", r#"{"main":"./ok.js"}"#);
    fixture.file("node_modules/broken/ok.js");
    assert_eq!(
        resolver.resolve("broken", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("node_modules/broken/ok.js")))
    );
    assert!(resolver.notes().is_empty());
}

#[test]
fn root_directory_refresh_does_not_create_parent_cycle() {
    let resolver = Resolver::new();
    for from in ["/index.ts", "//app/index.ts", "///a//b/index.ts"] {
        for _ in 0..3 {
            assert!(
                resolver
                    .resolve("nonexistent-root-pkg-for-test", from, Kind::Import)
                    .is_err()
            );
            assert!(
                resolver
                    .resolve("#nonexistent-alias", from, Kind::Import)
                    .is_err()
            );
        }
    }
}

#[test]
fn unrelated_plugin_does_not_suppress_malformed_imports_diagnostic() {
    let fixture = Fixture::new();
    fixture.write("package.json", "{");
    fixture.file("index.ts");

    let resolver = Resolver::new();
    resolver.register_object_module("unrelated-virtual");
    let from = fixture.path("index.ts");

    assert!(resolver.resolve("#alias", &from, Kind::Import).is_err());
    let notes = resolver.notes();
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].message, "Expected \"}\" but found end of file");
    assert!(notes[0].file.ends_with("/package.json"));
}

#[test]
fn generation_wrap_around_past_u16_max_still_observes_new_sibling_files() {
    let fixture = Fixture::new();
    fixture.file("sub/order.js");
    fixture.file("index.ts");

    let resolver = Resolver::new();
    let from = fixture.path("index.ts");
    assert_eq!(
        resolver.resolve("./sub/order", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("sub/order.js")))
    );

    // Advance past u16::MAX so the legacy 16-bit DirEntry generation wraps back
    // to the exact same value it held on the first resolution.
    for _ in 0..(usize::from(u16::MAX) - 1) {
        resolver.forget_required();
    }
    fixture.file("sub/order.ts");

    assert_eq!(
        resolver.resolve("./sub/order", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("sub/order.ts")))
    );
}

#[test]
fn directory_delete_recreate_and_tsconfig_extends_stay_fresh() {
    let fixture = Fixture::new();
    fixture.write(
        "tsconfig.base.json",
        r#"{"compilerOptions":{"paths":{"@ext/*":["./v1/*"]}}}"#,
    );
    fixture.write("tsconfig.json", r#"{"extends":"./tsconfig.base.json"}"#);
    fixture.file("v1/item.ts");
    fixture.file("v2/item.ts");
    fixture.write("node_modules/reborn/package.json", r#"{"main":"./a.js"}"#);
    fixture.file("node_modules/reborn/a.js");
    fixture.file("index.ts");

    let resolver = Resolver::new();
    let from = fixture.path("index.ts");
    assert_eq!(
        resolver.resolve("@ext/item", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("v1/item.ts")))
    );
    assert_eq!(
        resolver.resolve("reborn", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("node_modules/reborn/a.js")))
    );

    fs::remove_dir_all(fixture.path("node_modules/reborn")).unwrap();
    assert!(resolver.resolve("reborn", &from, Kind::Import).is_err());

    fixture.write("node_modules/reborn/package.json", r#"{"main":"./b.js"}"#);
    fixture.file("node_modules/reborn/b.js");
    fixture.write(
        "tsconfig.base.json",
        r#"{"compilerOptions":{"paths":{"@ext/*":["./v2/*"]}}}"#,
    );
    assert_eq!(
        resolver.resolve("reborn", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("node_modules/reborn/b.js")))
    );
    assert_eq!(
        resolver.resolve("@ext/item", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("v2/item.ts")))
    );
}

#[test]
fn case_only_rename_and_file_to_directory_replacement_refresh_cleanly() {
    let fixture = Fixture::new();
    fixture.file("Case.ts");
    fixture.file("change");
    fixture.file("index.ts");

    let resolver = Resolver::new();
    let from = fixture.path("index.ts");

    assert_eq!(
        resolver.resolve("./Case.ts", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("Case.ts")))
    );
    assert!(
        resolver
            .resolve("./change/child.ts", &from, Kind::Import)
            .is_err()
    );

    fs::rename(fixture.path("Case.ts"), fixture.path("case.ts")).unwrap();
    fs::remove_file(fixture.path("change")).unwrap();
    fixture.file("change/child.ts");

    assert_eq!(
        resolver.resolve("./case.ts", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("case.ts")))
    );
    assert_eq!(
        resolver.resolve("./change/child.ts", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("change/child.ts")))
    );

    // Directory replaced back by a file and then back to a directory.
    fs::remove_dir_all(fixture.path("change")).unwrap();
    fixture.file("change");
    assert!(
        resolver
            .resolve("./change/child.ts", &from, Kind::Import)
            .is_err()
    );
    fs::remove_file(fixture.path("change")).unwrap();
    fixture.file("change/child.ts");
    assert_eq!(
        resolver.resolve("./change/child.ts", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("change/child.ts")))
    );
}

#[cfg(unix)]
#[test]
fn directory_symlink_retarget_and_replacement_refresh_cleanly() {
    use std::os::unix::fs::symlink;

    let fixture = Fixture::new();
    fixture.file("a/index.js");
    fixture.file("a/sub/leaf.js");
    fixture.file("b/index.js");
    fixture.file("b/sub/leaf.js");
    fixture.file("index.ts");
    symlink(fixture.path("a"), fixture.path("link")).unwrap();

    let resolver = Resolver::new();
    let from = fixture.path("index.ts");
    assert_eq!(
        resolver.resolve("./link/index.js", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("a/index.js")))
    );
    assert_eq!(
        resolver.resolve("./link/sub/leaf.js", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("a/sub/leaf.js")))
    );

    // Retarget symlink while leaving `a/` intact on disk.
    fs::remove_file(fixture.path("link")).unwrap();
    symlink(fixture.path("b"), fixture.path("link")).unwrap();
    assert_eq!(
        resolver.resolve("./link/index.js", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("b/index.js")))
    );
    assert_eq!(
        resolver.resolve("./link/sub/leaf.js", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("b/sub/leaf.js")))
    );

    // Replace symlink with a real directory at the same path.
    fs::remove_file(fixture.path("link")).unwrap();
    fixture.file("link/index.js");
    assert_eq!(
        resolver.resolve("./link/index.js", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("link/index.js")))
    );
}

#[test]
fn plugins_preserve_tsconfig_paths_precedence_over_package_imports() {
    let fixture = Fixture::new();
    fixture.write(
        "package.json",
        r##"{"imports":{"#alias":"node:path","#virt":"virtual","#only-virt":"virtual"}}"##,
    );
    fixture.write(
        "tsconfig.json",
        r##"{"compilerOptions":{"paths":{"#alias":["./alias.ts"],"#virt":["./virt.ts"]}}}"##,
    );
    fixture.file("alias.ts");
    fixture.file("virt.ts");
    fixture.file("index.ts");

    let resolver = Resolver::new();
    let from = fixture.path("index.ts");
    assert_eq!(
        resolver.resolve("#alias", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("alias.ts")))
    );
    assert_eq!(
        resolver.resolve("#virt", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("virt.ts")))
    );

    resolver.register_object_module("unrelated");
    let virt_key = resolver.register_object_module("virtual");
    let _mock_path = resolver.register_mock("node:path", &from);

    // tsconfig `paths` still wins over `package.json` `#imports` for both builtin and plugin targets.
    assert_eq!(
        resolver.resolve("#alias", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("alias.ts")))
    );
    assert_eq!(
        resolver.resolve("#virt", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("virt.ts")))
    );
    // An `#imports` alias without a matching tsconfig path still honors the plugin module.
    assert_eq!(
        resolver.resolve("#only-virt", &from, Kind::Import),
        Ok(Resolved::Builtin(virt_key))
    );
}

#[test]
fn tsconfig_base_url_and_esm_extension_order_match_plugin_imports() {
    // 1. `paths` target with only a `.node` file: ESM ignores `.node` and falls through
    //    to the `#imports` plugin override; require() matches `.node`.
    let paths_fixture = Fixture::new();
    paths_fixture.write(
        "package.json",
        r##"{"imports":{"#alias":"virtual-module"}}"##,
    );
    paths_fixture.write(
        "tsconfig.json",
        r##"{"compilerOptions":{"paths":{"#alias":["./candidate"]}}}"##,
    );
    paths_fixture.file("candidate.node");
    paths_fixture.file("index.ts");

    let resolver = Resolver::new();
    let from = paths_fixture.path("index.ts");
    let virt_key = resolver.register_object_module("virtual-module");
    assert_eq!(
        resolver.resolve("#alias", &from, Kind::Import),
        Ok(Resolved::Builtin(virt_key.clone()))
    );
    assert_eq!(
        resolver.resolve("#alias", &from, Kind::Require),
        Ok(Resolved::File(paths_fixture.path("candidate.node")))
    );

    // 2. `baseUrl` match precedes `#imports` even when the `#imports` target is a plugin.
    let base_fixture = Fixture::new();
    base_fixture.write(
        "package.json",
        r##"{"imports":{"#alias":"virtual-module"}}"##,
    );
    base_fixture.write(
        "tsconfig.json",
        r#"{"compilerOptions":{"baseUrl":"./src"}}"#,
    );
    base_fixture.file("src/#alias.ts");
    base_fixture.file("index.ts");

    let base_from = base_fixture.path("index.ts");
    assert_eq!(
        resolver.resolve("#alias", &base_from, Kind::Import),
        Ok(Resolved::File(base_fixture.path("src/#alias.ts")))
    );
    assert_eq!(
        resolver.resolve("#alias", &base_from, Kind::Require),
        Ok(Resolved::File(base_fixture.path("src/#alias.ts")))
    );
}

#[cfg(unix)]
#[test]
fn case_colliding_files_and_dirs_preserve_distinct_exact_entries() {
    let fixture = Fixture::new();
    fixture.file("Exact.ts");
    fixture.file("Pair.js");
    fixture.file("pair.js");
    fixture.file("Sub/a.js");
    fixture.file("sub/b.js");
    fixture.file("index.ts");

    let resolver = Resolver::new();
    let from = fixture.path("index.ts");

    assert_eq!(
        resolver.resolve("./Exact.ts", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("Exact.ts")))
    );
    #[cfg(not(target_os = "macos"))]
    {
        assert!(resolver.resolve("./exact.ts", &from, Kind::Import).is_err());
        assert!(resolver.resolve("./PAIR.js", &from, Kind::Import).is_err());
        assert!(resolver.resolve("./sub/a.js", &from, Kind::Import).is_err());
    }
    assert_eq!(
        resolver.resolve("./Pair.js", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("Pair.js")))
    );
    assert_eq!(
        resolver.resolve("./pair.js", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("pair.js")))
    );
    assert_eq!(
        resolver.resolve("./Pair", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("Pair.js")))
    );
    assert_eq!(
        resolver.resolve("./pair", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("pair.js")))
    );
    assert_eq!(
        resolver.resolve("./Sub/a.js", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("Sub/a.js")))
    );
    assert_eq!(
        resolver.resolve("./sub/b.js", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("sub/b.js")))
    );
}

#[test]
fn repeated_case_only_rename_returns_current_case() {
    let fixture = Fixture::new();
    fixture.file("Case.ts");
    fixture.file("index.ts");

    let resolver = Resolver::new();
    let from = fixture.path("index.ts");

    for round in 0..8 {
        let (expected, next) = if round % 2 == 0 {
            ("Case.ts", "case.ts")
        } else {
            ("case.ts", "Case.ts")
        };
        assert_eq!(
            resolver.resolve(&format!("./{expected}"), &from, Kind::Import),
            Ok(Resolved::File(fixture.path(expected)))
        );
        fs::rename(fixture.path(expected), fixture.path(next)).unwrap();
    }
}

#[cfg(unix)]
#[test]
fn external_symlink_target_kind_change_refreshes_with_unchanged_parent_dir() {
    use std::os::unix::fs::symlink;

    let fixture = Fixture::new();
    fixture.file("app/index.ts");
    fixture.file("other/target.js");
    symlink("../other/target.js", fixture.path("app/item.js")).unwrap();

    let resolver = Resolver::new();
    let from = fixture.path("app/index.ts");
    assert_eq!(
        resolver.resolve("./item.js", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("other/target.js")))
    );

    // Replace the symlink target in a separate directory without modifying `app/`
    // or calling `forget_required()`.
    fs::remove_file(fixture.path("other/target.js")).unwrap();
    fixture.file("other/target.js/index.js");
    assert_eq!(
        resolver.resolve("./item.js", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("other/target.js/index.js")))
    );

    fs::remove_dir_all(fixture.path("other/target.js")).unwrap();
    fixture.file("other/target.js");
    assert_eq!(
        resolver.resolve("./item.js", &from, Kind::Import),
        Ok(Resolved::File(fixture.path("other/target.js")))
    );
}

#[test]
fn concurrent_resolver_init_and_lookups_are_synchronized() {
    let fixture = Fixture::new();
    fixture.file("index.ts");
    fixture.file("target.ts");
    let from = fixture.path("index.ts");
    let expected = fixture.path("target.ts");

    let handles: Vec<_> = (0..8)
        .map(|_| {
            let from = from.clone();
            let expected = expected.clone();
            std::thread::spawn(move || {
                let resolver = Resolver::new();
                assert_eq!(
                    resolver.resolve("./target", &from, Kind::Import),
                    Ok(Resolved::File(expected))
                );
            })
        })
        .collect();
    for handle in handles {
        handle.join().unwrap();
    }
}

#[test]
fn a_module_behind_a_link_to_a_name_that_is_not_utf8_resolves_to_nothing_else() {
    use std::os::unix::ffi::OsStrExt;
    let fixture = Fixture::new();
    let raw = std::ffi::OsStr::from_bytes(b"raw\xff.cjs");
    fs::write(fixture.0.join(raw), "module.exports = 'raw';\n").unwrap();
    // Decoding the raw name gives this one, a different file.
    fixture.write("raw\u{FFFD}.cjs", "module.exports = 'replacement';\n");
    std::os::unix::fs::symlink(raw, fixture.0.join("live.cjs")).unwrap();
    // Its canonical path has no module-path spelling, so it is not found.
    fixture.rejects("./live.cjs", "index.js");
    fixture.resolves("./raw\u{FFFD}.cjs", "index.js", "raw\u{FFFD}.cjs");
}
