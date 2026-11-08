### Inspection host hooks

`crates/bunwasm-runtime/src/js/inspect.js`, host integration around both formatters. Class **Host feature**. These are original bun-wasm additions around the Bun sources cited above, not another copied upstream file.

Read promise state/results, proxy targets, namespace brands, ordered keys, and remaining iterator entries through `internal` hooks. Use source-line lookup for error display. These hooks let an engine host expose information ordinary JavaScript cannot inspect reliably or without consuming an iterator. The QuickJS implementations are classified separately in the vendored-engine section.


The original stack parser adapter reads the engine and prepared-source lookup from `internal.native`, supplied by the bootstrap factory. Bind that object locally rather than reading an ambient `native` variable. Prepared browser frames still map through their generated filename without callee-column adjustment; ordinary JSC frames retain display-name mapping and callee columns. The source-only regression uses the retained 3cd/c276 Next dev failure stack and checks that error formatting preserves the original exception message.

The SpiderMonkey-specific parser uses the engine's native `name@file:line:column`
syntax. Only that engine stops formatted frames at the `async*` allocation-caller
boundary. Synchronous CommonJS wrapper frames keep their location but not their
synthetic name. Anonymous module bodies also keep a bare location.

SpiderMonkey locates constructor calls at `new`. After source mapping, the parser
advances the column only when the original source at that position starts with
`new` followed by whitespace. It does not shift ordinary calls, missing source,
or other engines' columns. This is an original host adapter, not copied upstream
code. The checked engine contracts are Mozilla `a5df22d986d4b626f771b4f8885241941601c35c`,
`js/public/Stack.h`, `js/src/vm/SavedStacks.cpp`, and `js/src/vm/AsyncFunction.cpp`.
The native stack retains async ancestry and error objects are never replaced.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| [`crates/bunwasm-runtime/src/js/inspect.js`, host hooks](#inspection-host-hooks) | Host feature | Expose inspection state and bind stack source-mapping hooks from the factory input. |

[Parent context](bun-patch-series.md).

[Ledger scope and pinned revisions](scope.md).
