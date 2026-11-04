import { sha256, fail } from "./c1-producer-preflight.ts";
import inventory from "./c1-producer-inputs.json";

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
    return dict(os.environ)`);
  source = section(source, "def setup():", "def produce():", `def setup():
    if git('rev-parse','HEAD') != EXPECTED_HEAD or git('rev-parse','HEAD^{tree}') != EXPECTED_TREE: raise RuntimeError('source identity mismatch')
    if git('status','--porcelain','--untracked-files=normal'): raise RuntimeError('source checkout is dirty')
    if ARTIFACT.exists(): raise RuntimeError('artifact root already exists')
    if not WORK.is_dir(): raise RuntimeError('validated private preparation is missing')
    ARTIFACT.mkdir(mode=0o700)
    for p in ['split','split/core','split/quickjs','split/jsc']: (ARTIFACT / p).mkdir(parents=True, exist_ok=True)
    dump(REPORT / 'resources-before.json', {'report':str(REPORT),'artifact':str(ARTIFACT),'work':str(WORK),'source':{'head':EXPECTED_HEAD,'tree':EXPECTED_TREE},'native':native_identity(),'process':os.getpid(),'preparation':os.environ['C1_PREPARED_INPUTS_JSON']})
    dump(REPORT / 'custody-before.json', {'source':source_custody(),'native':native_identity(),'artifact':inventory(ARTIFACT),'work':inventory(WORK)})`);
  source = literal(source, "def produce():\n    run('split-producer.log'", `def produce():
    # These two web assets are mandatory in the maintained publication registry.
    run('browser-producer.log', 'bash scripts/build-bun-browser.sh')
    run('tools-producer.log', 'bash scripts/build-bun-tools.sh')
    run('split-producer.log'`);
  source = section(source, "    runtime_dir = Path(ENV['WASM_TOOLS'])", "    fd3 = ", `    prepared = json.loads(Path(os.environ['C1_PREPARED_INPUTS_JSON']).read_text())
    admitted = prepared['archives']
    shutil.copyfile(admitted['runtime']['path'], runtime / 'waffle-0.0.109.tgz')
    shutil.copyfile(admitted['relay']['path'], relay / 'waffle-relay-0.0.109.tgz')
    for name in ['runtime','relay']:
        target = (runtime / 'waffle-0.0.109.tgz') if name == 'runtime' else (relay / 'waffle-relay-0.0.109.tgz')
        if digest(target) != {k:admitted[name][k] for k in ['bytes','sha256']}: raise RuntimeError(name + ' staged archive changed')
    programs = inputs / 'programs-release'; programs.mkdir()
    shutil.copyfile(admitted['programs']['path'], programs / 'program-release.json')
    shutil.copyfile(admitted['programChecksums']['path'], programs / 'SHA256SUMS')
    network = prepared['network']`);
  const oldFd3 = "    fd3 = {'artifactPath': os.environ['C1_FD3_PATH']";
  const from = source.indexOf(oldFd3); const to = source.indexOf("\n", from);
  if (from < 0 || to < 0) fail("unit3 fd3 environment expression changed");
  source = source.slice(0, from) + `    fd3 = {'artifactPath':network['artifact']['path'],'artifactBytes':network['artifact']['bytes'],'artifactSha256':network['artifact']['sha256'],'receiptPath':network['receipt']['path'],'receiptBytes':network['receipt']['bytes'],'receiptSha256':network['receipt']['sha256'],'owner':'Waffle network coordinator','kind':'new-compiled-fd3-fixture-artifact','fd':3}` + source.slice(to);
  source = literal(source, `    # Recompute inventory after DELIVERY exists, then rewrite manifest with its full file list.
    manifest['files'] = inventory(delivery)
    dump(delivery / 'DELIVERY.json', manifest)
`, "");
  source = literal(source, "code=1\ntry:", `def interrupted(signum, frame):
    raise KeyboardInterrupt('controller interrupted')
signal.signal(signal.SIGTERM, interrupted)
signal.signal(signal.SIGINT, interrupted)
code=1
try:`);
  return source;
}
