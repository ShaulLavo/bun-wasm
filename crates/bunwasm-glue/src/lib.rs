//! Symbols the vendored Bun crates import from Bun's C/C++ side.
//!
//! Most come from Bun itself: `bun_native.rs` is a copy of Bun's
//! `src/sema/standalone/native.rs`, its pure-Rust stand-in for the parser's
//! native dependencies (mimalloc, highway, simdutf, WTF dtoa/parseDouble),
//! written for its parser-only binary, with real base64 and zlib added. The rest (JSC helpers, link-time dispatch slots, BoringSSL entry
//! points the toolchain can reach but never calls) live in `extra`.
#![allow(non_snake_case, clippy::missing_safety_doc)]
#![feature(linkage)]

#[cfg(target_os = "wasi")]
extern crate bunwasm_crypto_sys;

mod bun_native;
mod bundler;
mod extra;
#[cfg(not(target_os = "wasi"))]
mod native_host;

pub use bun_native::set_stack_size;

/// Reference from a binary's `main` so the linker keeps this crate.
pub fn init() {
    // Bun's `StackCheck` refuses to recurse with 128 KiB or less left, so the
    // parser itself recurses through `parser_stack()` bytes.
    set_stack_size(parser_stack() + (128 << 10));
}

/// Shadow stack Bun's parser may use before it reports "Maximum call stack size
/// exceeded". Each nesting level costs at most about 2 bytes of the host's separate
/// wasm call stack per shadow byte, close to the engines' own guards, so it follows
/// their host-chosen budget, `BUN_WASM_STACK_KIB`, and QuickJS's 152 KiB default
/// (docs/stack-limits.md). A quarter more lets the engine's RangeError come first
/// when JavaScript recursion is already at its limit, as on native Bun. The whole
/// 8 MiB shadow stack would outlast a 512 KiB host stack and trap.
#[cfg(target_os = "wasi")]
fn parser_stack() -> usize {
    const MAX_KIB: usize = 7 * 1024;
    let kib = std::env::var("BUN_WASM_STACK_KIB")
        .ok()
        .and_then(|v| v.trim().parse::<usize>().ok());
    let budget = kib.filter(|&kib| kib > 0).unwrap_or(152).min(MAX_KIB) * 1024;
    budget + budget / 4
}

/// Native threads have one stack of at least 8 MiB.
#[cfg(not(target_os = "wasi"))]
fn parser_stack() -> usize {
    (7 << 20) - (128 << 10)
}
