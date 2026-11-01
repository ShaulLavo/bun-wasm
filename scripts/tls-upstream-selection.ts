import { resolve } from "node:path";

export const UPSTREAM_COMMIT = "9510e74152073d850a18758ca41114d8f214ffa6";
export const UPSTREAM_VERSION = "1.4.4";

export type SourceClassification = "original" | "ported" | "deferred";
export type ExecutionStatus = "not-executed" | "passed" | "failed";

type LicenseNotice = "present" | "absent-in-blob";

export interface CaseLedgerEntry {
  readonly id: string;
  readonly label: string;
  readonly sourcePath: string;
  readonly classification: SourceClassification;
  readonly count: number;
  readonly sourceLines: readonly [number, number];
  readonly reason: string;
  readonly execution: ExecutionStatus;
}

export interface UpstreamFileEntry {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly gitBlobSha1: string;
  readonly license: { readonly spdx: "MIT"; readonly notice: LicenseNotice; readonly attribution: string };
  readonly classification: SourceClassification;
  readonly reason: string;
  readonly cases: readonly CaseLedgerEntry[];
}

export interface ExecutionEvidence {
  readonly caseId: string;
  readonly status: Exclude<ExecutionStatus, "not-executed">;
  readonly classification: SourceClassification;
  readonly sourceSha256: string;
  readonly runner: "bun-guest" | "native-oracle";
  readonly qualification: "guest" | "oracle-only";
  readonly command: string;
}

export interface TlsUpstreamSelection {
  readonly schema: 1;
  readonly upstream: { readonly repository: "oven-sh/bun"; readonly commit: string; readonly version: string; readonly sourceRoot: "test" };
  readonly source: { readonly mode: "git-show"; readonly reference: string };
  readonly files: readonly UpstreamFileEntry[];
  readonly executionEvidence: readonly ExecutionEvidence[];
}

interface ExpectedFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly gitBlobSha1: string;
  readonly license: UpstreamFileEntry["license"];
  readonly classification: SourceClassification;
  readonly reason: string;
  readonly cases: readonly Omit<CaseLedgerEntry, "sourcePath" | "execution">[];
}

