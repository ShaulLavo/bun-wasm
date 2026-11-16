# Native checkpoint packing

Classification: original adapter. No upstream implementation is copied or adapted.

`scripts/ci-native-handoff.ts` packs the existing native target archive beside a
second lane that packs Cargo inputs and then sources. At most two compressors run
at once, each retaining the existing two-thread zstd recipe. Each archive owns its
file lists and Git inventory. Results enter the manifest in the original order.

Both lanes settle before shared scratch is removed, including when one fails.
Any archive failure prevents manifest and output publication. Archive roots,
compression options, digests, source/toolchain/sysroot identity, Git verification,
input selection, import behavior and final check qualification are unchanged.

The real handoff controls verify overlapping compressors, Cargo-before-source
ordering, active-sibling drain on failure, unchanged bytes and metadata, complete
identity checks and absence of published success after failure.
