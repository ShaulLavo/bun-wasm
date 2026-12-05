//! The vendored Bun crates read return addresses through the frame-pointer register:
//! `bun_core::return_address`, which `bun_resolver`'s cached-file close calls, reads without a
//! check, and `bun_core::debug::StackIterator` walks the frame chain through checked reads.
//! Upstream Bun builds with `-Cforce-frame-pointers=yes`, so that register always holds the
//! current frame. A native build without it reads through whatever the register holds, which
//! crashed resolver unit tests at random.

/// The first return addresses the vendored frame walker finds from inside this frame.
#[inline(never)]
fn walked_return_addresses() -> Vec<usize> {
    let mut frames = bun_core::debug::StackIterator::init(bun_core::debug::frame_address());
    std::iter::from_fn(|| frames.next()).take(4).collect()
}

#[test]
fn native_builds_keep_the_frame_pointers_the_vendored_stack_reads_rely_on() {
    let caller =
        native_builds_keep_the_frame_pointers_the_vendored_stack_reads_rely_on as fn() as usize;
    let walked = walked_return_addresses();
    // The walk's first return address lands in this function, just after the call.
    assert!(
        walked
            .first()
            .is_some_and(|&pc| (caller..caller + 4096).contains(&pc)),
        "frame walk from a callee found {walked:x?}, not a return into {caller:#x}"
    );
}

/// The frame-pointer register inside a function that calls nothing. AArch64 keeps frames in
/// non-leaf functions by default but not in leaves, so only a leaf shows the flag is in force.
#[inline(never)]
fn leaf_frame() -> usize {
    bun_core::debug::frame_address()
}

#[test]
fn leaf_functions_set_up_their_own_frame() {
    let caller = bun_core::debug::frame_address();
    let leaf = std::hint::black_box(leaf_frame as fn() -> usize)();
    // Neither address is read through: with frame pointers the leaf's frame is its own, below
    // the caller's; without them the register still holds the caller's frame, or anything.
    assert_ne!(
        leaf, caller,
        "a leaf function kept its caller's frame register"
    );
    assert!(
        leaf < caller && caller - leaf < 4096,
        "leaf frame {leaf:#x} is not just below its caller's {caller:#x}"
    );
}