const expectedFiles: readonly ExpectedFile[] = [
  {
    path: "test/js/node/test/parallel/test-tls-check-server-identity.js",
    bytes: 11481,
    sha256: "4df4b3f170b600d36e47bf3958fbb066aaa42cba3d03a4d73783b20277848a3c",
    gitBlobSha1: "e21f39ccc763417d0de83f90eb7128cdf6c1c78f",
    license: { spdx: "MIT", notice: "present", attribution: "Joyent, Inc. and other Node contributors" },
    classification: "original",
    reason: "Pure tls.checkServerIdentity assertions; retain as an unmodified identity oracle when the harness permits.",
    cases: [caseRecord("identity.all-cases", "DNS, IP, wildcard, SAN, URI and IDNA identity assertions", 59, [33, 428], "original", "The source array contains 59 complete identity cases and has no server fixture." )],
  },
  {
    path: "test/js/node/test/parallel/test-tls-connect-given-socket.js",
    bytes: 2761,
    sha256: "6d9af14f2f7bbc9e9240e6a487b43d2b37e28e05600d23038bc1ed66e4945b27",
    gitBlobSha1: "f25cf4582d59b1930257f203c2c74fa4f81d5019",
    license: { spdx: "MIT", notice: "present", attribution: "Joyent, Inc. and other Node contributors" },
    classification: "ported",
    reason: "Port client ownership assertions to an external native TLS server; the original guest-created TLS server is not a pass.",
    cases: [
      caseRecord("given-socket.immediate-death", "Immediate-death connected socket is destroyed after wrapping", 1, [64, 66], "ported", "Use an external native TLS fixture."),
      caseRecord("given-socket.outliving", "Connecting socket outlives the raw connect callback", 1, [68, 73], "ported", "Keep raw and TLS ownership separate."),
      caseRecord("given-socket.connected", "Already-connected net.Socket handoff", 1, [76, 79], "ported", "Use a connected net.Socket against the external fixture."),
      caseRecord("given-socket.pending", "Pending net.Socket handoff", 1, [81, 83], "ported", "Use a connecting net.Socket against the external fixture."),
    ],
  },
  {
    path: "test/js/node/test/parallel/test-tls-connect-abort-controller.js",
    bytes: 2835,
    sha256: "626f1148b8e638785a8d626d4dda53d03c6aad13ded4c526ad49f1b8722b55c1",
    gitBlobSha1: "6ee0f2bb688b67e2a5418b330af8a1b8ee51a222",
    license: { spdx: "MIT", notice: "absent-in-blob", attribution: "Node.js checked-in test copy" },
    classification: "ported",
    reason: "Port abort timing and listener cleanup to an external native TLS server; replace only the server setup.",
    cases: [
      caseRecord("abort.post", "Abort after tls.connect", 1, [32, 39], "ported", "Assert AbortError and listener cleanup."),
      caseRecord("abort.pre", "Abort before tls.connect", 1, [41, 48], "ported", "Assert no abort listener is installed."),
      caseRecord("abort.next-turn", "Abort on the next turn", 1, [50, 57], "ported", "Assert the pending connection is closed."),
      caseRecord("abort.constructor-pre", "TLSSocket constructor with pre-aborted signal", 1, [59, 66], "ported", "Assert constructor cleanup."),
      caseRecord("abort.constructor-post", "TLSSocket constructor aborted after creation", 1, [68, 75], "ported", "Assert listener removal."),
      caseRecord("abort.constructor-next-turn", "TLSSocket constructor aborted on the next turn", 1, [77, 84], "ported", "Assert next-turn cleanup."),
    ],
  },
  {
    path: "test/js/node/test/parallel/test-tls-connect-hwm-option.js",
    bytes: 1336,
    sha256: "5fd299b641b8ed47065b55c0ba30bccd580639d61a4918e003ed7d44d0664928",
    gitBlobSha1: "ce86e238809ba439cea3fb305627755109820b78",
    license: { spdx: "MIT", notice: "absent-in-blob", attribution: "Node.js checked-in test copy" },
    classification: "ported",
    reason: "Port high-water-mark assertions and bounded transfer to an external native TLS server.",
    cases: [
      caseRecord("hwm.explicit", "Explicit highWaterMark", 1, [25, 32], "ported", "Preserve the 128000-byte assertion."),
      caseRecord("hwm.undefined", "Undefined highWaterMark", 1, [35, 42], "ported", "Preserve the platform default assertion."),
      caseRecord("hwm.zero", "Zero highWaterMark", 1, [45, 52], "ported", "Preserve the zero-byte assertion."),
    ],
  },
  {
    path: "test/js/node/test/parallel/test-tls-client-verify.js",
    bytes: 4056,
    sha256: "9db56bbcc5c406365c4669619bb7522585b700efe250aa152084e7d1d898fc59",
    gitBlobSha1: "547127943311925221973d2a12922c1515bdd58c",
    license: { spdx: "MIT", notice: "present", attribution: "Joyent, Inc. and other Node contributors" },
    classification: "ported",
    reason: "Port CA selection and client identity vectors with fresh certificates; historical fixture files are not copied.",
    cases: [
      caseRecord("client-verify.ca1", "CA 1 trusts only the CA 1 server", 3, [32, 39], "ported", "One passing and two rejecting server certificates."),
      caseRecord("client-verify.empty-ca", "Explicit empty CA rejects every server", 3, [41, 48], "ported", "Empty CA is an intentional no-trust vector."),
      caseRecord("client-verify.ca1-ca2", "CA 1 plus CA 2 trusts two server chains", 3, [50, 57], "ported", "One server remains rejected."),
    ],
  },
  {
    path: "test/js/node/test/parallel/test-tls-connect-stream-writes.js",
    bytes: 1557,
    sha256: "d8f5f90398d8d2ce4a034fd18d4a91a0f023a644a51cc9246c8353c1138c78ef",
    gitBlobSha1: "001fe985800f286a4950842da5be339b961fdee6",
    license: { spdx: "MIT", notice: "absent-in-blob", attribution: "Node.js checked-in test copy" },
    classification: "deferred",
    reason: "The complete file wraps an arbitrary Duplex and is deferred as a whole; retain a separate net.Socket WANT/short-write regression.",
    cases: [
      caseRecord("stream-writes.arbitrary-duplex", "Arbitrary Duplex wrapper and fifty writes", 1, [33, 59], "deferred", "No whole-file pass: the supported socket contract is narrower."),
      caseRecord("stream-writes.net-socket-want", "Required net.Socket short-write/WANT regression", 1, [25, 30], "ported", "Separate supported net.Socket coverage; this does not make the original file pass."),
    ],
  },
  {
    path: "test/js/node/tls/node-tls-connect-hostname-verification.test.ts",
    bytes: 23003,
    sha256: "28a3a156bf70cece70c4f1df924bca7c5ec665d3c3ed7976f8cc6c58e31469e1",
    gitBlobSha1: "2f0219de2e3fca4da5b38219f90e421ade25fde0",
    license: { spdx: "MIT", notice: "absent-in-blob", attribution: "Bun checked-in Node TLS test copy" },
    classification: "ported",
    reason: "Census all 20 test declarations; port only outbound/default-policy and supported identity cases, and defer server/native-dependent cases.",
    cases: [
      caseRecord("hostname.default-policy", "Default servername and rejectUnauthorized policy", 4, [31, 109], "ported", "Outbound client policy cases."),
      caseRecord("hostname.wrapped-ip", "Existing socket IP and zone-id identity", 5, [139, 264], "ported", "Connected socket identity cases."),
      caseRecord("hostname.callback-consumers", "Callback this binding through HTTPS and HTTP/2 consumers", 5, [344, 401], "deferred", "Consumer server/native prerequisites are outside this source lane."),
      caseRecord("hostname.bun-constructor", "Bun-only TLSSocket constructor callback cases", 2, [413, 435], "deferred", "Requires the separate server/native harness."),
      caseRecord("hostname.altname-reporting", "Bun altname escaping reports", 3, [489, 518], "deferred", "Requires the Bun native fixture and error surface."),
      caseRecord("hostname.connected-mismatch", "Connected hostname mismatch and explicit servername", 1, [521, 581], "ported", "Outbound identity policy only."),
    ],
  },
  {
    path: "test/js/node/tls/node-tls-upgrade.test.ts",
    bytes: 16243,
    sha256: "1c46c4b8512800ad27b63fe262e564c24004405ef5dbf8e9f1ef2451de6b3f4e",
    gitBlobSha1: "e41a1cdc8629ab446eec03b15ce9dbbb3468a1b5",
    license: { spdx: "MIT", notice: "absent-in-blob", attribution: "Bun checked-in Node TLS test copy" },
    classification: "ported",
    reason: "Census all 20 expanded cases; port supported net.Socket ownership and byte-transfer cases, while deferring arbitrary Duplex and server-side takeover cases.",
    cases: [
      caseRecord("upgrade.paused-backpressure", "Paused socket upgrade and repeated backpressure", 1, [9, 64], "ported", "External native TLS echo fixture."),
      caseRecord("upgrade.readable-options", "Readable/onread/no-reader wrapped socket options", 3, [67, 112], "ported", "Assert TLS bytes stay off the raw socket."),
      caseRecord("upgrade.starttls-data", "STARTTLS data listener ownership", 1, [114, 152], "ported", "Required connected-socket ownership case."),
      caseRecord("upgrade.connected-wrap", "Connected net.Socket wrap", 1, [169, 209], "ported", "Supported outbound socket case."),
      caseRecord("upgrade.pending-wrap", "Pending net.Socket wrap", 1, [169, 209], "ported", "Supported outbound socket case."),
      caseRecord("upgrade.duplex-wrap", "Arbitrary Duplex and constructor wrapper", 2, [169, 209], "deferred", "Arbitrary Duplex is outside the supported transport contract."),
      caseRecord("upgrade.shutdown-transfer", "end/destroySoon shutdown takeover", 2, [217, 262], "ported", "Preserve FIN and close ownership."),
      caseRecord("upgrade.same-tick-finish", "Connected and connecting same-tick FIN", 2, [264, 292], "ported", "Preserve pending socket ownership."),
      caseRecord("upgrade.accepted-clienthello", "Accepted socket ClientHello handoff", 2, [311, 351], "deferred", "Server-side native TLS is not in this lane."),
      caseRecord("upgrade.paused-clienthello", "Paused accepted ClientHello handoff", 1, [353, 375], "deferred", "Server-side native TLS is not in this lane."),
      caseRecord("upgrade.tls-over-tls", "TLS over TLS paused handoff", 1, [376, 403], "deferred", "Nested arbitrary Duplex/server behavior is deferred."),
      caseRecord("upgrade.ref-unref", "ref/unref ownership", 2, [404, 429], "deferred", "Process lifecycle ownership needs the separate runtime gate."),
      caseRecord("upgrade.parent-link", "Wrapped socket parent link", 1, [430, 443], "ported", "Socket ownership metadata only."),
    ],
  },
];

