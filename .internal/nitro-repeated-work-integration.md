# Private Nitro integration handoff

Status: Rejected for active integration after native and host allocation
controls on 2026-11-14. No active loader hook or ready PR is included.

The safe directory candidate replaces 50 failed `create_dir` attempts with
50 full stat records. Both paths still perform 51 metadata checks and 51
native directory-preparation calls. The native existing-directory control
measures 51 allocations and 816 requested bytes for the original calls,
versus 1,101 allocations and 84,666 requested bytes for the candidate.
Both return to zero live counted bytes. Peak live counted bytes rise from
16 to 988. This is transient allocator traffic, not RSS or an OOM diagnosis.

The real production `node_fs` promise wrappers and `fs_options` constructor,
executing the emitted private helper in Node, preserve all 51 copied files
but add 50 Stats records with 700 fields, 200 Date objects and one Map.
The two-version native schedule similarly grows from 944 to 91,502 requested
bytes. These controls exclude engine serialization, async intrinsic promise
allocation and any additional helper bookkeeping. No timing benefit is
established. The lower mkdir count therefore does not justify activation
for the memory goal.

The bounded reproducible controls and cleanup are in
`/work/reports/goals/safari-memory/nitro-directory-integration/RESULT.md`.
The previous actual B/JSC mutation, output and two-version controls remain
in `/work/reports/goals/safari-memory/nitro-classification-fix/RESULT.md`.
The private candidate and its realpath falsifier remain available for review;
they are not runtime behavior. The original hookup sketch below is retained
only to identify the rejected integration point.

The parent can add the following declaration beside the existing private
adapters in `crates/bunwasm-runtime/src/modules.rs`:

```rust
#[path = "nitro_repeated_work.rs"]
mod nitro_repeated_work;
```

At the pre-transpilation source boundary in `State::prepare_javascript`, after
the other adapters and before `self.transpiler.prepare_module`, add:

```rust
let adapted = nitro_repeated_work::adapt(&adapted, path);
```

This exact adapter function is compiled and exercised by
`scripts/fixtures/nitro-repeated-work-adapter.rs`. It recognizes only the
qualified Nitro 2.12.6 modern Rollup module path and original full source hash.
It depends only on the source bytes, so the existing source-content cache
revalidation is sufficient. It needs no binary-dependent cache exclusion,
engine capability, builtin registration or public API.

The adapter enables only validated destination-directory reuse. The original
classification realpath expression is preserved byte for byte. Do not replace
it with a fulfilled or in-flight promise cache without a separately reviewed
filesystem mutation invalidation contract. The test's ordered symlink
mutation is a required control for any future classification cache.

If a future candidate establishes net benefit, it must first pass real
`State::prepare_javascript`, loader/cache-hit and hot-source mutation controls,
execute the actual emitted helper, and provide feature-owned Runtime selection
for every source/helper fixture. Preserve other adapters, including any landed
MagicString hook. Current tests prove only the private source adapter and
helper, not this unmade loader edit or any guest rebuilt from it. Removing
the validation would retain stale settled filesystem answers; avoiding its
cost safely needs a separately reviewed contract, outside this unit's scope.
