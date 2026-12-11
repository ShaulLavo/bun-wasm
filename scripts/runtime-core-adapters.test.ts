import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { createHash } from "node:crypto";
import ts from "typescript-api";
import { withoutPrimordials } from "./runtime-syntax";

// Tests here start real processes or browsers. The limit only catches a hang.
setDefaultTimeout(120_000);

const root = resolve(import.meta.dir, "..");
const scratch = mkdtempSync(join(process.env.TMPDIR ?? "/work/tmp", "bun-wasm-core-adapters-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function emit(name: string, compact = false) {
  const output = join(scratch, `${name}-${compact ? "compact" : "stripped"}.js`);
  const command = compact ? "bun" : "node";
  const args = [command, join(root, "scripts/transpile-runtime.ts"), join(root, `crates/bunwasm-runtime/src/js/${name}.ts`), output];
  if (compact) args.push("--minify-whitespace");
  const result = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode).toBe(0);
  return readFileSync(output, "utf8");
}

function thrownName(action: () => unknown) {
  try {
    action();
  } catch (error) {
    return error && typeof error === "object" && "name" in error ? error.name : undefined;
  }
  return undefined;
}

function syntaxHash(source: string) {
  const file = ts.createSourceFile("runtime.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  function syntax(node: ts.Node): unknown {
    const children = node.getChildren(file).filter(child => child.kind !== ts.SyntaxKind.EndOfFileToken
      && !(ts.isArrowFunction(node) && (child.kind === ts.SyntaxKind.OpenParenToken || child.kind === ts.SyntaxKind.CloseParenToken)));
    return [node.kind, children.length ? children.map(syntax) : node.getText(file)];
  }
  return createHash("sha256").update(JSON.stringify(syntax(file))).digest("hex");
}

