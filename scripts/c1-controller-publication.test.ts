import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { preparedController } from "./c1-producer-controller.ts";
import { publicationEvidencePaths, publicationFiles, requirePublicationPayload, verifyGateEvidence, verifyPhaseCustody, verifyRetainedBacking, verifyRetainedNetwork, verifyShellOrigin } from "./c1-controller-publication.ts";
import inputs from "./c1-producer-inputs.json";

const template = readFileSync(join(import.meta.dir, "fixtures/c1-unit3-controller.txt"), "utf8");
const put = (path: string, value: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, value); };
const save = (path: string, value: unknown) => put(path, JSON.stringify(value));
const digest = (path: string) => { const bytes = readFileSync(path); return { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }; };
async function fixture(run: (root: string, product: string, closure: Parameters<typeof requirePublicationPayload>[1] & { completePublicationArtifactPaths(): string[] }) => void | Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "bun-wasm-c1-publication-"));
  const product = join(root, "product");
  try {
    for (const path of ["scripts/producer-closure.ts", "src/engine-kind.ts"]) put(join(product, path), execFileSync("git", ["show", `${inputs.source.head}:${path}`], { cwd: import.meta.dir, encoding: "utf8" }));
    const closure: Parameters<typeof requirePublicationPayload>[1] & { completePublicationArtifactPaths(): string[] } = await import(join(product, "scripts/producer-closure.ts"));
    await run(root, product, closure);
  } finally {
    execFileSync("/usr/bin/chmod", ["-R", "u+rwX", root]); rmSync(root, { recursive: true, force: true });
    expect(existsSync(root)).toBe(false);
  }
}

const omissions = ["browser/source-cache/bun-browser.wasm", "browser/source-cache/bun-browser.wasm.build.json", "browser/default/bun-browser.wasm", "browser/default/bun-browser.wasm.build.json", "tools/bun-tools.wasm", "tools/bun-tools.wasm.build.json", "inputs/before.json", "inputs/vendor-custody-after.json", "inputs/native-custody-preseal.json", "inputs/vendor-bun.bundle", "inputs/NATIVE-CANDIDATE-ADMISSION.json", "native/jsc/native-header-manifest.json", "bash/original-native.zip", "inputs/runtime107-release.tgz"];
test.each(omissions)("exact product registry rejects a missing %s on disk", missing => fixture((root, _product, closure) => {
  const payload = join(root, "payload");
  for (const path of closure.completePublicationArtifactPaths()) put(join(payload, path), "synthetic registry payload, not an executable guest");
  expect(() => requirePublicationPayload(payload, closure)).not.toThrow();
  rmSync(join(payload, missing));
  expect(() => requirePublicationPayload(payload, closure)).toThrow(missing);
}));

