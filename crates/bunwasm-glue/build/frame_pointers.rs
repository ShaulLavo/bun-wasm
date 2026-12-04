//! Whether rustc's codegen flags keep frame pointers, read from Cargo's
//! `CARGO_ENCODED_RUSTFLAGS` (flags separated by 0x1f).

/// The last `force-frame-pointers` codegen option wins, as in rustc. A bare option means yes;
/// `non-leaf` leaves leaf functions without a frame, so it does not count.
pub fn forces_frame_pointers(encoded: &str) -> bool {
    let mut flags = encoded.split('\x1f');
    let mut forced = false;
    while let Some(flag) = flags.next() {
        let option = match flag {
            "-C" | "--codegen" => flags.next().unwrap_or_default(),
            flag => flag
                .strip_prefix("-C")
                .or_else(|| flag.strip_prefix("--codegen="))
                .unwrap_or_default(),
        };
        let Some(rest) = option.strip_prefix("force-frame-pointers") else {
            continue;
        };
        forced = match rest.strip_prefix('=') {
            Some(value) => matches!(value, "yes" | "y" | "on" | "true" | "always"),
            None => rest.is_empty(),
        };
    }
    forced
}

#[cfg(test)]
mod tests {
    use super::forces_frame_pointers;

    #[test]
    fn reads_the_last_frame_pointer_codegen_option() {
        let cases = [
            ("", false),
            ("-Cforce-frame-pointers=yes", true),
            ("-C\x1fforce-frame-pointers=on", true),
            ("--codegen=force-frame-pointers", true),
            ("--codegen\x1fforce-frame-pointers=true", true),
            (
                "-Cforce-frame-pointers=yes\x1f-Cforce-frame-pointers=no",
                false,
            ),
            (
                "-Copt-level=3\x1f-Cforce-frame-pointers=y\x1f--cap-lints=warn",
                true,
            ),
            ("-Cforce-frame-pointers=always", true),
            ("-Cforce-frame-pointers=non-leaf", false),
            ("--cfg\x1fforce-frame-pointers=yes", false),
        ];
        for (flags, expected) in cases {
            assert_eq!(forces_frame_pointers(flags), expected, "{flags:?}");
        }
    }
}