function caseRecord(id: string, label: string, count: number, sourceLines: readonly [number, number], classification: SourceClassification, reason: string): Omit<CaseLedgerEntry, "sourcePath" | "execution"> {
  return { id, label, count, sourceLines, classification, reason };
}

function git(checkout: string, args: readonly string[], binary = false): string | Uint8Array {
  const result = Bun.spawnSync(["git", "-C", checkout].concat(args));
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`);
  return binary ? result.stdout : result.stdout.toString().trim();
}

function stringField(value: Record<string, unknown>, key: string): string {
  const field = value[key];
  if (typeof field !== "string" || field.length === 0) throw new Error(`Invalid string field: ${key}`);
  return field;
}

function numberField(value: Record<string, unknown>, key: string): number {
  const field = value[key];
  if (typeof field !== "number" || !Number.isSafeInteger(field) || field < 0) throw new Error(`Invalid integer field: ${key}`);
  return field;
}

function recordField(value: Record<string, unknown>, key: string): Record<string, unknown> {
  const field = value[key];
  if (!isRecord(field)) throw new Error(`Invalid object field: ${key}`);
  return field;
}

function arrayField(value: Record<string, unknown>, key: string): readonly unknown[] {
  const field = value[key];
  if (!Array.isArray(field)) throw new Error(`Invalid array field: ${key}`);
  return field;
}

function objectValue(value: unknown, name: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`Invalid ${name}`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function classification(value: unknown): SourceClassification {
  if (value === "original" || value === "ported" || value === "deferred") return value;
  throw new Error(`Invalid source classification: ${String(value)}`);
}

function execution(value: unknown): ExecutionStatus {
  if (value === "not-executed" || value === "passed" || value === "failed") return value;
  throw new Error(`Invalid execution status: ${String(value)}`);
}

function parseCase(value: unknown, sourcePath: string): CaseLedgerEntry {
  const item = objectValue(value, "case entry");
  const lines = arrayField(item, "sourceLines");
  const first = lines[0];
  const second = lines[1];
  if (lines.length !== 2 || typeof first !== "number" || typeof second !== "number" || !Number.isSafeInteger(first) || !Number.isSafeInteger(second) || first < 1 || second < 1) throw new Error(`Invalid source lines for ${sourcePath}`);
  const result = {
    id: stringField(item, "id"),
    label: stringField(item, "label"),
    sourcePath,
    classification: classification(item.classification),
    count: numberField(item, "count"),
    sourceLines: [first, second],
    reason: stringField(item, "reason"),
    execution: execution(item.execution),
  } satisfies CaseLedgerEntry;
  if (result.sourceLines[0] > result.sourceLines[1]) throw new Error(`Reversed source lines for ${result.id}`);
  return result;
}

function parseFile(value: unknown): UpstreamFileEntry {
  const item = objectValue(value, "file entry");
  const path = stringField(item, "path");
  const license = recordField(item, "license");
  const notice = stringField(license, "notice");
  if (notice !== "present" && notice !== "absent-in-blob") throw new Error(`Invalid license notice for ${path}`);
  const cases = arrayField(item, "cases").map(value => parseCase(value, path));
  return {
    path,
    bytes: numberField(item, "bytes"),
    sha256: stringField(item, "sha256"),
    gitBlobSha1: stringField(item, "gitBlobSha1"),
    license: { spdx: "MIT", notice, attribution: stringField(license, "attribution") },
    classification: classification(item.classification),
    reason: stringField(item, "reason"),
    cases,
  };
}

function parseEvidence(value: unknown): ExecutionEvidence {
  const item = objectValue(value, "execution evidence");
  const status = stringField(item, "status");
  if (status !== "passed" && status !== "failed") throw new Error(`Invalid evidence status: ${status}`);
  const runner = stringField(item, "runner");
  if (runner !== "bun-guest" && runner !== "native-oracle") throw new Error(`Invalid evidence runner: ${runner}`);
  const qualification = stringField(item, "qualification");
  if (qualification !== "guest" && qualification !== "oracle-only") throw new Error(`Invalid evidence qualification: ${qualification}`);
  return {
    caseId: stringField(item, "caseId"),
    status,
    classification: classification(item.classification),
    sourceSha256: stringField(item, "sourceSha256"),
    runner,
    qualification,
    command: stringField(item, "command"),
  };
}

function expectedFile(path: string): ExpectedFile {
  const file = expectedFiles.find(candidate => candidate.path === path);
  if (!file) throw new Error(`Unexpected selected path: ${path}`);
  return file;
}

function checkSafePath(path: string): void {
  if (path.startsWith("/") || path.includes("\\") || path.split("/").some(part => part === "" || part === "." || part === "..") || !path.startsWith("test/")) throw new Error(`Unsafe upstream path: ${path}`);
}

function checkExpectedFile(file: UpstreamFileEntry): void {
  checkSafePath(file.path);
  const expected = expectedFile(file.path);
  if (file.bytes !== expected.bytes || file.sha256 !== expected.sha256 || file.gitBlobSha1 !== expected.gitBlobSha1) throw new Error(`Pinned source hash mismatch: ${file.path}`);
  if (file.classification !== expected.classification || file.reason !== expected.reason) throw new Error(`Pinned source classification mismatch: ${file.path}`);
  if (JSON.stringify(file.license) !== JSON.stringify(expected.license)) throw new Error(`Pinned source license mismatch: ${file.path}`);
  if (file.cases.length !== expected.cases.length) throw new Error(`Pinned case census mismatch: ${file.path}`);
  file.cases.forEach((entry, index) => {
    const wanted = expected.cases[index]!;
    if (entry.id !== wanted.id || entry.count !== wanted.count || entry.classification !== wanted.classification || entry.reason !== wanted.reason) throw new Error(`Pinned case metadata mismatch: ${entry.id}`);
    if (entry.execution !== "not-executed") throw new Error(`Selection metadata cannot claim execution: ${entry.id}`);
  });
}

export function validateSelectionDocument(value: unknown): TlsUpstreamSelection {
  const item = objectValue(value, "selection document");
  if (numberField(item, "schema") !== 1) throw new Error("Unsupported selection schema");
  const upstream = recordField(item, "upstream");
  if (stringField(upstream, "repository") !== "oven-sh/bun" || stringField(upstream, "commit") !== UPSTREAM_COMMIT || stringField(upstream, "version") !== UPSTREAM_VERSION || stringField(upstream, "sourceRoot") !== "test") throw new Error("Selection is not pinned to Bun 1.4.4");
  const source = recordField(item, "source");
  if (stringField(source, "mode") !== "git-show" || stringField(source, "reference") !== UPSTREAM_COMMIT) throw new Error("Selection source is not the exact pinned git-show reference");
  const files = arrayField(item, "files").map(parseFile);
  if (files.length !== expectedFiles.length) throw new Error("Selection does not contain exactly the eight required files");
  const filePaths = new Set<string>();
  for (const file of files) {
    if (filePaths.has(file.path)) throw new Error(`Duplicate selected path: ${file.path}`);
    filePaths.add(file.path);
    checkExpectedFile(file);
  }
  if (expectedFiles.some(file => !filePaths.has(file.path))) throw new Error("Selection omitted a required pinned file");
  collectCases(files);
  const evidence = arrayField(item, "executionEvidence").map(parseEvidence);
  validateEvidence(evidence, files);
  return { schema: 1, upstream: { repository: "oven-sh/bun", commit: UPSTREAM_COMMIT, version: UPSTREAM_VERSION, sourceRoot: "test" }, source: { mode: "git-show", reference: UPSTREAM_COMMIT }, files, executionEvidence: evidence };
}

function validateEvidence(evidence: readonly ExecutionEvidence[], files: readonly UpstreamFileEntry[]): void {
  const cases = collectCases(files);
  const seen = new Set<string>();
  for (const item of evidence) {
    if (seen.has(item.caseId)) throw new Error(`Duplicate execution evidence: ${item.caseId}`);
    seen.add(item.caseId);
    const selected = cases.get(item.caseId);
    if (!selected) throw new Error(`Execution evidence references unknown case: ${item.caseId}`);
    const source = files.find(file => file.path === selected.sourcePath);
    if (!source || item.sourceSha256 !== source.sha256) throw new Error(`Execution evidence source hash mismatch: ${item.caseId}`);
    if (item.classification !== selected.classification) throw new Error(`Execution evidence classification mismatch: ${item.caseId}`);
    if (selected.classification === "deferred") throw new Error(`Deferred case cannot have execution evidence: ${item.caseId}`);
    if (item.runner === "native-oracle" && item.qualification !== "oracle-only") throw new Error(`Native oracle evidence must be oracle-only: ${item.caseId}`);
    if (item.runner === "bun-guest" && item.qualification !== "guest") throw new Error(`Bun guest evidence must be guest-qualified: ${item.caseId}`);
    if (selected.classification === "original" && item.qualification !== "oracle-only") throw new Error(`Original identity cases are oracle-only: ${item.caseId}`);
  }
}

function collectCases(files: readonly UpstreamFileEntry[]): Map<string, CaseLedgerEntry> {
  const cases = new Map<string, CaseLedgerEntry>();
  for (const file of files) registerCases(cases, file);
  return cases;
}

function registerCases(cases: Map<string, CaseLedgerEntry>, file: UpstreamFileEntry): void {
  for (const entry of file.cases) {
    if (cases.has(entry.id)) throw new Error(`Duplicate case ID: ${entry.id}`);
    cases.set(entry.id, entry);
  }
}

function sha256(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function selectFile(checkout: string, path: string): UpstreamFileEntry {
  const expected = expectedFile(path);
  checkSafePath(path);
  const kind = String(git(checkout, ["cat-file", "-t", `${UPSTREAM_COMMIT}:${path}`]));
  if (kind !== "blob") throw new Error(`Pinned source is not a complete regular blob: ${path}`);
  const blob = String(git(checkout, ["rev-parse", `${UPSTREAM_COMMIT}:${path}`]));
  const bytes = git(checkout, ["show", "--format=", "--no-ext-diff", `${UPSTREAM_COMMIT}:${path}`], true);
  if (!(bytes instanceof Uint8Array)) throw new Error(`git show did not return bytes: ${path}`);
  if (bytes.byteLength !== expected.bytes || sha256(bytes) !== expected.sha256 || blob !== expected.gitBlobSha1) throw new Error(`Pinned source changed or is unavailable: ${path} (bytes=${bytes.byteLength}/${expected.bytes}, sha256=${sha256(bytes)}/${expected.sha256}, blob=${blob}/${expected.gitBlobSha1})`);
  return {
    path,
    bytes: bytes.byteLength,
    sha256: sha256(bytes),
    gitBlobSha1: blob,
    license: expected.license,
    classification: expected.classification,
    reason: expected.reason,
    cases: expected.cases.map(entry => selectedCase(path, entry)),
  };
}

function selectedCase(sourcePath: string, entry: ExpectedFile["cases"][number]): CaseLedgerEntry {
  return { ...entry, sourcePath, execution: "not-executed" };
}

export function selectUpstream(checkout: string, reference = UPSTREAM_COMMIT): TlsUpstreamSelection {
  const root = resolve(checkout);
  if (!/^[0-9a-f]{40}$/.test(reference)) throw new Error(`Upstream reference must be a full commit: ${UPSTREAM_COMMIT}`);
  const resolved = String(git(root, ["rev-parse", "--verify", `${reference}^{commit}`]));
  if (reference !== UPSTREAM_COMMIT || resolved !== UPSTREAM_COMMIT) throw new Error(`Upstream reference must resolve exactly to ${UPSTREAM_COMMIT}`);
  const files = expectedFiles.map(file => selectFile(root, file.path));
  return validateSelectionDocument({
    schema: 1,
    upstream: { repository: "oven-sh/bun", commit: UPSTREAM_COMMIT, version: UPSTREAM_VERSION, sourceRoot: "test" },
    source: { mode: "git-show", reference: UPSTREAM_COMMIT },
    files,
    executionEvidence: [],
  });
}

interface CliOptions { readonly checkout: string; readonly reference: string; readonly output: string | undefined; readonly evidence: string | undefined }

function cliOptions(argv: readonly string[]): CliOptions {
  let checkout: string | undefined;
  let reference = UPSTREAM_COMMIT;
  let output: string | undefined;
  let evidence: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    const value = argv[index + 1];
    if (option === "--help") throw new Error("usage: bun scripts/tls-upstream-selection.ts --checkout <bun-checkout> [--reference <commit>] [--output <json>] [--evidence <json>]");
    if (option === "--checkout") checkout = value;
    else if (option === "--reference") reference = value ?? "";
    else if (option === "--output") output = value;
    else if (option === "--evidence") evidence = value;
    else throw new Error(`Unknown option: ${String(option)}`);
    if (option?.startsWith("--")) index += 1;
  }
  if (!checkout) throw new Error("--checkout is required");
  return { checkout, reference, output, evidence };
}

export async function runCli(argv: readonly string[]): Promise<TlsUpstreamSelection> {
  const options = cliOptions(argv);
  const selection = selectUpstream(options.checkout, options.reference);
  const withEvidence = options.evidence === undefined ? selection : validateSelectionDocument({ ...selection, executionEvidence: await Bun.file(options.evidence).json() });
  const encoded = `${JSON.stringify(withEvidence, null, 2)}\n`;
  if (options.output) await Bun.write(options.output, encoded);
  else process.stdout.write(encoded);
  return withEvidence;
}

if (import.meta.main) {
  runCli(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