test.each(["", "browser/source-cache/bun-browser.wasm", "tools/bun-tools.wasm.build.json", "inputs/native-custody-preseal.json"])("full controller sealing honors the actual product registry, omission '%s'", missing => fixture((root, product, closure) => {
  save(join(root, "required.json"), closure.completePublicationArtifactPaths());
  const driver = join(root, "validate.ts");
  put(driver, `import {requirePublicationPayload} from ${JSON.stringify(join(import.meta.dir, "c1-controller-publication.ts"))};
const closure=await import(${JSON.stringify(join(product, "scripts/producer-closure.ts"))});requirePublicationPayload(process.argv[2],closure);`);
  execFileSync("/usr/bin/python3", ["-c", `
import ast, hashlib, json, os, shlex, shutil, subprocess, sys
from pathlib import Path
root = Path(sys.argv[1]); artifact = root/'artifact'; artifact.mkdir()
report = root/'report'; report.mkdir(); work = root/'work'; work.mkdir()
archives = {}
for name in ['runtime','relay','programs','programChecksums']:
    path = root/name; path.write_text('synthetic '+name)
    archives[name] = {'path':str(path),'bytes':path.stat().st_size,'sha256':hashlib.sha256(path.read_bytes()).hexdigest()}
network = {'artifact':archives['runtime'],'receipt':archives['relay']}
prepared = root/'prepared.json'; prepared.write_text(json.dumps({'archives':archives,'network':network}))
os.environ['C1_PREPARED_INPUTS_JSON'] = str(prepared)
(report/'custody-before.json').write_text('{}')
module = ast.parse(sys.stdin.read())
names = ['dump','digest','inventory','copy_tree','stage_delivery']
helpers = [node for node in module.body if isinstance(node,ast.FunctionDef) and node.name in names]
delivery = artifact/'delivery'
def run(name, command, **kwargs):
    if name == 'publication-stage.log':
        for rel in json.loads((root/'required.json').read_text()):
            if rel == sys.argv[4]: continue
            target = delivery/rel; target.parent.mkdir(parents=True,exist_ok=True); target.write_text('synthetic payload, not executed')
    elif name == 'source-archive.log': (delivery/'source.tar.gz').write_text('synthetic source')
    elif name == 'complete-publication.log': subprocess.run([sys.argv[2],sys.argv[3],str(delivery)],check=True)
scope = dict(Path=Path,hashlib=hashlib,json=json,os=os,shutil=shutil,subprocess=subprocess,ARTIFACT=artifact,REPORT=report,WORK=work,SOURCE=root,BUN=sys.argv[2],EXPECTED_HEAD='synthetic',EXPECTED_TREE='synthetic',ENV={},source_custody=lambda:[],native_identity=lambda:{},run=run,publication=lambda *args:'synthetic-stage',native_check=lambda:'synthetic-native-check')
exec(compile(ast.Module(body=helpers,type_ignores=[]),'<controller>','exec'),scope)
refused = False
try: scope['stage_delivery']()
except Exception: refused = True
finally:
    for path in root.rglob('*'): path.chmod(0o700 if path.is_dir() else 0o600)
if sys.argv[4]:
    assert refused, 'incomplete publication was marked complete'
    assert not (delivery/'DELIVERY.json').exists()
    assert not (artifact/'RESULT.json').exists()
    assert 'status' not in json.loads((delivery/'inputs/ADMISSION.json').read_text())
else:
    assert not refused, 'complete synthetic registry was rejected'
    manifest = json.loads((delivery/'DELIVERY.json').read_text())
    payload = [row for row in scope['inventory'](delivery) if row['path'] != 'DELIVERY.json']
    assert manifest['files'] == payload
    assert not any(row['path'] == 'DELIVERY.json' for row in manifest['files'])
    result = json.loads((artifact/'RESULT.json').read_text())
    assert result['deliverySha256'] == scope['digest'](delivery/'DELIVERY.json')['sha256']
    assert result['parentByteIntake'] is None and result['c1HostQualification'] is None
`, root, process.execPath, driver, missing], { input: preparedController(template), stdio: ["pipe", "pipe", "pipe"] });
}));

