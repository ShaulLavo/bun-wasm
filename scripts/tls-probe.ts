import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

type Paths = { root: string; ca: string; unknownCa: string; key: string; cert: string; expiredKey: string; expiredCert: string };
type Case = { name: string; version: "1.2" | "1.3"; ca: string; cert: string; key: string; expectFailure: boolean };
type CaseResult = { name: string; status: number; elapsedMs: number; stderr: string; serverError: string };

const root = resolve(import.meta.dir, "..");
const source = arg("--source") ?? process.env.BUNWASM_BORINGSSL_SOURCE ?? join(root, "vendor/boringssl");
const build = arg("--build") ?? process.env.BUNWASM_BORINGSSL_BUILD ?? "/work/tmp/bun-wasm-tls-probe-build";
const output = arg("--output") ?? "/work/reports/wave-20261101/bun-tls/G0";
const probe = join(output, "tls-probe.wasm");
const entropyProbe = join(output, "tls-probe-fail-entropy.wasm");
const baseline = join(output, "tls-probe-baseline.wasm");

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

function command(executable: string, args: string[], options: Parameters<typeof spawnSync>[2] = {}): Buffer {
  const result = spawnSync(executable, args, { ...options, encoding: "buffer" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${executable} ${args.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout;
}

function openssl(args: string[], cwd: string): void {
  command("openssl", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
}

function writeConfig(paths: Paths): void {
  const config = `[req]\ndistinguished_name=req\n[ca]\ndefault_ca=CA_default\n[CA_default]\ndatabase=${paths.root}/index.txt\nserial=${paths.root}/serial\nnew_certs_dir=${paths.root}/newcerts\ncertificate=${paths.root}/ca.pem\nprivate_key=${paths.root}/ca.key\ndefault_md=sha256\npolicy=policy\nunique_subject=no\n[policy]\ncommonName=supplied\n`;
  writeFileSync(join(paths.root, "openssl.cnf"), config);
  writeFileSync(join(paths.root, "index.txt"), "");
  writeFileSync(join(paths.root, "serial"), "1000\n");
  mkdirSync(join(paths.root, "newcerts"));
}

function createCertificates(directory: string): Paths {
  mkdirSync(directory, { recursive: true });
  const paths: Paths = {
    root: directory,
    ca: join(directory, "ca.pem"),
    unknownCa: join(directory, "unknown-ca.pem"),
    key: join(directory, "leaf.key"),
    cert: join(directory, "leaf.pem"),
    expiredKey: join(directory, "expired.key"),
    expiredCert: join(directory, "expired.pem"),
  };
  writeConfig(paths);
  openssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(directory, "ca.key"), "-out", paths.ca, "-subj", "/CN=TLS Probe CA", "-days", "2", "-addext", "basicConstraints=critical,CA:TRUE,pathlen:1", "-addext", "keyUsage=critical,keyCertSign,cRLSign"], directory);
  openssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(directory, "unknown-ca.key"), "-out", paths.unknownCa, "-subj", "/CN=Unknown TLS Probe CA", "-days", "2"], directory);
  for (const [key, csr, cert] of [[paths.key, "leaf.csr", paths.cert], [paths.expiredKey, "expired.csr", paths.expiredCert]] as const) {
    openssl(["req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", join(directory, csr), "-subj", "/CN=tls-probe.test"], directory);
  }
  writeFileSync(join(directory, "leaf.ext"), "subjectAltName=DNS:tls-probe.test\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n");
  openssl(["x509", "-req", "-in", join(directory, "leaf.csr"), "-CA", paths.ca, "-CAkey", join(directory, "ca.key"), "-CAcreateserial", "-out", paths.cert, "-days", "2", "-extfile", join(directory, "leaf.ext")], directory);
  openssl(["ca", "-batch", "-config", join(directory, "openssl.cnf"), "-startdate", "20200101000000Z", "-enddate", "20200102000000Z", "-in", join(directory, "expired.csr"), "-out", paths.expiredCert], directory);
  return paths;
}

