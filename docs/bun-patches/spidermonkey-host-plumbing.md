# SpiderMonkey host integration provenance

Classification: Original adapter.

Upstream path and revision: none. These tests and the pending host adapters are
original bun-wasm code. They do not copy or modify Mozilla, Bun, Node, or WebKit
implementation code.

| Local paths | Purpose |
| --- | --- |
| `scripts/spidermonkey-host-plumbing.test.ts` | Tiny paired-module correctness tests through package preparation, the browser loader, and Node host registration. |
| `web/tests/fixtures/spidermonkey-tier-worker.ts` | Worker-only fixture that reports its own tier environment after real tiny-pair initialization. |
| `checks/quality-spidermonkey-host-plumbing.json` | One blocking quality owner for the source-only host checks. |
| `docs/spidermonkey-host-plumbing.md` | Selection, child environment, telemetry, and acceptance boundaries. |

The source-only pair comes from the existing original test generator
`tests/package/quickjs-plan-fixture.ts`, parameterized with `spidermonkey`. It is not
a Mozilla library, production guest, or acceptance artifact. Shared host-file
changes remain held until the normal publication contract review releases them.