test("source-cache recipe executes its own no-transpiler profile and receipt workflow", () => fixture(root => {
  const source = join(root, "source"); const artifact = join(root, "artifact"); const work = join(root, "work");
  put(join(artifact, "publication/browser/default/bun-browser.wasm"), "default synthetic Browser");
  mkdirSync(join(artifact, "publication/browser/source-cache"), { recursive: true }); mkdirSync(join(artifact, "publication/inputs"));
  const cargo = join(root, "synthetic-cargo");
  put(cargo, `#!/bin/bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(root, "cargo.ts"))} "$@"\n`);
  execFileSync("chmod", ["+x", cargo]);
  put(join(root, "cargo.ts"), `import {mkdirSync,writeFileSync} from "node:fs";import{join}from"node:path";const out=join(process.env.CARGO_TARGET_DIR!,"wasm32-wasip1/release");mkdirSync(out,{recursive:true});writeFileSync(join(out,"bun.wasm"),"source-cache synthetic Browser");writeFileSync(${JSON.stringify(join(root, "cargo-argv.json"))},JSON.stringify(process.argv.slice(2)));`);
  put(join(source, "scripts/guest-build-receipt.ts"), `import{readFileSync,writeFileSync}from"node:fs";const [cmd,path,snapshot]=process.argv.slice(2);if(cmd==="environment")console.log(${JSON.stringify(`export GUEST_CARGO=${JSON.stringify(cargo)}`)});else if(cmd==="inputs")console.log(JSON.stringify({build:path}));else if(cmd==="write")writeFileSync(path+".build.json",readFileSync(snapshot));else throw Error("unexpected synthetic command");`);
  execFileSync("python3", ["-c", `
import ast, json, os, shlex, subprocess, sys
from pathlib import Path
root=Path(sys.argv[1]); stages=[]
def run(name,command):
    stages.append(name)
    if name=='source-cache-browser-producer.log': subprocess.run(['bash','-euo','pipefail','-c',command],cwd=root/'source',check=True)
module=ast.parse(sys.stdin.read()); helpers=[n for n in module.body if isinstance(n,ast.FunctionDef) and n.name in ['produce','publication','native_check']]
scope=dict(Path=Path,BUN=sys.argv[2],WORK=root/'work',ARTIFACT=root/'artifact',run=run,shlex=shlex)
exec(compile(ast.Module(body=helpers,type_ignores=[]),'<recipe>','exec'),scope);scope['produce']()
(root/'stages.json').write_text(json.dumps(stages))
`, root, process.execPath], { input: preparedController(template), env: { ...process.env, WASI_SDK_PATH: "/synthetic-sdk" } });
  const args: string[] = JSON.parse(readFileSync(join(root, "cargo-argv.json"), "utf8"));
  expect(args).toContain("--locked"); expect(args).toContain("--no-default-features");
  expect(args.at(-1)).toBe("engine-host,bun-build"); expect(args.join(" ")).not.toContain("bun-transpiler");
  expect(readFileSync(join(artifact, "publication/browser/default/bun-browser.wasm"), "utf8")).toBe("default synthetic Browser");
  expect(JSON.parse(readFileSync(join(artifact, "publication/browser/source-cache/bun-browser.wasm.build.json"), "utf8"))).toEqual({ build: "source-cache-browser" });
  const stages: string[] = JSON.parse(readFileSync(join(root, "stages.json"), "utf8"));
  expect(stages.indexOf("source-cache-browser-producer.log")).toBeLessThan(stages.indexOf("split-producer.log"));
  expect(stages.indexOf("publication-matrix.log")).toBeLessThan(stages.indexOf("capture-after.log"));
  expect(existsSync(join(work, "targets/source-cache-browser/wasm32-wasip1/release/bun.wasm"))).toBe(true);
}));

function seedPhaseCustody(root: string): void {
  for (const prefix of ["", "vendor-custody-", "native-custody-"]) for (const phase of ["before", "after", "preseal"]) save(join(root, `inputs/${prefix}${phase}.json`), { original: prefix });
}
test.each(["inputs/after.json", "inputs/vendor-custody-after.json", "inputs/native-custody-preseal.json"])("phase custody rejects missing or changed %s", path => fixture(root => {
  seedPhaseCustody(root);
  expect(() => verifyPhaseCustody(root)).not.toThrow();
  const original = readFileSync(join(root, path)); save(join(root, path), { changed: true });
  expect(() => verifyPhaseCustody(root)).toThrow("custody changed");
  writeFileSync(join(root, path), original); rmSync(join(root, path));
  expect(() => verifyPhaseCustody(root)).toThrow();
}));

