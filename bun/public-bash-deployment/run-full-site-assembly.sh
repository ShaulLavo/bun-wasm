#!/usr/bin/env bash
set -euo pipefail

# Rebuilds the public root and /playground from merged source while replacing only
# the shell guest/worker staging seam with the already-qualified 0bf CI payload.
# The native producer and every engine producer stay read-only.

root=$(git rev-parse --show-toplevel)
stage=${STAGE_DIR:-/work/tmp/bun-wasm-wave1029-public-bash-deploy}
report="$root/bun/public-bash-deployment"
qjs_root=/work/tmp/bun-wasm-wave1029-engines-root100-qjs-038f95bd635d
browser_root=/work/tmp/bun-wasm-wave1029-vite-browser-delivery
jsc_root=/work/tmp/bun-wasm-wave1029-engines-current
bash_tuple=/work/artifacts/bash-web/0bf41ec6-terminal-delivery

head=$(git -C "$root" rev-parse HEAD)
parent=$(git -C "$root" rev-parse "$head^" 2>/dev/null || true)
test "$head" = f1d3032303617271bc421a8849e07b12e5dc8737 || test "$parent" = f1d3032303617271bc421a8849e07b12e5dc8737
test ! -e "$root/web/dist"; test ! -e "$root/sandbox/dist"; test ! -e "$root/site/dist"
test ! -e "$stage/OWNER.json"
mkdir -p "$stage/inputs/bash-guests" "$stage/site-dist"
cat > "$stage/OWNER.json" <<EOF
{"owner":"bun-wasm-wave1029-public-bash-deploy","source":"f1d3032303617271bc421a8849e07b12e5dc8737","retainedUntil":"parent publisher stops consuming staged site"}
EOF

