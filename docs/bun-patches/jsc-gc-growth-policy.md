# Guest JSC collection growth policy

Classification: Original configuration adapter using upstream WebKit options.
No upstream implementation is copied or patched by this adapter.

The upstream is Bun's WebKit `3d3257150c40a1aabdc5f8b48d5b33d0413674cb`:

- `Source/JavaScriptCore/runtime/OptionsList.h` declares the growth factors.
- `Source/JavaScriptCore/heap/Heap.cpp` uses them in `proportionalHeapSize`
  and `updateAllocationLimits`. The live size used for the next allocation
  budget includes visited cells and reported extra memory.

`crates/bunwasm-jsc/cpp/helpers.cpp` configures the guest before creating its
first VM. Small, medium, large and mini heaps use a 1.10 growth factor. The
exponential branch has maximum increase 0.10. That branch is inactive below
16 GiB of reported RAM in this revision; configuring it preserves the same
growth policy if the selected branch changes.

The guest shares its memory allowance with the Rust core and native allocations.
The upstream small-heap factor of 2 allows substantially more dead guest memory
between collections. The tighter policy asks the existing allocation-pressure
collector to reclaim garbage sooner, including inside a long evaluation.
It adds no forced full collection at runtime boundaries and no heap cap.
`forceRAMSize` continues to use `BUN_WASM_MAX_MEMORY`; minimum heaps,
generational collection and the zero `gcMaxHeapSize` remain unchanged.

This configures the JSC compiled inside Wasm. It cannot configure or collect
the browser's outer native JSC heap. Browser pages have no supported host
full-collection API. Guest headroom improvements do not establish a fix for
native WebKit retention or Safari process loss.

`tests/fixtures/jsc-automatic-gc-headroom`, owned by its native JSC manifest,
keeps 128 MiB of live buffers and an object graph while discarding 1.5 GiB of
cyclic buffer garbage. It observes automatic reclamation, checks surviving
values, and bounds extra linear memory above the live-root footprint. The
allowance is two 10% live-set growth windows rounded to allocation chunks for
generational turnover, plus one chunk for allocator rounding and conservative
stack retention. For this workload that is five chunks, with one chunk of slack
beyond the two rounded growth windows. The untuned policy also automatically reclaims;
the test distinguishes growth and headroom.

Linear memory cannot shrink. Extra-memory snapshots alone miss pending garbage,
so they are diagnostic rather than the headroom assertion. The test calls no GC
and asserts no execution time.
