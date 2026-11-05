# SpiderMonkey Unicode RegExp source status

Status: Approved source work toward draft PR 455. Native acceptance needs a new
native generation.

## Lineage

- PR 455's head `7c53995bd` is an ancestor of this branch. The branch carries the
  integrated semantics and measurement source (`5952bf9bc`), U2 (`f71b42421`),
  the `space` alias (`16a7ab9b3`), a merge of current main (`61a86be37`), and
  quality repairs.
- U3 (`Final_Sigma`, commit `6dcc9318e` on `t3/spidermonkey-unicode-regex`) is
  held out. The design (addendum section 4.6) defers it to Engines G4 until an
  explicit coordinator release. Its parent is `16a7ab9b3`, so it cherry-picks
  cleanly when released; `native-profile.ts` keeps `U3 Final_Sigma` in
  `unsupported` until then.

Draft PR 455's bootstrap blocker (no-Intl irregexp rejecting `\p{ID_Start}` at
parse time) is fixed in source by the ICU4X subset in `5952bf9bc`: the WASI patch
selects `V8_INTL_SUPPORT` for irregexp and supplies the ICU names it uses.

## What this source adds

1. U2: the six `v`-mode emoji properties of strings, generated from Unicode
   emoji 18.0 data, through the existing `bunsm_ucd_property_ranges` entry
   point. No irregexp, patch or symbol-contract change.
2. The `space` alias of `White_Space`, found by running every pinned test262
   property-escape list through the real adapter lookup.
3. `WSpace` stays accepted. ECMA-262's alias table omits it and forbids other
   aliases, but tc39/ecma262#3286 tracks that as an oversight, no test262 test
   rejects it, and upstream irregexp with ICU, V8 and JSC accept it. QuickJS
   rejects it. A C++ control pins the choice; changing it is a one-line table
   edit if the coordinator prefers the current spec text.
4. Quality repairs on the PR lineage: rustfmt edition 2024 order in
   `properties.rs` and `bunwasm-host/src/main.rs`, a stale
   `./node-install-net.mjs` import that an earlier merge reintroduced over
   main's `.ts` rename, a `readonly` parameter passed to `Bun.spawnSync`
   (TS4104), hard-coded `/work/tmp` test roots that the CI temp guard rejects,
   and 13 exports that only their own files use (knip).

## What is proven, and how

Host and source controls only:

- Every U2 property's expanded strings match the input list's count and
  checksum. ICU4X 2.4.0 `Basic_Emoji` equals the emoji 18.0 input, so
  `RGI_Emoji` is built from one data version. Test262's Unicode 17.0 string
  lists equal Mozilla's pinned emoji 17.0 data, and the generated lists differ
  only by the 19 emoji 18.0 additions.
- All 3,491 positive test262 property-escape lookups resolve through the
  adapter, and all 105 expected syntax errors reject. 2,795 match exactly.
  Every other difference is a Unicode 18.0 assignment (648 lookups) or a
  Unicode 18.0 UCD change to an existing character (48 lookups: new case pairs
  for U+0277, U+027C, U+AB4B, U+AB4C; Arabic `Diacritic` additions;
  `Script_Extensions` of U+1CF5, U+1CF6, U+0B83). These are data deltas between
  test262's Unicode 17 lists and the selected Unicode 18 data, not bugs.

## What remains before PR 455 leaves draft

1. Independent review of this source.
2. N1: a fresh native library at Mozilla pin
   `a5df22d986d4b626f771b4f8885241941601c35c` in a new lane. Its
   `receipt/native-profile.json` must equal `nativeInputs()` at the reviewed
   commit. `check-build.ts`'s artifact-only mode is pinned to the attempt-3
   profile and rejects this source by design; the new generation uses the
   fresh-build path and needs its own pinned identities afterward.
3. N2: side link and import delta (no new core export, side at most
   14,000,000 bytes). The U2 data adds about 34 KB raw, not yet measured.
4. N3 in both tiers: the addendum's probe list plus `/^\p{RGI_Emoji}$/v` on a
   ZWJ family, keycap, flag and tag sequence, `\p{RGI_Emoji_Flag_Sequence}`
   with `/vi`, `\p{space}` and `\p{WSpace}`; rerun the G2 stack, rooting,
   interrupt and fatal controls on the new generation.
5. N4: hello in both tiers, then the G3 pass list (eval, modules, CommonJS,
   serve, spawn) and the semantics driver from
   `.internal/spidermonkey-g3-semantics.md`. Negative classic-script offsets
   remain a known contract gap.
6. PR CI on the public repository, then the PR description rewrite: its
   blocker text is stale.

N5 (the test262 VM run) is G4 evidence, not a PR 455 gate. The engine's own
case tables stay Unicode 17.0 while ICU4X data is 18.0; that split also exists
in Intl builds and is recorded, not fixed.

## Rerunning the controls

```sh
source env.sh
node spidermonkey/generate-emoji-sequences.ts --check --inputs DIR  # DIR holds the two emoji files
cargo test -p bunwasm-spidermonkey --lib --features unicode-controls glue
bun test scripts/spidermonkey-emoji-sequences.test.ts
```

The test262 lookup harness needs a pinned Mozilla tree. Its driver and results
are kept with the lane report, outside the repository.