function withoutBuiltinLoaderDeltas(source: string) {
  const file = ts.createSourceFile("runtime.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const properties: ts.PropertyAssignment[] = [];
  const provided: ts.VariableStatement[] = [];
  function visit(node: ts.Node) {
    if (ts.isPropertyAssignment(node) && node.name.getText(file) === "processBindingConstants") properties.push(node);
    if (ts.isVariableStatement(node) && node.declarationList.declarations[0]?.name.getText(file) === "runtimeProvided") provided.push(node);
    ts.forEachChild(node, visit);
  }
  visit(file);
  expect(properties).toHaveLength(1);
  expect(provided).toHaveLength(1);
  const property = properties[0];
  const providedMap = provided[0];
  if (!property || !providedMap) throw new Error("Missing WASI filesystem constants hook or runtime-provided module map");
  expect(property.getText(file).replace(/\s/g, "")).toBe('processBindingConstants:{getfs(){returninternal.require("node_fs").fs.constants;},}');
  expect(source[property.end]).toBe(",");
  // Internal modules the runtime serves itself (scripts/bun-builtins.json runtimeProvided).
  expect(providedMap.getText(file).replace(/\s/g, "")).toBe('construntimeProvided={"internal:errors":fetchInternal("internal:errors"),"internal:streams/add-abort-signal":fetchInternal("internal:streams/add-abort-signal"),"internal:streams/destroy":fetchInternal("internal:streams/destroy"),"internal:streams/duplex":()=>internal.builtin("node:stream").Duplex,"internal:streams/end-of-stream":fetchInternal("internal:streams/end-of-stream"),"internal:streams/readable":fetchInternal("internal:streams/readable"),"internal:streams/writable":fetchInternal("internal:streams/writable"),"internal:tls":fetchInternal("internal:tls"),"internal:validators":fetchInternal("internal:validators"),"internal:webstreams_adapters":fetchInternal("internal:webstreams_adapters"),};');
  expect(providedMap.end).toBeLessThan(property.pos);
  const providedLookup = "      const provided = runtimeProvided[name];\n      if (provided) return provided();\n";
  expect(source.split(providedLookup)).toHaveLength(2);
  const builtinEvaluation = 'native.evalBuiltin(source, `bun-builtin:${name}`)';
  expect(source.split(builtinEvaluation)).toHaveLength(2);
  return (source.slice(0, providedMap.pos) + source.slice(providedMap.end, property.pos) + source.slice(property.end + 1))
    .replace(providedLookup, "")
    .replace(builtinEvaluation, 'native.evalScript(source, `bun-builtin:${name}`)');
}

function withoutFrameKindPresentationDeltas(source: string) {
  const parsed = "    toString() { return internal.formatCallSite(this, false, this.#frame.anonymousFunction === true); }\n";
  const sharedTail = "    getPromiseIndex() { return null; },\n  }";
  const quickjs = /    internal\.defineHidden\(prototype, \{\n      isAsync\(\) \{ return false; \},\n      toString\(\s*\) \{ return internal\.formatCallSite\(this\); \},\n    \}\);/g;
  expect(source.split(parsed)).toHaveLength(2);
  expect(source.split(sharedTail)).toHaveLength(2);
  expect(source.match(quickjs)).toHaveLength(1);
  // Invert only the reviewed move: parsed sites own the flag-aware method,
  // while QuickJS still receives the original generic method explicitly.
  return source.replace(parsed, "")
    .replace(sharedTail, "    getPromiseIndex() { return null; },\n    toString() { return internal.formatCallSite(this); },\n  }")
    .replace(quickjs, "    internal.defineHidden(prototype, { isAsync() { return false; } });");
}

function withoutStackCapabilityDeltas(source: string) {
  source = withoutFrameKindPresentationDeltas(source);
  const declaration = '  const parseCapturedStack = native.engine === "jsc" || native.engine === "spidermonkey" || native.engine === "host" && !internal.hasNativeStackTrace;\n';
  const awaitingCaller = "/^async[ *]/.test(this.#frame.name)";
  expect(source.split(declaration)).toHaveLength(2);
  expect(source.split(awaitingCaller)).toHaveLength(2);
  expect(source.split("custom && parseCapturedStack")).toHaveLength(2);
  expect(source.split('native.engine === "quickjs" || parseCapturedStack')).toHaveLength(2);
  const prototypeWrapper = /  if \(native.engine === "spidermonkey"\) \{\n[\s\S]*?\n  \}\n\n/;
  const capturedFrames = /  function capturedFrames\(target[^)]*\) \{\n[\s\S]*?\n  \}\n\n/;
  const jscWrapper = /  if \(native.engine === "jsc"\) \{\n[\s\S]*?\n  \}\n\n/;
  const hostWrapper = /  if \(native.engine === "host" && internal.hasNativeStackTrace\) \{\n[\s\S]*?\n  \}\n\n/;
  expect(source.match(prototypeWrapper)).not.toBeNull();
  expect(source.match(jscWrapper)).not.toBeNull();
  expect(source.match(hostWrapper)).not.toBeNull();
  expect(source.match(capturedFrames)).not.toBeNull();
  expect(source.split("capturedFrames(target, raw)")).toHaveLength(2);
  return source.replace(prototypeWrapper, "").replace(capturedFrames, "").replace(jscWrapper, "").replace(hostWrapper, "").replace(declaration, "")
    .replace("capturedFrames(target, raw)", 'internal.require("inspect").parseStack(raw)')
    .replace(/function formatStack\(target\s*, raw\s*, materializing = false\)/, "function formatStack(target, raw)")
    .replace("      if (!custom && materializing) return raw;\n", "")
    .replace(awaitingCaller, 'this.#frame.name.startsWith("async ")')
    .replace("custom && parseCapturedStack", 'custom && native.engine === "jsc"')
    .replace('native.engine === "quickjs" || parseCapturedStack', 'native.engine === "quickjs" || native.engine === "jsc"');
}

