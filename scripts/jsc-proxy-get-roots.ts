import assert from "node:assert/strict";
import { readInstructions, readWasmModule, type Instruction, type WasmModule } from "./src/wasm-code.ts";

interface StackRoot {
  readonly frame: number;
  readonly offset: number;
  readonly store: number;
  readonly read: number;
}

function memoryOffset(module: WasmModule, instruction: Instruction): number {
  let at = instruction.at + 1;
  function unsigned(): number {
    let result = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = module.bytes[at++]!;
      result += (byte & 127) * 2 ** shift;
      if (!(byte & 128)) return result;
    }
    throw new Error("Invalid memory operand");
  }
  assert.equal(unsigned() & 64, 0, "Proxy roots require the single linear memory");
  return unsigned();
}

/** Inspect the emitted stack slots, including the inlined shared-group copy. */
export function proxyGetRoots(bytes: Uint8Array) {
  const module = readWasmModule(bytes);
  const direct = module.functions.filter(fn => fn.name.startsWith("JSC::performProxyGet("));
  const candidates = direct.length ? direct : module.functions.filter(fn => fn.name.startsWith("JSC::ProxyObject::getOwnPropertySlotCommon("));
  assert.equal(candidates.length, 1, "Expected one Proxy forwarding function");
  const fn = candidates[0]!;
  const code = readInstructions(module, fn);
  const names = new Map(module.functions.map(item => [item.index, item.name]));
  const is = (at: number, opcode: number, operand?: number) => code[at]?.opcode === opcode && (operand === undefined || code[at]?.operand === operand);
  const offsets = new Map(code.flatMap((item, index) => item.opcode >= 0x28 && item.opcode <= 0x3e ? [[index, memoryOffset(module, item)] as const] : []));
  const calls = code.flatMap((item, index) => item.opcode === 0x10 ? [{ index, name: names.get(item.operand) ?? "" }] : []);
  const lookup = calls.filter(call => call.name.startsWith("JSC::ProxyObject::getHandlerTrap(") && is(call.index - 1, 0x41, 1));
  assert.equal(lookup.length, 1, "Expected one get-trap lookup");
  const lookupAt = lookup[0]!.index;
  assert(is(lookupAt + 1, 0x21), "Fresh trap must be captured from lookup's return");
  const trap = code[lookupAt + 1]!.operand;
  const invocation = calls.find(call => call.index > lookupAt && call.name.startsWith("JSC::call("));
  assert(invocation, "Missing trap call");
  const callAt = invocation.index;

  const outerStores = code.flatMap((item, index) => index < lookupAt && item.opcode === 0x3e && is(index - 2, 0x20) && is(index - 1, 0x20) ? [index] : []);
  assert.equal(outerStores.length, 1, "Handler must have a native stack root before lookup");
  const outerStore = outerStores[0]!;
  const frame = code[outerStore - 2]!.operand;
  const handlerValue = code[outerStore - 1]!.operand;
  assert(code.slice(0, outerStore).some((item, index) => item.opcode === 0x29 && offsets.get(index) === 24 && is(index + 1, 0x22, handlerValue)), "Root must capture current Proxy's handler");
  const outerOffset = offsets.get(outerStore)!;
  const handlerStores = code.flatMap((item, index) => index > lookupAt && index < callAt && item.opcode === 0x36
    && is(index - 4, 0x20, frame) && is(index - 3, 0x20, frame) && is(index - 2, 0x28) && offsets.get(index - 2) === outerOffset && is(index - 1, 0x22) ? [index] : []);
  assert.equal(handlerStores.length, 1, "Helper must copy the captured handler into its own stack root");
  const handlerStore = handlerStores[0]!;
  const trapStore = handlerStore + 3;
  assert(is(trapStore - 2, 0x20, frame) && is(trapStore - 1, 0x20, trap) && is(trapStore, 0x36), "Helper must root the fresh native trap before key conversion");

  function root(store: number, firstRead: number): StackRoot {
    const offset = offsets.get(store)!;
    const read = code.findIndex((item, index) => index >= firstRead && item.opcode === 0x28 && offsets.get(index) === offset && is(index - 1, 0x20, frame));
    assert(read >= firstRead, `Root at ${offset} must remain live after the boundary`);
    assert(!code.slice(store + 1, read).some((item, index) => item.opcode >= 0x36 && item.opcode <= 0x3e && offsets.get(store + 1 + index) === offset), `Root at ${offset} is overwritten`);
    return { frame, offset, store, read };
  }
  const handlerLookup = root(outerStore, lookupAt + 1);
  assert.equal(handlerLookup.read, handlerStore - 2, "Handler root must bridge lookup and helper entry");
  const handler = root(handlerStore, callAt + 1);
  const freshTrap = root(trapStore, callAt + 1);
  assert(handler.read < callAt + 12 && freshTrap.read < callAt + 12, "Both roots must be read before any exception return");

  const stackPointer = module.exportedGlobals.get("__stack_pointer");
  assert.notEqual(stackPointer, undefined, "Missing collector stack pointer");
  const allocation = code.findIndex((item, index) => index < outerStore && item.opcode === 0x24 && item.operand === stackPointer
    && is(index - 4, 0x23, stackPointer) && is(index - 3, 0x41) && is(index - 2, 0x6b) && is(index - 1, 0x22)
    && is(index + 1, 0x20, code[index - 1]!.operand) && is(index + 2, 0x22, frame));
  assert(allocation >= 0, "Roots must use a published shadow-stack allocation");
  const frameBytes = code[allocation - 3]!.operand;
  const end = Math.max(handler.read, freshTrap.read);
  assert([handlerLookup, handler, freshTrap].every(item => item.offset >= 0 && item.offset + 4 <= frameBytes), "Root outside the scanned frame");
  assert(!code.slice(allocation + 3, end).some(item => (item.opcode === 0x21 || item.opcode === 0x22) && item.operand === frame), "Root frame address changes");
  assert(!code.slice(allocation + 1, end).some(item => item.opcode === 0x24 && item.operand === stackPointer), "Root frame released across a boundary");

  const conversions = ["JSC::Symbol::create(", "JSC::JSString::create("].map(name => {
    const call = calls.find(item => item.index > trapStore && item.index < callAt && item.name.startsWith(name));
    assert(call, `Missing key-conversion boundary ${name}`);
    return call;
  });
  const boundaries = [lookup[0]!].concat(conversions, [invocation]).map(call => ({ ...call, byteOffset: code[call.index]!.at }));
  return { function: fn.name, functionIndex: fn.index, frameBytes, handlerLookup, handler, freshTrap, boundaries };
}

if (import.meta.main) {
  const [command, ...paths] = process.argv.slice(2);
  assert(command === "check" && paths.length > 0, "Usage: jsc-proxy-get-roots.ts check SIDE...");
  for (const path of paths) {
    const bytes = await Bun.file(path).bytes();
    console.log(JSON.stringify({ path, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), ...proxyGetRoots(bytes) }));
  }
}
