# Public Bash deployment staging

This lane assembles the public Cloudflare Worker payload from merged commit
`f1d3032303617271bc421a8849e07b12e5dc8737`. It does not run Wrangler or mutate
Cloudflare. The parent publisher owns the dry run, deployment, and live checks.

Run from this worktree:

```sh
source env.sh
bun /work/platform-production/heavy/current/run.js --class build wave1029-public-bash-deploy -- \
  bash -lc 'source env.sh; bash bun/public-bash-deployment/run-full-site-assembly.sh'
```

The script uses a short-lived private `TMPDIR`, leaves the assembled static site
under `/work/tmp/bun-wasm-wave1029-public-bash-deploy/site-dist`, and records the
exact input inventory in `inputs/asset-inventory.json`. The staged directory is
owned by this lane and must remain until the parent publisher stops consuming it.

Inputs are immutable producer outputs: Root100 QJS 038f, Browser 935, the
reusable current JSC pair and receipts, the live tools asset bound to its live
`engine-builds.json` entry, and Bash 0bf's exact runtime guest plus shell worker.
The merged source's current filesystem worker is built normally; the Bash CI
filesystem worker is deliberately not substituted.

The output contains both the sandbox root and `/playground/`, all retained
engine/tool capabilities, exact shell assets, Cloudflare headers, and no source
maps. `RESULT.md` is written after byte verification and the actual current-host JSC/tools smoke succeed.

Run the browser smoke separately after assembly:

```sh
source env.sh
bun /work/platform-production/heavy/current/run.js --class browser wave1029-public-bash-deploy-smoke -- \
  bash -lc 'source env.sh; bun bun/public-bash-deployment/actual-host-smokes.ts /work/worktrees/bun-wasm/wave1029-public-bash-deploy /work/tmp/bun-wasm-wave1029-public-bash-deploy'
```