function configureBuild(): void {
  command("cmake", ["-S", source, "-B", build, "-G", "Ninja", "-DCMAKE_TOOLCHAIN_FILE=" + join(root, "jsc/wasi-jsc.cmake"), "-DCMAKE_BUILD_TYPE=MinSizeRel", "-DOPENSSL_NO_ASM=1", "-DBUILD_TESTING=OFF", "-DCMAKE_C_FLAGS=-DOPENSSL_NO_THREADS_CORRUPT_MEMORY_AND_LEAK_SECRETS_IF_THREADED -DOPENSSL_NO_SOCK", "-DCMAKE_CXX_FLAGS=-DOPENSSL_NO_THREADS_CORRUPT_MEMORY_AND_LEAK_SECRETS_IF_THREADED -DOPENSSL_NO_SOCK"], { stdio: "inherit" });
  command("ninja", ["-C", build, "-j", "2", "crypto", "ssl"], { stdio: "inherit" });
}

function compile(binary: string, extra: string[] = [], input?: string): void {
  const sdk = process.env.WASI_SDK_PATH;
  const sysroot = process.env.BUN_WASM_SYSROOT;
  if (!sdk || !sysroot) throw new Error("source env.sh before running the probe");
  const args = ["--target=wasm32-wasip1", "-O2", "-fno-exceptions", "-fno-rtti", "--sysroot=" + sysroot, "-I" + join(source, "include"), join(root, "tests/native/tls-probe.cpp"), ...extra, join(build, "libssl.a"), join(build, "libcrypto.a"), "-o", binary];
  const result = spawnSync(join(sdk, "bin/clang++"), args, { input, encoding: "utf8", stdio: input === undefined ? "inherit" : ["pipe", "inherit", "inherit"] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("tls probe compilation failed");
}

function compileBaseline(binary: string): void {
  const sdk = process.env.WASI_SDK_PATH;
  const sysroot = process.env.BUN_WASM_SYSROOT;
  if (!sdk || !sysroot) throw new Error("source env.sh before running the probe");
  const input = "#include <cstdio>\nint main() { std::puts(\"baseline\"); }\n";
  const args = ["--target=wasm32-wasip1", "-O2", "-fno-exceptions", "-fno-rtti", "--sysroot=" + sysroot, "-x", "c++", "-", "-o", binary];
  const result = spawnSync(join(sdk, "bin/clang++"), args, { input, encoding: "utf8", stdio: ["pipe", "inherit", "inherit"] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("baseline compilation failed");
}

function strippedSize(binary: string, name: string): { raw: number; stripped: number; compressed: number; sha256: string } {
  const stripped = join(output, name + ".stripped.wasm");
  command("wasm-tools", ["strip", binary, "-o", stripped]);
  const bytes = readFileSync(stripped);
  const gzip = command("gzip", ["-9", "-c", stripped]);
  return { raw: readFileSync(binary).byteLength, stripped: bytes.byteLength, compressed: gzip.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
}

function serverCode(): string {
  return `import { readFileSync } from "node:fs"; import { createServer } from "node:tls"; const [key, cert, minVersion, maxVersion] = process.argv.slice(1); const server = createServer({ key: readFileSync(key), cert: readFileSync(cert), ALPNProtocols: ["probe/1", "http/1.1"], minVersion, maxVersion }, socket => { socket.on("error", () => {}); socket.once("data", data => socket.end(data)); }); server.on("tlsClientError", error => process.stderr.write(String(error) + "\\n")); server.listen(0, "127.0.0.1", () => process.stdout.write(String(server.address().port) + "\\n"));`;
}

async function startServer(cert: string, key: string, version: string): Promise<{ child: ReturnType<typeof spawn>; port: number }> {
  const child = spawn(process.env.NODE ?? "node", ["--input-type=module", "-e", serverCode(), key, cert, version, version], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const port = await new Promise<number>((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error("native server did not start")), 10_000);
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const value = Number(output.trim().split("\n")[0]);
      if (!Number.isInteger(value) || value <= 0) return;
      clearTimeout(timer);
      resolvePromise(value);
    });
    child.once("error", reject);
  });
  return { child, port };
}

function frame(data: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(data.byteLength);
  return Buffer.concat([header, data]);
}

async function runCase(binary: string, paths: Paths, testCase: Case): Promise<CaseResult> {
  const server = await startServer(testCase.cert, testCase.key, testCase.version);
  const started = performance.now();
  const child = spawn("wasmtime", ["run", "--dir", paths.root + "::/certs", binary, "--ca", "/certs/" + testCase.ca.slice(paths.root.length + 1), "--name", "tls-probe.test", "--alpn", "probe/1,http/1.1", "--version", testCase.version, ...(testCase.expectFailure ? ["--expect-failure"] : [])], { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = Buffer.alloc(0);
  let stderr = "";
  let serverError = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  server.child.stderr.on("data", (chunk: Buffer) => { serverError += chunk.toString(); });
  const socket = await new Promise<import("node:net").Socket>((resolvePromise, reject) => {
    const connection = connect(server.port, "127.0.0.1");
    connection.once("connect", () => resolvePromise(connection));
    connection.once("error", reject);
  });
  let pending = Buffer.alloc(0);
  const consume = (): void => {
    while (pending.byteLength >= 4) {
      const size = pending.readUInt32BE(0);
      if (pending.byteLength < size + 4) return;
      const payload = pending.subarray(4, size + 4);
      pending = pending.subarray(size + 4);
      if (payload.byteLength === 0) socket.end();
      else socket.write(payload);
    }
  };
  child.stdout.on("data", (chunk: Buffer) => { stdout = Buffer.concat([stdout, chunk]); pending = Buffer.concat([pending, chunk]); consume(); });
  socket.on("data", (chunk: Buffer) => { if (child.stdin.writable) child.stdin.write(frame(chunk)); });
  socket.on("end", () => { if (child.stdin.writable) child.stdin.end(frame(Buffer.alloc(0))); });
  const status = await new Promise<number>(resolvePromise => child.once("close", code => resolvePromise(code ?? 1)));
  socket.destroy();
  server.child.kill("SIGTERM");
  await new Promise<void>(resolvePromise => server.child.once("close", () => resolvePromise()));
  return { name: testCase.name, status, elapsedMs: performance.now() - started, stderr: stderr + `stdoutBytes=${stdout.byteLength}`, serverError };
}

async function main(): Promise<void> {
  mkdirSync(output, { recursive: true });
  configureBuild();
  compile(probe);
  compile(entropyProbe, ["-DTLS_PROBE_FAIL_ENTROPY"]);
  compileBaseline(baseline);
  const sizes = { baseline: strippedSize(baseline, "baseline"), tls: strippedSize(probe, "tls"), entropy: strippedSize(entropyProbe, "entropy") };
  const certs = createCertificates(join(output, "certs"));
  const cases: Case[] = [
    { name: "tls12-valid", version: "1.2", ca: certs.ca, cert: certs.cert, key: certs.key, expectFailure: false },
    { name: "tls13-valid", version: "1.3", ca: certs.ca, cert: certs.cert, key: certs.key, expectFailure: false },
    { name: "unknown-ca-rejected", version: "1.3", ca: certs.unknownCa, cert: certs.cert, key: certs.key, expectFailure: true },
    { name: "expired-peer-rejected", version: "1.3", ca: certs.ca, cert: certs.expiredCert, key: certs.expiredKey, expectFailure: true },
  ];
  const results: CaseResult[] = [];
  for (const testCase of cases) results.push(await runCase(probe, certs, testCase));
  const entropy = spawnSync("wasmtime", ["run", "--dir", certs.root + "::/certs", entropyProbe, "--ca", "/certs/ca.pem", "--name", "tls-probe.test"], { encoding: "utf8", timeout: 10_000 });
  const imports = command("wasm-tools", ["print", "--skeleton", probe]).toString();
  const controls = { importsNoSocketsOrThreads: !/(sock_|pthread_|clock_time_get)/.test(imports), randomGetImported: imports.includes("random_get"), entropyFailureNonzero: entropy.status !== 0, valid: results.every(result => result.status === 0) };
  const report = { source, build, boringSslPin: "41bf9b59c2ebf277a7aa427e1ecad5cc80dd4d4f", sourceSha256: createHash("sha256").update(readFileSync(join(source, "include/openssl/ssl.h"))).digest("hex"), flags: ["OPENSSL_NO_ASM", "OPENSSL_NO_THREADS_CORRUPT_MEMORY_AND_LEAK_SECRETS_IF_THREADED", "OPENSSL_NO_SOCK", "split", "wasm32-wasip1"], sizes, results, entropy: { status: entropy.status, stderr: entropy.stderr }, controls, generatedAt: new Date().toISOString() };
  writeFileSync(join(output, "result.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
  if (!controls.valid || !controls.importsNoSocketsOrThreads || !controls.randomGetImported || !controls.entropyFailureNonzero) process.exitCode = 1;
}

await main();
