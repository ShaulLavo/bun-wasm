# Deploy the owner's sandbox

The existing Cloudflare Worker `bun-wasm` serves the sandbox at
https://bun.waffleos.dev/ and the terminal playground at `/playground/`.
Deploy merged main whenever a framework template lands, even when that framework
does not run successfully yet.

Use a clean checkout of current `origin/main`. From the repository root:

```sh
source env.sh
bun scripts/ci-install.ts --frozen-lockfile --ignore-scripts
(cd web && bun ../scripts/ci-install.ts --frozen-lockfile)
(cd sandbox && bun ../scripts/ci-install.ts --frozen-lockfile)
(cd site && bun ../scripts/ci-install.ts --frozen-lockfile)
```

Prepare the Browser, QuickJS, JSC, tools and package-manager guests using the
commands in [development](development.md). The package manager comes from
`scripts/build-bun-pm.sh`, which writes `dist/bun-pm.wasm` and its receipt
`dist/bun-pm.wasm.build.json`; the preflight refuses to run without that receipt.
Each guest needs its adjacent build receipt and any engine side modules. Existing
qualified guests can be selected with absolute `BUN_BROWSER_WASM`, `BUN_WASM`,
`JSC_WASM`, `BUN_TOOLS_WASM` and `BUN_PM_WASM` paths. The
[site preflight](guest-build-receipts.md#site-publication-builds) rejects stale
embedded runtime files.

`site/build.ts` also requires `SHARED_QUICKJS_PROGRAM` and `SHARED_JSC_PROGRAM`, the
shared-group programs that worker templates use. Build them in a subshell against a
private shared-PIC sysroot: `BUN_WASM_SYSROOT` and `BUN_WASM_SHARED_SYSROOT` must name
the same directory, and shared JSC needs its own `JSC_BUILD_DIR`, separate from the
split JSC build. With `S` a scratch directory under `/work/tmp`:

```sh
(
  export BUN_WASM_SHARED_SYSROOT="$S/sysroot-shared" BUN_WASM_SYSROOT="$S/sysroot-shared"
  export CARGO_TARGET_DIR="$S/target-shared"
  source env.sh
  bun scripts/build-wasi-sysroot.ts --shared-pic
  bun scripts/build-native-profile.ts shared-group "$S/group-quickjs" quickjs
  export JSC_PROFILE=shared-group JSC_BUILD_DIR="$S/jsc-shared"
  bash scripts/build-jsc.sh
  bun scripts/build-native-profile.ts shared-group "$S/group-jsc" jsc
)
export SHARED_QUICKJS_PROGRAM="$S/group-quickjs/program"
export SHARED_JSC_PROGRAM="$S/group-jsc/program-jsc"
```

QuickJS lands in `OUT/program` and JSC in `OUT/program-jsc`.

Run the preflight before the build:

```sh
bun scripts/site-guest-preflight.ts
bun test web/tests/sandbox-template.test.ts
(cd site && bun run build && bun run wrangler deploy --dry-run)
```

With Cloudflare authentication available to the pinned Wrangler, publish:

```sh
(cd site && bun run deploy)
```

This command builds both apps and the pinned shell guests, then runs `site/deploy.ts`.
That script records the version each Worker is serving and uploads this build as a new
version of each. It moves the preview Worker's traffic to its new version and waits
until a preview host answers exactly as this build would: the service worker, the
relay, the framed bootstrap and the top-level refusal. Only then does it move the site
Worker's traffic and wait for the ordinary live URLs to match the local build,
including both template catalogs and engine manifests as well as the page and worker
files. If any step fails, it moves both Workers back to the recorded versions and
exits non-zero. Run builds through the execution host's normal build scheduler.

The sandbox picker and template payload build use
`sandbox/src/template-catalog.ts`, which includes every entry from
`web/src/playground/project-templates.ts`. Adding a shared template therefore adds
it to both apps on the next deployment. The template tests check inclusion and
that each entry exports a valid project with its initial editor file.

After publishing, inspect `/deployment.json` for the source commit, installed
Waffle version and picker entries. Open every template with
`/?template=<id>&engine=browser` and record project opening separately from dev
server startup and preview rendering. Framework failures do not remove entries
or block publishing the sandbox.

Then run the iPhone smoke's three cells against the live site in Chrome for Testing:

```sh
bun scripts/chrome-live-smoke.ts --output=/work/tmp/bun-wasm-chrome-live
```

It reads `/deployment.json`, checks the root sandbox at `/`, writes each cell's log and
`result.json`, and exits 0 only when the root check passes and startup, install, dev,
render, click and cleanup pass in every cell. Hot reload,
build and preview are recorded but not judged. `--base-url` checks another origin.
Previews run on their own origins, so the smoke reads and clicks them through
Playwright's frame access, and opens a cell's preview in the IDE's
`preview-frame.html` wrapper because preview hosts refuse top-level tabs. Point
`GOALS_CHROME_EXECUTABLE` at Chrome for Testing when the machine has no
`/opt/google/chrome`, and give the heavy runner `--net host` so the job reaches the site.

Run the same three cells on iPhone Safari (simulator C4D2) with
`scripts/iphone-smoke.ts --base-url=https://bun.waffleos.dev/`, as
[the iPhone smoke guide](development/iphone-smoke.md#check-the-deployed-site)
describes. It drives the real site through the bound `agent-device` command, with
no Mac wrapper. The runner checks the FIFO ticket before every native command and
owns navigation, taps and the Safari finish state.
To check another template by hand on C4D2, open its URL with the bound
`agent-device` command, `open com.apple.mobilesafari '<url>'`. Don't type URLs
into Safari's address bar with `fill` or `type`. On 2026-12-03 `fill` failed there twice
with `TEXT_INPUT_NOT_FOCUSED` while a fresh snapshot showed the field focused.
A hand check follows the same
[C4D2 finish procedure](development/iphone-smoke.md#read-the-result-and-finish-cleanup):
close only the tab you opened and finish in the ordinary tab group.

Program WASM files under `programs/` (the bash-web shell and env guests and Waffle's
base programs) ship with `.br` and `.gz` twins. The Worker (`site/worker.ts`) and
`web/serve.ts` pick one by `Accept-Encoding` and send it with a native
`Content-Encoding`, so the browser downloads the smaller file at the ordinary URL.

The Bun guests (`bun.wasm`, `quickjs.wasm`, `bun-jsc.wasm`, `jsc-engine.wasm`,
`bun-browser.wasm`, `bun-tools.wasm`, `bun-pm.wasm` and the shared-group pairs) ship only their twins:
`jsc-engine.wasm` is 34 MB raw, over Cloudflare's 25 MiB asset limit. The page fetches the
logical `.wasm` URL, which the Worker answers the same way, so the browser decodes Brotli
natively (Safari has no Brotli `DecompressionStream`). On a host without negotiation that URL
is missing and the page falls back to the `.gz` twin, which it decompresses itself.
`site/build.ts` compresses the twins at Brotli quality 11, which takes about 45 s for all guests
at once; other builds default to quality 5 (`BUN_WASM_BROTLI_QUALITY` overrides it).

To inspect the current deployment or restore a previous version:

```sh
(cd site && bun run wrangler deployments list)
(cd site && bun run wrangler rollback <previous-version-id>)
(cd site && bun run wrangler deployments list --config wrangler.preview.jsonc)
(cd site && bun run wrangler rollback <previous-version-id> --config wrangler.preview.jsonc)
```

`site/deploy.ts` prints both recorded versions before it deploys. Roll the two Workers back
together when a release changed the preview protocol.

Routes and custom domains are not versioned, and a rollback does not restore them, so
`bun run deploy` never changes them. Change them on their own, then check both hosts:

```sh
(cd site && bun run wrangler triggers deploy)
(cd site && bun run wrangler triggers deploy --config wrangler.preview.jsonc)
```

A Worker's first deploy, which creates it and its routes, is
`(cd site && bun run wrangler deploy)`, with `--config wrangler.preview.jsonc` for the
preview Worker.

## Preview origins

Each running dev server gets its own origin, `https://<id>-<port>-pv.waffleos.dev/`
([preview origins](preview-origins.md)). The site sets `BUN_WASM_PREVIEW_ORIGIN`
itself: `site/build.ts` reads `PREVIEW_DOMAIN` (`waffleos.dev`) from
`site/wrangler.preview.jsonc` and overwrites any value in the environment, so don't
export it for a site build. Only the playground and sandbox builds on their own
(`bun web/build.ts`, `bun sandbox/build.ts`) read it from the environment.

The `bun-wasm-preview` Worker (`site/wrangler.preview.jsonc`) answers every
`*-pv.waffleos.dev/*` request and accepts frames only from `https://bun.waffleos.dev`.
Its route depends on the proxied wildcard record `AAAA *.waffleos.dev 100::`.
Previews don't use `shaulavo.dev` because `*.shaulavo.dev` is a DNS-only wildcard for
private Mesh apps.