function backingFixture(root: string) {
  put(join(root, "inputs/vendor-bun.bundle"), "synthetic vendor bundle");
  put(join(root, "inputs/vendor-generated-codegen/build_options.rs"), "synthetic generated options");
  const vendor = { head: "original-vendor", tree: "original-tree", bundle: digest(join(root, "inputs/vendor-bun.bundle")), generated: [{ path: "build_options.rs", ...digest(join(root, "inputs/vendor-generated-codegen/build_options.rs")) }] };
  save(join(root, "inputs/vendor-custody-before.json"), vendor); save(join(root, "inputs/vendor-bundle-proof.json"), vendor);
  const paths = [".bunwasm-artifacts", "build/jsc/.bunwasm-inputs", "build/jsc/CMakeCache.txt", "build/jsc/cmakeconfig.h", "build/jsc/compile_commands.json", "inputs/wasi-jsc.cmake", "inputs/shim/wasi-compat.h", "inputs/shim/wasi-compat.c", "inputs/shim/madvise.c"];
  const files = paths.map(path => {
    const retained = join(root, "native/jsc", path === "build/jsc/.bunwasm-inputs" ? ".bunwasm-inputs" : path); put(retained, "synthetic original " + path);
    return { path: join("/original/native", path), ...digest(retained) };
  });
  const header = join(root, "native/jsc/native-header-manifest.json"); put(header, "synthetic original header");
  const originalHeaderManifest = { path: "/original/header.json", ...digest(header) };
  save(join(root, "inputs/native-custody-before.json"), { backing: { jsc: "/original/native" }, files: files.concat([originalHeaderManifest]) });
  save(join(root, "inputs/NATIVE-CANDIDATE-ADMISSION.json"), { originalHeaderManifest, newNativeGenerated: false });
}
test.each(["inputs/vendor-bun.bundle", "inputs/vendor-bundle-proof.json", "inputs/vendor-generated-codegen/build_options.rs", "native/jsc/.bunwasm-inputs", "native/jsc/native-header-manifest.json", "native/jsc/inputs/shim/wasi-compat.c"])("native/vendor retained evidence rejects changed %s", path => fixture(root => {
  backingFixture(root); expect(() => verifyRetainedBacking(root)).not.toThrow();
  put(join(root, path), "changed"); expect(() => verifyRetainedBacking(root)).toThrow();
}));

test("fd3 artifact and original receipt must actually be retained unchanged", () => fixture(root => {
  const artifact = join(root, "original/fd3.wasm"); const receipt = join(root, "original/RECEIPT.json");
  put(artifact, "synthetic fd3, never rebuilt"); put(receipt, "synthetic original network receipt");
  const network = { artifact: { path: artifact, ...digest(artifact) }, receipt: { path: receipt, ...digest(receipt) } };
  for (const [path, original] of [["preview1-relay.fd3.wasm", artifact], ["RECEIPT.json", receipt]] as const) put(join(root, "inputs/network", path), readFileSync(original, "utf8"));
  expect(() => verifyRetainedNetwork(root, network)).not.toThrow();
  put(join(root, "inputs/network/preview1-relay.fd3.wasm"), "changed"); expect(() => verifyRetainedNetwork(root, network)).toThrow("fd3 artifact");
  put(join(root, "inputs/network/preview1-relay.fd3.wasm"), readFileSync(artifact, "utf8")); rmSync(join(root, "inputs/network/RECEIPT.json"));
  expect(() => verifyRetainedNetwork(root, network)).toThrow();
}));

test("evidence path inventory is read-only and derives the selected original shell root", () => {
  const paths = publicationEvidencePaths({ jsc: "/original/native-jsc", shell: "/original/bash/native-consumer/dist" });
  expect(paths[0]).toBe("/original/delivery/native/inputs/native-header-manifest.json");
  expect(paths).toContain("/original/bash/original-native.zip"); expect(paths).toHaveLength(8);
});

test("the product registry never silently follows symlinked payload files", () => fixture((root, _product, closure) => {
  const payload = join(root, "payload"); mkdirSync(payload); execFileSync("ln", ["-s", "/not/a/publication", join(payload, "alias")]);
  expect(() => requirePublicationPayload(payload, closure)).toThrow("symlink");
  expect(() => publicationFiles(payload)).toThrow("symlink");
}));

