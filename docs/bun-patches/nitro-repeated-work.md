# Nitro destination directory work

## Classification and source

`crates/bunwasm-runtime/src/nitro_repeated_work.rs` is an inactive private
**Host feature** adapter for Nitro's MIT-licensed modern externals plugin.
The upstream revision is the published `nitropack@2.12.6` artifact, specifically
`dist/rollup/index.mjs`, containing the built `src/rollup/plugins/externals.ts`
implementation. Its full SHA-256 is
`4eeadbd64176685d33641e7b0c57df55235d7aed2c74321a727cb8b148f06f83`.
The published tarball SHA-256 is
`ef181a2502534dfc841c0820cbf30ac888ca08a1cad3dc3dcaa4868b96c5d082`.
The path must end in `/node_modules/nitropack/dist/rollup/index.mjs`.
Other source bytes, paths and already adapted modules remain unchanged.

The Rust qualification, TypeScript factory, generated `.inc` factory,
generator, compiled adapter wrapper and controls are original bun-wasm work.
The adapter copies two small upstream anchors to insert the factory and
replace the per-file directory creation call. No complete upstream module is
embedded in a runtime artifact. Tests acquire and hash the pinned tarball.

## Scope and observable changes

The helper owns one directory promise map in one modern externals `buildEnd`,
created after classification and package grouping. Its key is Nitro's exact
destination directory path, which already includes the output root and any
versioned package location. The map is discarded when that call ends. There
is no global filesystem or cross-build cache.

Every reuse first awaits the earlier creation and checks that the destination
currently resolves to a directory. A missing directory, file replacement,
symlink retarget or failed check calls the original recursive `mkdir` again.
Rejected creation promises are evicted. A caller that encounters a prior
rejection makes its own attempt. Actual errors propagate without wrapping.
The helper does not change source reads, `copyFile`, chmod, metadata writes,
package links, plugin hooks or their ordering. Directory validation adds a
stat call for each successful reuse. Concurrent external changes between the
last filesystem operation and copying retain the ordinary filesystem race.
Original line numbers remain unchanged; columns change on the two edited lines.

The original post-NFT `realpath` calls remain unchanged. A cache of fulfilled
canonical paths masks later symlink changes even within one `buildEnd`.
In-flight-only eviction is insufficient with the runtime's promise wrappers:
the synchronous filesystem operation runs before its returned promise is
observed, allowing a same-turn mutation before a second call. A classification
cache needs an additional invalidation contract and is excluded from this
adapter. No dependency source tree is assumed immutable.

## Integration and checks

There is deliberately no declaration or call in `modules.rs`. The parent
single writer's allocation controls rejected this candidate for activation.
The 51-to-1 mkdir reduction adds 50 full stat records through the existing
filesystem API. The native existing-directory control increases requested
allocation bytes from 816 to 84,666; the real host wrappers also add 200 Date
objects. A net benefit has not been established. This file does not claim
active behavior in a produced guest.

Run `bun scripts/generate-nitro-repeated-work.ts --check` to verify the generated
factory. `scripts/nitro-repeated-work.test.ts` compiles the actual Rust adapter,
qualifies the pinned source, and checks concurrent directory calls, failures,
same-turn removal, symlink retargeting, separate version/output paths and
scope lifetime. It also preserves a realpath mutation falsifier. Its blocking
check manifest belongs to the quality owner. Bounded actual Nitro build
controls are separate from these unit tests.
