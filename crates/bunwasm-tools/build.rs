#[path = "../bunwasm-cli/max_memory.rs"]
mod max_memory;
#[path = "../bunwasm-cli/wasi_guest_build.rs"]
mod wasi_guest_build;

fn main() {
    wasi_guest_build::configure_wasi_guest("bun-tools", max_memory::MAX_MEMORY_BYTES);
}