test("publication gate evidence refuses missing, failed, or unsafe normal gates", () => fixture(root => {
  const names = ["browser-producer.log", "source-cache-browser-producer.log", "tools-producer.log", "split-producer.log", "jsc-embedding.log", "web-guests.log", "source-cache-web-guests.log", "publication-inputs.log", "publication-matrix.log", "split-verify.log", "native-before.log", "native-after.log", "native-preseal.log"];
  const stages = Object.fromEntries(names.map(name => [name, { exit: 0 }]));
  for (const name of names) put(join(root, "proof", name), "");
  const matrix = { ok: true, cleanup: { safe: true }, reports: ["chromium", "firefox", "webkit"].map(browser => ({ browser, ok: true, cleanup: { safe: true } })) };
  save(join(root, "inputs/publication-matrix.json"), matrix); save(join(root, "split/hook-cleanup.json"), { serverExited: true, browserClosed: true });
  expect(() => verifyGateEvidence(root, stages)).not.toThrow();
  stages["web-guests.log"] = { exit: 1 }; expect(() => verifyGateEvidence(root, stages)).toThrow("failed or missing");
  stages["web-guests.log"] = { exit: 0 }; matrix.cleanup.safe = false; save(join(root, "inputs/publication-matrix.json"), matrix);
  expect(() => verifyGateEvidence(root, stages)).toThrow("cleanup failed");
  matrix.cleanup.safe = true; save(join(root, "inputs/publication-matrix.json"), matrix); rmSync(join(root, "proof/source-cache-web-guests.log"));
  expect(() => verifyGateEvidence(root, stages)).toThrow();
}));

test("original shell ZIP and sidecar custody rejects modified or missing originals", () => fixture(root => {
  const sidecars = ["SHA256SUMS", "cli-source.txt", "cli-sha256.txt", "inputs", "THIRD_PARTY_NOTICES.txt"];
  for (const name of sidecars) put(join(root, "original-sidecars", name), name === "cli-source.txt" ? "synthetic-shell-source\n" : name === "inputs" ? "synthetic-input-digest\n" : "synthetic " + name);
  execFileSync("python3", ["-c", "import pathlib,sys,zipfile; r=pathlib.Path(sys.argv[1]); z=zipfile.ZipFile(r/'original-native.zip','w'); [z.write(r/'original-sidecars'/name,name) for name in sys.argv[2:]]; z.close()", root].concat(sidecars));
  const archive = digest(join(root, "original-native.zip"));
  save(join(root, "ORIGIN.json"), { source: "synthetic-shell-source", zipBytes: archive.bytes, zipSha256: archive.sha256, inputsSha256: "synthetic-input-digest", checksumsSha256: digest(join(root, "original-sidecars/SHA256SUMS")).sha256 });
  expect(() => verifyShellOrigin(root)).not.toThrow();
  put(join(root, "original-sidecars/cli-sha256.txt"), "modified sidecar"); expect(() => verifyShellOrigin(root)).toThrow();
  rmSync(join(root, "original-native.zip")); expect(() => verifyShellOrigin(root)).toThrow();
}));

test("controller cleanup leaves dependency removal and final host receipt to the outer group owner", () => fixture(root => {
  execFileSync("python3", ["-c", `
import ast, json, subprocess, sys
from pathlib import Path
root=Path(sys.argv[1]); work=root/'work'; work.mkdir(); source=root/'source'; source.mkdir()
(source/'dist').mkdir(); (source/'dist/payload').write_text('owned outer output')
report=root/'report'; report.mkdir(); artifact=root/'artifact'; artifact.mkdir()
module=ast.parse(sys.stdin.read()); helpers=[node for node in module.body if isinstance(node,ast.FunctionDef) and node.name in ['dump','cleanup']]
scope=dict(Path=Path,json=json,subprocess=subprocess,WORK=work,SOURCE=source,REPORT=report,ARTIFACT=artifact,child=None)
exec(compile(ast.Module(body=helpers,type_ignores=[]),'<cleanup>','exec'),scope);scope['cleanup']()
assert work.exists() and (source/'dist/payload').is_file()
assert not (report/'cleanup.json').exists()
receipt=json.loads((report/'controller-cleanup.json').read_text())
assert receipt['directChildStopped'] is True and receipt['filesystemTeardown']=='outer-owner-after-group-drain'
`, root], { input: preparedController(template) });
}));
