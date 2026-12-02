# Invalid-argument received-value text

`crates/bunwasm-runtime/src/js/received_value.ts`. Class **Port**. Adapted from Node `lib/internal/errors.js` `determineSpecificType` at the Node comparison revision v22.20.0 (`caa20e28dc1f21a97f7b2a7134973fd6435b65f0`). It writes the "Received ..." suffix of `ERR_INVALID_ARG_TYPE` messages.

The assert, util and events polyfills previously carried three copies of this function. They now load this module lazily on the error path and pass their own inspector for objects without a named constructor: assert and util inspect with `depth: -1`, events uses default inspection and falls back to `String(value)` when inspection throws. Util and events still print `-0` for negative zero before calling the shared function, consulting `Object.is` only for numbers so a guest-replaced `Object.is` never runs for other values; assert prints `0`, as native Bun does. The module requires nothing, so loading it cannot form a factory cycle. It truncates and searches strings with the `String.prototype.slice` and `indexOf` originals that `bootstrap.js` captures before user code runs, and the bootstrap polyfill loader caches factories in a null-prototype record rather than a `Map`, so user code that replaces those prototype methods cannot turn the lazy load or the formatting into a different exception.

`scripts/runtime-received-value.test.ts` evaluates the real assert, util and events factories with this module and pins the exact text for each value kind, string truncation and quoting, constructor getters, thrown getter identity, each inspector's options, inspector failure, each negative-zero policy, and that a replaced `Object.is` is never consulted for non-numbers. Through the real `bootstrap.js` (`scripts/fixtures/whole-bootstrap.ts`), it replaces `Map.prototype.has`, `get` and `set` and `String.prototype.slice` and `indexOf` after loading the three modules and still expects the exact `ERR_INVALID_ARG_TYPE` messages. `checks/web-runtime-received-value.json` registers it.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| `crates/bunwasm-runtime/src/js/received_value.ts` | Port | One shared copy of Node's received-value description with a caller-supplied object inspector. |
| `describeReceived` in `assert.ts`, `util.ts`, `events.ts` | Host feature | Local inspector and negative-zero policy around the shared description. |
| Null-prototype polyfill cache in `bootstrap.js` `requirePolyfill` | Host feature | Lazy polyfill loads do not call replaceable `Map.prototype` methods. |
| `scripts/runtime-received-value.test.ts`, `checks/web-runtime-received-value.json` | Host feature | Original output characterization over the real factories. |

[Ledger scope and pinned revisions](scope.md).