function stackDescriptorRecords(source: string): { target: string; properties: string[]; nullPrototype: boolean }[] {
  const file = ts.createSourceFile("stack_trace.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const records: { target: string; properties: string[]; nullPrototype: boolean }[] = [];
  function descriptorRecord(descriptor: ts.Expression) {
    const fields = ts.isCallExpression(descriptor)
      && descriptor.expression.getText(file) === "nullPrototypeDescriptor"
      ? descriptor.arguments[0]
      : descriptor;
    if (!fields || !ts.isObjectLiteralExpression(fields)) return undefined;
    const nullPrototype = ts.isCallExpression(descriptor)
      || fields.properties.some(property => ts.isPropertyAssignment(property)
        && property.name?.getText(file) === "__proto__"
        && property.initializer.kind === ts.SyntaxKind.NullKeyword);
    return { properties: fields.properties.map(property => property.name?.getText(file) ?? "<computed>"), nullPrototype };
  }
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && node.expression.getText(file) === "Object.defineProperty") {
      const [target, key, descriptor] = node.arguments;
      if (!target || !key || !descriptor) {
        ts.forEachChild(node, visit);
        return;
      }
      if (ts.isStringLiteral(key) && key.text === "stack") {
        const record = descriptorRecord(descriptor);
        if (record) records.push({ target: target.getText(file), ...record });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return records;
}

function defineStackFromPrototype(prototype: object, fields: PropertyDescriptor): { stack?: unknown } {
  const descriptor = Object.assign(Object.create(prototype), fields);
  const target = {};
  Object.defineProperty(target, "stack", descriptor);
  return target;
}

function defineStackWithNullPrototype(fields: PropertyDescriptor): { stack?: unknown } {
  const descriptor = Object.assign(Object.create(null), fields);
  const target = {};
  Object.defineProperty(target, "stack", descriptor);
  return target;
}

// Hashes pin original syntax; capability selection, structured frames, anonymous presentation, awaiting-caller names, descriptors and builtin changes have explicit deltas.
// The stack_trace hash also covers the call-site predicates React's stack collector calls,
// and the JSC default text rewritten in Bun's form (docs/bun-patches/error-stack-header.md),
// without the runtime's own frames (docs/bun-patches/runtime-stack-frames.md).
const originalTokens = {
  stack_trace: "498778015efc8fb62977d849e0e7802dfebfa0cfb7598f74d0c9207f6ed3e34d",
  // Re-pinned for the thirdparty fetch modules, fast-utf8-stream, and node:stream/iter's
  // runtime-provided stream/error/validator internals and AbortError/makeErrorWithCode delegation.
  bun_builtins: "341a3728030e1f67d86136785317e332213bab8e0ba90b35f0cb65c74c7bc6fa",
};
// Allow the JSC formatter registration, host adapter dispatch, JSC default text rewrite with
// its frame caches, hidden runtime frames and QuickJS's stack limit headroom (8193 bytes).
const originalEmbeddedBytes = { stack_trace: 9100, bun_builtins: 5250 };

for (const [label, before, after] of [
  ["true names", "return this.#frame.name || null;", 'return this.#frame.name || "";'],
  ["top-level predicate", "return !this.getFunctionName();", "return !!this.getFunctionName();"],
  ["cached formatter result", "return store(target, value);", "return store(target, raw);"],
] satisfies [string, string, string][]) {
  test(`frame-kind normalization still rejects an unrelated change to ${label}`, () => {
    const source = emit("stack_trace");
    expect(source.split(before)).toHaveLength(2);
    expect(syntaxHash(withoutStackCapabilityDeltas(source.replace(before, after)))).not.toBe(originalTokens.stack_trace);
  });
}

for (const [label, before, after] of [
  ["parsed anonymous flag", "this.#frame.anonymousFunction === true", "this.#frame.anonymousFunction !== true"],
  ["QuickJS generic receiver", "return internal.formatCallSite(this);", "return internal.formatCallSite(undefined);"],
] satisfies [string, string, string][]) {
  test(`frame-kind normalization requires the reviewed ${label}`, () => {
    const source = emit("stack_trace");
    expect(source.split(before)).toHaveLength(2);
    expect(() => withoutFrameKindPresentationDeltas(source.replace(before, after))).toThrow();
  });
}

test("emitted parsed CallSites keep true names and pass only the anonymous presentation flag", () => {
  const result = runInNewContext(`
    class RuntimeError {}
    Object.defineProperty(RuntimeError.prototype, "stack", { configurable: true, get() { return "raw"; } });
    RuntimeError.captureStackTrace = target => Object.defineProperty(target, "stack", { value: "raw", configurable: true });
    globalThis.Error = RuntimeError;
    const records = [
      { name: "", file: "/same.ts", line: 1, column: 2, anonymousFunction: true },
      { name: "", file: "/same.ts", line: 1, column: 2 },
      { name: "anonymous", file: "/same.ts", line: 1, column: 2 },
    ];
    (${emit("stack_trace")})({
      primordials: { Boolean }, native: { engine: "spidermonkey" }, mappedCallSites: new WeakSet(), defineHidden: Object.assign,
      require: () => ({ errorFrames: () => records }),
      formatCallSite: (site, identity, anonymous) => JSON.stringify([site.getFunctionName(), identity, anonymous]),
    });
    Error.prepareStackTrace = (_error, sites) => sites.map(site => [site.getFunctionName(), String(site)]);
    const holder = {};
    Error.captureStackTrace(holder);
    holder.stack;
  `);
  expect(result).toEqual([
    [null, "[null,false,true]"], [null, "[null,false,false]"], ["anonymous", '["anonymous",false,false]'],
  ]);
});

test("stack descriptor records are the only executable delta", () => {
  const source = readFileSync(join(root, "crates/bunwasm-runtime/src/js/stack_trace.ts"), "utf8");
  const records = stackDescriptorRecords(source);
  expect(records).toEqual([
    { target: "target", properties: ["__proto__", "value", "writable", "configurable", "enumerable"], nullPrototype: true },
    { target: "Error.prototype", properties: ["configurable", "get", "set"], nullPrototype: false },
    { target: "Error.prototype", properties: ["__proto__", "configurable", "enumerable", "get", "set"], nullPrototype: true },
    { target: "target", properties: ["__proto__", "configurable", "enumerable", "get", "set"], nullPrototype: true },
  ]);
});

test("null-prototype descriptors ignore synthetic inherited descriptor fields", () => {
  expect(() => defineStackFromPrototype({ get() { return "inherited getter"; } }, {
    value: "formatted",
    writable: true,
    configurable: true,
    enumerable: false,
  })).toThrow(TypeError);
  expect(() => defineStackFromPrototype({ value: "inherited value" }, {
    configurable: true,
    enumerable: false,
    get() { return "formatted"; },
    set() {},
  })).toThrow(TypeError);
  expect(defineStackWithNullPrototype({
    value: "formatted",
    writable: true,
    configurable: true,
    enumerable: false,
  }).stack).toBe("formatted");
  expect(defineStackWithNullPrototype({
    configurable: true,
    enumerable: false,
    get() { return "formatted"; },
    set() {},
  }).stack).toBe("formatted");
});

for (const [name, hash] of Object.entries(originalTokens)) {
  test(`stripped ${name} keeps every original executable token`, () => {
    const source = withoutPrimordials(emit(name));
    expect(syntaxHash(name === "bun_builtins" ? withoutBuiltinLoaderDeltas(source) : withoutStackCapabilityDeltas(source))).toBe(hash);
  });

  test(`embedded ${name} does not grow after TypeScript erasure`, () => {
    expect(Buffer.byteLength(emit(name, true))).toBeLessThanOrEqual(originalEmbeddedBytes[name as keyof typeof originalEmbeddedBytes]);
  });
}

test("compact factories preserve strict classic-script semantics", () => {
  for (const name of Object.keys(originalTokens)) {
    const source = emit(name, true);
    expect(thrownName(() => runInNewContext(`(function () { return (${source}).caller; })()`))).toBe("TypeError");
  }

  const source = emit("stack_trace", true);
  expect(thrownName(() => runInNewContext(`(function () {
    (${source})({ primordials: { Boolean }, native: { engine: "jsc" }, defineHidden: Object.assign });
    return Error.captureStackTrace.caller;
  })()`))).toBe("TypeError");
});

test("emitted builtin loader keeps caches, private symbols and unsupported errors", () => {
  const factory = runInNewContext(emit("bun_builtins", true));
  let evaluations = 0;
  const builtin = { fallback: true };
  const loader = factory({
    primordials: { Boolean },
    bunBuiltinGlobals: { Array, Error, Function, Map, Object, Proxy, RangeError, Reflect, Set, String, Symbol, TypeError, URIError },
    native: {
      bunBuiltinNames: () => ["selected", "node:fallback", "cycle"],
      bunBuiltinSource: (id: number) => id === 1 ? undefined : String(id),
      bunBuiltinHookName: () => "js2native_wrap_missing",
      bunBuiltinErrorCode: () => "ERR_INVALID_URI",
      evalBuiltin(source: string) {
        evaluations++;
        if (source === "2") return (hooks: { createInternalModuleById(id: number): unknown }) => hooks.createInternalModuleById(2);
        return (hooks: Record<string, unknown>) => hooks;
      },
    },
    builtin: () => builtin,
  });
  const hooks = loader.require("selected");
  expect(loader.require(0)).toBe(hooks);
  expect(loader.require("node:fallback")).toBe(builtin);
  expect(evaluations).toBe(1);
  const target = {};
  hooks.putByIdDirectPrivate(target, "key", 7);
  expect(hooks.getByIdDirectPrivate(target, "key")).toBe(7);
  expect(hooks.privateName("key")).toBe(hooks.privateName("key"));
  expect(Object.keys(target)).toEqual([]);
  expect(hooks.makeErrorWithCode(0)).toMatchObject({ name: "URIError", code: "ERR_INVALID_URI" });
  expect(() => hooks.lazy(0)()).toThrow("not implemented");
  expect(() => loader.require("missing")).toThrow("module -1");
  expect(() => loader.require("cycle")).toThrow("circular initialization of cycle");
  expect(() => hooks.missingIntrinsic).toThrow("intrinsic $missingIntrinsic");
});

test("emitted stack adapter leaves host hooks intact", () => {
  const context = { internal: { primordials: { Boolean }, native: { engine: "host" }, hasNativeStackTrace: true, defineHidden: Object.assign, require() {} } };
  const source = emit("stack_trace", true);
  expect(runInNewContext(`const capture = Error.captureStackTrace; (${source})(internal); Error.captureStackTrace === capture`, context)).toBe(true);
});
