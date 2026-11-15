# Rolldown binding errors

`crates/bunwasm-runtime/src/rolldown_errors.rs` is an original host adapter.
It adapts the generated native binding loader in the MIT-licensed published
`rolldown@1.2.16` package, from the Rolldown repository's `packages/rolldown`
directory. The adapted upstream path is `dist/shared/binding-BXYS21Tf.mjs`,
SHA-256 `87ce0808ad14e6d75ce2a7a38caa766da88f31569572b6966d19185e4df46cec`.
No upstream source is checked in.

The loader's `createLoadErrorChain` recreated every caught exception from its
message, losing the allocation or worker startup stack, exception class,
properties and original cause. The adapter returns an `AggregateError` holding
the original failures. The surrounding loader still throws its ordinary
binding-load error with this aggregate as its cause. Selection, fallback,
initialization, and success behavior are unchanged.

Only the exact published loader path and source digest qualify. Prepared source
reuse is safe because this adaptation depends only on that source. Unknown or
changed loaders remain untouched. The aggregate does not mutate original errors
or replace their causes. Source positions after the replaced function change.

`scripts/rolldown-errors.test.ts` compiles the production adapter, acquires the
published loader, executes its actual error-chain function and checks original
error identity, stack, causes, custom properties and non-Error values. It also
checks qualification and unchanged installed source. The runtime check owner
discovers it through `checks/runtime-rolldown-errors.json`.