source "$root/env.sh"
short_tmp=$(mktemp -d /work/tmp/bun-wasm-wave1029-public-bash-deploy-tmp-XXXXXX)
cleanup() {
  status=$?
  for app in web sandbox; do
    unlink "$root/$app/.qualification-build.ts" 2>/dev/null || true
  done
  find "$root/web/dist" "$root/sandbox/dist" "$root/site/dist" -depth -delete 2>/dev/null || true
  find "$short_tmp" -depth -delete 2>/dev/null || true
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
export TMPDIR="$short_tmp"

cp "$bash_tuple/guests/shell-runtime.wasm" "$stage/inputs/bash-guests/bash-web-shell.wasm"
cp "$bash_tuple/guests/env.wasm" "$stage/inputs/bash-guests/bash-web-env.wasm"
bun "$root/scripts/bash-web-guests.ts" write "$stage/inputs/bash-guests" 0bf41ec6d7f149c77ec2ad00a97b5b9928b4a2e0 1.98.1
cp "$bash_tuple/host/dist/shell-worker.js" "$stage/inputs/shell-worker.js"

cp "$jsc_root/dist/bun-jsc.wasm" "$stage/inputs/bun-jsc.wasm"
cp "$jsc_root/dist/jsc-engine.wasm" "$stage/inputs/jsc-engine.wasm"
curl -fsSL --max-time 30 https://bun.sprockt.dev/playground/engine-builds.json -o "$stage/inputs/live-engine-builds.json"
curl -fsSL --max-time 60 https://bun.sprockt.dev/playground/bun-tools.wasm.gz -o "$stage/inputs/bun-tools.wasm.gz"
gzip -dc "$stage/inputs/bun-tools.wasm.gz" > "$stage/inputs/bun-tools.wasm"

python3 - "$stage" "$qjs_root" "$browser_root" "$jsc_root" "$bash_tuple" /work/reports/wave-20261029/engines/producer/current-root100-qjs-contract/PARENT-ACCEPTANCE.json <<'PY'
import hashlib, json, pathlib, sys
stage, qjs, browser, jsc, bash, qjs_acceptance = map(pathlib.Path, sys.argv[1:])
def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()
def check(path, expected):
    actual = digest(path)
    if actual != expected: raise SystemExit(f'{path}: {actual} != {expected}')
    return {'path': str(path), 'bytes': path.stat().st_size, 'sha256': actual}
manifest = json.loads(qjs_acceptance.read_text())
qjs_files = {entry['relativePath']: entry for entry in manifest['files']}
assets = {
    'bun.wasm': check(qjs / 'dist/bun.wasm', qjs_files['dist/bun.wasm']['sha256']),
    'quickjs.wasm': check(qjs / 'dist/quickjs.wasm', qjs_files['dist/quickjs.wasm']['sha256']),
    'bun-browser.wasm': check(browser / 'guest/bun-browser.wasm', 'e91c8499f61cc4baa40c10b650f75092dd577aa482163244586697cc803bd265'),
    'bun-jsc.wasm': check(jsc / 'dist/bun-jsc.wasm', '029081a21f208986ef02b334c537992dcae8058f704bc563aef67f83c3e10e6c'),
    'jsc-engine.wasm': check(jsc / 'dist/jsc-engine.wasm', 'b151e8f75db13baae676eb1de42c89243d616b58f6ea90ae78b5f184e7137c4a'),
    'bun-tools.wasm': check(stage / 'inputs/bun-tools.wasm', '1298962e5e30cb09eb6ef7b76ba57ad2785f776574b84b93fe70d0b49ae099af'),
    'shell-worker.js': check(stage / 'inputs/shell-worker.js', '7d8a0457160a4177e529a9b9bead1ad2bcd929b7a521195064fc9e0911a92ba6'),
    'bash-web-shell.wasm': check(stage / 'inputs/bash-guests/bash-web-shell.wasm', '7bf9f779e325867082cebccbfb83c6f9838d1afb879d2aea959e9029064c0ea5'),
}
live = json.loads((stage / 'inputs/live-engine-builds.json').read_text())
if live.get('bun-tools.wasm') != assets['bun-tools.wasm']['sha256']:
    raise SystemExit('live published tools receipt does not bind the captured tools bytes')
(stage / 'inputs/asset-inventory.json').write_text(json.dumps({'source': str(qjs), 'assets': assets, 'liveToolsReceipt': live}, indent=2) + '\n')
PY

export BASH_WEB_GUESTS_DIR="$stage/inputs/bash-guests" BASH_WEB_GUESTS=required
export BUN_WASM="$qjs_root/dist/bun.wasm"
export BUN_BROWSER_WASM="$browser_root/guest/bun-browser.wasm"
export JSC_WASM="$stage/inputs/bun-jsc.wasm"
export BUN_TOOLS_WASM="$stage/inputs/bun-tools.wasm"
export HERMES_WASM="$stage/inputs/absent-hermes.wasm"

python3 - "$root" "$stage" <<'PY'
from pathlib import Path
import sys
root, stage = map(Path, sys.argv[1:])
worker = stage / 'inputs/shell-worker.js'
replacement = '''const { verifiedGuests, pinnedBashWeb } = await import("../scripts/bash-web-guests");
const accepted = verifiedGuests(process.env.BASH_WEB_GUESTS_DIR!, pinnedBashWeb(here));
if (!accepted) throw new Error("The exact supplied CI shell guests are required");
for (const guest of accepted) await Bun.write(join(out, "programs", guest.program), Bun.file(guest.path));
await Bun.write(join(out, "shell-worker.js"), Bun.file(%r));''' % str(worker)
for app in ('web', 'sandbox'):
    source = (root / app / 'build.ts').read_text()
    if source.count('await buildShellAssets(here, out);') != 1:
        raise SystemExit(f'{app}: shell asset seam not found exactly once')
    (root / app / '.qualification-build.ts').write_text(source.replace('await buildShellAssets(here, out);', replacement))
PY

(cd "$root/sandbox" && bun .qualification-build.ts)
(cd "$root/web" && bun .qualification-build.ts)
unlink "$root/sandbox/.qualification-build.ts"
unlink "$root/web/.qualification-build.ts"

bun "$report/site-assembly-recipe.ts" "$root" "$stage"
bun "$report/verify-full-site.ts" "$root" "$stage"
printf 'staged site: %s\n' "$stage/site-dist"
