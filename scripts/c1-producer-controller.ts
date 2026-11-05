import { sha256, fail } from "./c1-producer-preflight.ts";
import { NATIVE_ENTRY_PREFIX, NATIVE_ENTRY_SUFFIX, RECIPE_PRELUDE } from "./c1-producer-entry.ts";
import inventory from "./c1-producer-inputs.json";
import { resolve } from "node:path";

function section(source: string, start: string, end: string, replacement: string): string {
  const from = source.indexOf(start); const to = source.indexOf(end, from + start.length);
  if (from < 0 || to < 0 || source.indexOf(start, from + 1) >= 0) fail(`unit3 controller section changed: ${start}`);
  return source.slice(0, from) + replacement + "\n\n" + source.slice(to);
}
function literal(source: string, old: string, replacement: string): string {
  if (source.split(old).length !== 2) fail("unit3 controller literal changed");
  return source.replace(old, replacement);
}

/** Adapt only the preserved controller, never the approved product checkout. */
export function preparedController(original: string): string {
  if (sha256(original) !== inventory.controllerTemplateSha256) fail("unit3 controller template identity mismatch");
  let source = section(original, "def env_for_run():", "ENV = env_for_run()", `def env_for_run():
    if os.environ.get('C1_PREPARED_INPUTS') != '1': raise RuntimeError('maintained pre-claim preparation is required')
    return dict(os.environ)

RECIPE_PRELUDE = ${JSON.stringify(RECIPE_PRELUDE)}`);
  // Every recipe and capture starts from the product's sourced environment.
  source = literal(source, "    phase = name\n", "    phase = name\n    command = RECIPE_PRELUDE + command\n");
  source = section(source, "def setup():", "def produce():", `def setup():
    if git('rev-parse','HEAD') != EXPECTED_HEAD or git('rev-parse','HEAD^{tree}') != EXPECTED_TREE: raise RuntimeError('source identity mismatch')
    if git('status','--porcelain','--untracked-files=normal'): raise RuntimeError('source checkout is dirty')
    if ARTIFACT.exists(): raise RuntimeError('artifact root already exists')
    if not WORK.is_dir(): raise RuntimeError('validated private preparation is missing')
    ARTIFACT.mkdir(mode=0o700)
    for p in ['split','split/core','split/quickjs','split/jsc']: (ARTIFACT / p).mkdir(parents=True, exist_ok=True)
    for rel in ['core/core-target','quickjs/target','jsc/target','launcher/target']:
        link = ARTIFACT / 'split' / rel; target = WORK / 'targets' / rel
        link.parent.mkdir(parents=True, exist_ok=True); target.mkdir(parents=True, exist_ok=True); link.symlink_to(target, target_is_directory=True)
    dump(REPORT / 'resources-before.json', {'report':str(REPORT),'artifact':str(ARTIFACT),'work':str(WORK),'source':{'head':EXPECTED_HEAD,'tree':EXPECTED_TREE},'native':native_identity(),'process':os.getpid(),'preparation':os.environ['C1_PREPARED_INPUTS_JSON']})
    dump(REPORT / 'custody-before.json', {'source':source_custody(),'native':native_identity(),'preparedInputs':os.environ['C1_PREPARED_INPUTS_JSON']})`);
  source = literal(source, "import hashlib, json, os, pathlib, shutil, signal, subprocess, sys, time", "import hashlib, json, os, pathlib, shutil, signal, subprocess, sys, time, shlex");
  source = literal(source, "start_new_session=True", "start_new_session=False");
  source = literal(source, "os.killpg(child.pid, signal.SIGTERM)", "child.terminate()");
  source = literal(source, "os.killpg(child.pid, signal.SIGKILL)", "child.kill()");
  const publicationTool = JSON.stringify(resolve(import.meta.dir, "c1-controller-publication.ts"));
  source = section(source, "def produce():", "def stage_delivery():", `def publication(command, argument=None):
    args = [BUN, ${publicationTool}, command]
    if argument is not None: args.append(argument)
    return shlex.join(args)

def native_check():
    return ${JSON.stringify(NATIVE_ENTRY_PREFIX)} + shlex.quote(BUN) + ${JSON.stringify(NATIVE_ENTRY_SUFFIX)}

def produce():
    run('native-before.log', native_check())
    run('publication-initialize.log', publication('initialize'))
    run('capture-before.log', publication('capture', 'before'))
    run('browser-producer.log', 'bash scripts/build-bun-browser.sh')
    run('browser-stage.log', publication('stage-guest', 'browser'))
    run('source-cache-browser-producer.log', f'''export CARGO_TARGET_DIR="{WORK}/targets/source-cache-browser" WASI_SDK="$WASI_SDK_PATH"
    eval "$({shlex.quote(BUN)} scripts/guest-build-receipt.ts environment)"
    {shlex.quote(BUN)} scripts/guest-build-receipt.ts inputs source-cache-browser > "{ARTIFACT}/publication/inputs/source-cache-browser-original.json"
    "$GUEST_CARGO" build --release --locked -j 2 --target wasm32-wasip1 -p bunwasm-cli --no-default-features --features engine-host,bun-build
    cp "$CARGO_TARGET_DIR/wasm32-wasip1/release/bun.wasm" "{ARTIFACT}/publication/browser/source-cache/bun-browser.wasm"
    {shlex.quote(BUN)} scripts/guest-build-receipt.ts write "{ARTIFACT}/publication/browser/source-cache/bun-browser.wasm" "{ARTIFACT}/publication/inputs/source-cache-browser-original.json"''')
    run('tools-producer.log', 'bash scripts/build-bun-tools.sh')
    run('tools-stage.log', publication('stage-guest', 'tools'))
    run('split-producer.log', shlex.join([BUN, 'scripts/engine-producer.ts', 'build', 'split']))
    # Stage-local: the producer's own launcher, built and receipted by the split
    # stage. A global binding would make that stage try to admit a supplied one.
    run('jsc-embedding.log', 'BUN_WASM_LAUNCHER="$BUN_WASM_ENGINE_ROOT/launcher/bun-wasm" ' + shlex.join([BUN, 'scripts/jsc-embedding.ts', 'test', str(ARTIFACT / 'split/dist/bun-jsc.wasm')]))
    run('web-guest-inputs.log', publication('smoke-inputs', 'default'))
    run('web-guests.log', shlex.join([BUN, 'scripts/test-web-guests.ts', 'quickjs', 'browser', 'jsc']))
    run('source-cache-web-inputs.log', publication('smoke-inputs', 'source-cache'))
    run('source-cache-web-guests.log', shlex.join([BUN, 'scripts/test-web-guests.ts', 'browser']))
    run('publication-matrix-inputs.log', publication('smoke-inputs', 'matrix'))
    run('publication-inputs.log', publication('matrix-inputs'))
    run('publication-matrix.log', f'BUN_WASM_INTERRUPTION_DIST={shlex.quote(str(ARTIFACT / "publication-matrix"))} ENGINE_INTERRUPTION_OUTPUT={shlex.quote(str(ARTIFACT / "publication/inputs/publication-matrix.json"))} ' + shlex.join([BUN, 'web/tests/browser-engine-interruption.ts', 'chromium', 'firefox', 'webkit']))
    run('split-verify.log', shlex.join([BUN, 'scripts/engine-producer.ts', 'verify', 'split']))
    run('native-after.log', native_check())
    run('capture-after.log', publication('capture', 'after'))`);
  source = section(source, "def stage_delivery():", "    files = inventory(delivery)", `def stage_delivery():
    run('native-preseal.log', native_check())
    run('capture-preseal.log', publication('capture', 'preseal'))
    run('publication-stage.log', publication('stage'))
    delivery = ARTIFACT / 'delivery'; inputs = delivery / 'inputs'; native = delivery / 'native'; runtime = delivery / 'runtime'; relay = delivery / 'relay'
    for p in [runtime,relay]: p.mkdir(parents=True, exist_ok=True)
    run('source-archive.log', f'git archive HEAD | gzip -n > "{delivery}/source.tar.gz"')
    native_file = native / 'IDENTITY.json'; dump(native_file, native_identity())
    prepared = json.loads(Path(os.environ['C1_PREPARED_INPUTS_JSON']).read_text())
    admitted = prepared['archives']
    shutil.copyfile(admitted['runtime']['path'], runtime / 'waffle-0.0.109.tgz')
    shutil.copyfile(admitted['relay']['path'], relay / 'waffle-relay-0.0.109.tgz')
    for name in ['runtime','relay']:
        target = (runtime / 'waffle-0.0.109.tgz') if name == 'runtime' else (relay / 'waffle-relay-0.0.109.tgz')
        if digest(target) != {k:admitted[name][k] for k in ['bytes','sha256']}: raise RuntimeError(name + ' staged archive changed')
    network = prepared['network']
    fd3 = {'artifactPath':network['artifact']['path'],'artifactBytes':network['artifact']['bytes'],'artifactSha256':network['artifact']['sha256'],'receiptPath':network['receipt']['path'],'receiptBytes':network['receipt']['bytes'],'receiptSha256':network['receipt']['sha256'],'owner':'Waffle network coordinator','kind':'new-compiled-fd3-fixture-artifact','fd':3,'retainedArtifact':'inputs/network/preview1-relay.fd3.wasm','retainedReceipt':'inputs/network/RECEIPT.json'}
    admission = {'source':{'head':EXPECTED_HEAD,'tree':EXPECTED_TREE},'tuple':{'runtime':'0.0.109','relay':'0.0.109','programs':'programs-v0.0.15','programManifestSchema':'waffle-program-release/2','hostInterface':1},'fd3':fd3,'native':native_identity(),'launcherReceipt':'split/launcher/bun-wasm.launcher.json','parentByteIntake':None,'applicationAcceptance':None,'deployment':None}
    dump(inputs / 'ADMISSION.json', admission)
    dump(inputs / 'CUSTODY.json', {'before': json.loads((REPORT/'custody-before.json').read_text()), 'after': {'source': source_custody(), 'native': native_identity()}, 'preseal': {'source': source_custody(), 'native': native_identity()}})
    dump(REPORT / 'custody-after.json', json.loads((inputs/'CUSTODY.json').read_text())['after'])
    dump(REPORT / 'custody-preseal.json', json.loads((inputs/'CUSTODY.json').read_text())['preseal'])
    run('complete-publication.log', publication('verify'))
    admission = json.loads((inputs / 'ADMISSION.json').read_text())
    admission['status'] = 'qualified-for-independent-parent-intake'
    dump(inputs / 'ADMISSION.json', admission)`);
  source = literal(source, `    # Recompute inventory after DELIVERY exists, then rewrite manifest with its full file list.
    manifest['files'] = inventory(delivery)
    dump(delivery / 'DELIVERY.json', manifest)
`, "");
  source = section(source, "def cleanup():", "code=1\ntry:", `def cleanup():
    global child
    if child is not None:
        try:
            child.terminate(); child.wait(timeout=20)
        except subprocess.TimeoutExpired:
            child.kill(); child.wait()
        child = None
    # The outer inputCommand owner drains this entire group before removing
    # dependencies and outputs. A direct recipe exit is not a group drain.
    dump(REPORT/'controller-cleanup.json', {'directChildStopped':child is None,'filesystemTeardown':'outer-owner-after-group-drain','artifactRetained':ARTIFACT.exists(),'reportRetained':REPORT.exists()})`);
  source = literal(source, "code=1\ntry:", `def interrupted(signum, frame):
    raise KeyboardInterrupt('controller interrupted')
signal.signal(signal.SIGTERM, interrupted)
signal.signal(signal.SIGINT, interrupted)
code=1
try:`);
  return source;
}
