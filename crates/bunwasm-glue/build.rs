//! Every crate that links the vendored Bun resolver links this one. Those crates read return
//! addresses through the frame-pointer register without a check (`bun_core::return_address`,
//! called when `bun_resolver` closes a cached file), as upstream Bun builds them with frame
//! pointers. `.cargo/config.toml` forces them on native x86_64 and aarch64 builds, but any
//! `RUSTFLAGS` or `CARGO_ENCODED_RUSTFLAGS`, even an empty one, replaces those flags, so a native
//! build that lost them stops here instead of faulting at random.

#[path = "build/frame_pointers.rs"]
mod frame_pointers;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=build/frame_pointers.rs");
    let arch = std::env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    if !matches!(arch.as_str(), "x86_64" | "aarch64") {
        return;
    }
    let flags = std::env::var("CARGO_ENCODED_RUSTFLAGS").unwrap_or_default();
    if frame_pointers::forces_frame_pointers(&flags) {
        return;
    }
    panic!(
        "native {arch} builds of the vendored Bun crates need -Cforce-frame-pointers=yes, as \
         upstream Bun builds them. RUSTFLAGS or CARGO_ENCODED_RUSTFLAGS replaced the flags in \
         .cargo/config.toml; unset them or add -Cforce-frame-pointers=yes."
    );
}
