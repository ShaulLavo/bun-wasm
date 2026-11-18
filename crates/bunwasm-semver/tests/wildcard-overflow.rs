use bun_semver::{SlicedString, Version, query};

#[test]
fn rejects_numeric_tokens_after_wildcards() {
    let cases: &[&[u8]] = &[
        b">=2.*.18446744073709551616+2",
        b"2.x.18446744073709551616 || *",
        b"* || 2.X.18446744073709551616",
        b">=2.*.10",
        b"*.2.3",
        b">=18446744073709551616",
        b"1 - 18446744073709551616",
    ];
    bunwasm_glue::init();
    let version = Version::parse_exact(SlicedString::init(b"2.0.0", b"2.0.0")).unwrap();
    for input in cases {
        let group = query::parse(input, SlicedString::init(input, input)).unwrap();
        assert!(!group.satisfies(version, input, b"2.0.0"), "{input:?}");
        assert!(group.has_skipped(), "{input:?}");
    }
}

#[test]
fn preserves_hyphen_wildcard_bounds_and_valid_empty_ranges() {
    let cases: &[(&[u8], bool, bool)] = &[
        (b"1.0.0 - 2.*.18446744073709551616", true, true),
        (b"2.*.18446744073709551616 - 3.0.0", true, true),
        (b"1.0.0 - 2.*.10", true, false),
        (b">=2.*", true, false),
        (b">*", false, false),
    ];
    bunwasm_glue::init();
    let version = Version::parse_exact(SlicedString::init(b"2.0.0", b"2.0.0")).unwrap();
    for (input, matches, skipped) in cases {
        let group = query::parse(input, SlicedString::init(input, input)).unwrap();
        assert_eq!(group.satisfies(version, input, b"2.0.0"), *matches, "{input:?}");
        assert_eq!(group.has_skipped(), *skipped, "{input:?}");
    }
}
