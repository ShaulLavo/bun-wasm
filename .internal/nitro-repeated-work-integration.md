# Private Nitro integration handoff

Status: Approved, awaiting parent single-writer coordination. No active loader
hook is included in this unit.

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

After coordinated integration, add a real `State::prepare_javascript` control
and run the normal runtime/guest gates. Current tests prove the private source
adapter and helper, not this unmade loader edit or any guest rebuilt from it.
