import { createDynamicSharedLaneBuffer, openSharedLane } from "./lane.ts";
import { assertPoolActive } from "./lane-overflow.ts";
import type { LaneBacking, BunSharedNativeHost, SharedAttachment, SharedObjects, SharedPoolGrant, SharedPort, SharedPublication, SharedReference, SharedRouteCommand, SharedWasmValue } from "./protocol.ts";
import { createSharedMailbox } from "./mailbox.ts";
import { messageData, sharedAttachmentValue, sharedBufferLength, sharedError, sharedObjectLimit, sharedPoolClasses, sharedPoolLaneCursor, sharedResponse, sharedRouteCommand } from "./protocol.ts";

const nativeClone = globalThis.structuredClone.bind(globalThis);

export interface SharedObjectService extends SharedObjects {
  close(reason?: DOMException): void;
  inspect(): { buffers: number; pending: number; staged: number; closed: boolean };
  inspectRoutes(): { outbound: number; terminals: number; enabled: boolean };
  /** Settles once: on the validated pool grant, or with the failure that closed the service first. */
  readonly ready: Promise<void>;
  /** A pre-attached native buffer of exactly this length, or null: no stock, no grant, or closed. */
  claimBuffer(byteLength: number): SharedArrayBuffer | null;
  poolStats(): { claims: number; refused: number };
}
interface Waiter { readonly ids: Set<string>; readonly ready: () => void; }
const poolClassIndex = new Map(sharedPoolClasses.map(({ bytes }, index) => [bytes, index]));
const poolIdPattern = /^pool\/(?:c(\d{1,4})-(\d{1,4})|l(\d{1,4}))$/;
export function createSharedObjects(owner: string, port: SharedPort): SharedObjectService {
  if (!/^[\w-]{1,128}$/.test(owner)) throw sharedError("Invalid shared-object owner");
  const buffers = new Map<string, SharedAttachment>();
  const identities = new WeakMap<SharedArrayBuffer | SharedWasmValue, SharedReference>();
  const pending = new Map<string, { reference: SharedReference; request: string; waiters: Set<Waiter> }>();
  const failures = new Map<string, DOMException>();
  const publications = new Set<SharedPublication>();
  const reservedIdentities = new WeakSet<SharedArrayBuffer | SharedWasmValue>();
  let reserved = 0;
  let pool: SharedPoolGrant | null = null;
  let poolCursors: Int32Array | null = null;
  let poolClaims = 0, poolRefused = 0;
  const poolIds = new WeakMap<SharedArrayBuffer, string>();
  const { promise: ready, resolve: resolveReady, reject: rejectReady } = Promise.withResolvers<void>();
  ready.catch(() => {});
  let closed: DOMException | null = null;
  let nextId = 0;
  const mailbox = createSharedMailbox();
  const wakeMailbox = mailbox.wake;
  const outbox = createSharedMailbox();
  let mailboxPublication: SharedPublication | undefined;
  let routesReady = false;
  let routesEnabled = false;
  function ensureRoutes() {
    if (routesReady) return;
    mailboxPublication = begin();
    const inbound = mailboxPublication.reference(mailbox.buffer);
    const outbound = mailboxPublication.reference(outbox.buffer);
    mailboxPublication.publish();
    port.postMessage({ kind: "mailbox", inbound, outbound });
    routesReady = true;
  }
  let batch: SharedRouteCommand[] | null = null;
  const terminals = new Map<string, SharedRouteCommand>();
  const retiredTargets = new Set<string>();
  let retryCredit: (() => void) | null = null;
  function flushTerminals() {
    if (!terminals.size || closed) return;
    for (const [key, command] of terminals) {
      const reservation = reserveBatch([command]);
      if (!reservation) break;
      reservation.commit(); terminals.delete(key);
    }
  }
  function announceReservation() {
    try { port.postMessage({ kind: "route-ready" }); }
    catch (error) { close(sharedError("Shared route notification failed")); throw error; }
  }
  function reserveBatch(commands: readonly SharedRouteCommand[]) {
    active();
    ensureRoutes();
    const bytes = new TextEncoder().encode(JSON.stringify(commands));
    const receiptBytes = JSON.stringify({ receipt: "00000000-0000-0000-0000-000000000000" }).length;
    if (commands.some(command => command.kind === "port-data") && bytes.length + receiptBytes > outbox.maxFrameBytes) return null;
    return outbox.reserve(bytes);
  }
  function sendRoute(command: unknown) {
    const parsed = sharedRouteCommand(command);
    const terminal = parsed.kind === "closed" || parsed.kind === "port-close";
    if (closed) return terminal;
    if (!routesEnabled) return false;
    if (parsed.kind === "port-data" && retiredTargets.has(parsed.id)) return false;
    if (batch) {
      if (batch.length >= sharedObjectLimit) throw sharedError("Shared route batch limit exceeded");
      batch.push(parsed); return true;
    }
    flushTerminals();
    const reservation = terminals.size ? null : reserveBatch([parsed]);
    if (!reservation) {
      if (!terminal) return false;
      const key = `${parsed.kind}:${parsed.id}`;
      if (!terminals.has(key) && terminals.size >= sharedObjectLimit * 2) throw sharedError("Shared terminal route limit exceeded");
      terminals.set(key, parsed); return true;
    }
    try { announceReservation(); }
    catch (error) { reservation.abort(); throw error; }
    reservation.commit(); return true;
  }
  function tryTransaction(deliver: () => void, commit: () => void) {
    active();
    if (!routesEnabled || batch) throw sharedError("Shared route transaction is unavailable");
    batch = [];
    let reservation: ReturnType<typeof outbox.reserve> = null;
    try {
      deliver();
      if (batch.length) {
        flushTerminals();
        if (terminals.size) return false;
        reservation = reserveBatch(batch);
        if (!reservation) return false;
        announceReservation();
      }
      commit();
      reservation?.commit();
    } catch (error) { reservation?.abort(); throw error; }
    finally { batch = null; }
    return true;
  }
  function transaction(deliver: () => void, commit: () => void) {
    if (!tryTransaction(deliver, commit)) throw sharedError("Shared route mailbox is full");
  }
  function credit() {
    if (closed || !routesEnabled) return;
    wakeMailbox();
  }
  function active() { if (closed) throw closed; if (poolCursors) assertPoolActive(poolCursors); }
  function present(reference: SharedReference) {
    active();
    const failure = failures.get(reference.id);
    if (failure) throw failure;
    const attachment = buffers.get(reference.id) ?? poolAttachment(reference.id);
    if (attachment && attachment.byteLength !== reference.byteLength) throw sharedError("Shared backing length mismatch");
    return attachment;
  }
  function poolAttachment(id: string): SharedAttachment | undefined {
    if (!pool) return undefined;
    const match = poolIdPattern.exec(id);
    if (!match) return undefined;
    const buffer = match[3] !== undefined ? pool.lanes[Number(match[3])] : pool.stock[Number(match[1])]?.[Number(match[2])];
    return buffer && { id, byteLength: sharedBufferLength(buffer), buffer };
  }
  function acceptPool(grant: SharedPoolGrant) {
    if (pool) { close(sharedError("Duplicate shared-object pool")); return; }
    pool = grant; poolCursors = new Int32Array(grant.control);
    for (let classIndex = 0; classIndex < grant.stock.length; classIndex++) {
      const buffers = grant.stock[classIndex]!;
      for (let slot = 0; slot < buffers.length; slot++) if (slot in buffers) poolIds.set(buffers[slot]!, `pool/c${classIndex}-${slot}`);
    }
    for (let index = 0; index < grant.lanes.length; index++) if (index in grant.lanes) poolIds.set(grant.lanes[index]!, `pool/l${index}`);
    resolveReady();
  }
  /** Lifetime quota: a saturating cursor, never past capacity, and never reused. */
  function claimSlot<T>(cursor: number, buffers: readonly T[]): T | null {
    if (closed || !poolCursors) return null;
    assertPoolActive(poolCursors);
    for (;;) {
      const slot = Atomics.load(poolCursors, cursor);
      if (slot >= buffers.length) { poolRefused++; return null; }
      if (Atomics.compareExchange(poolCursors, cursor, slot, slot + 1) === slot) { poolClaims++; return buffers[slot] ?? null; }
    }
  }
  function claimBuffer(byteLength: number): SharedArrayBuffer | null {
    const classIndex = poolClassIndex.get(byteLength);
    const buffers = classIndex === undefined ? undefined : pool?.stock[classIndex];
    return buffers && classIndex !== undefined ? claimSlot(classIndex, buffers) : null;
  }
  function createLane(): LaneBacking {
    active();
    const buffer = pool && claimSlot(sharedPoolLaneCursor, pool.lanes);
    return buffer ? { buffer, poolIndex: pool!.lanes.indexOf(buffer) } : { buffer: createDynamicSharedLaneBuffer(), poolIndex: null };
  }
  function read(reference: SharedReference) {
    const attachment = present(reference);
    if (!attachment || !("buffer" in attachment)) throw sharedError("Shared backing is not attached");
    return attachment.buffer;
  }
  function readWasm(reference: SharedReference): SharedWasmValue {
    const attachment = present(reference);
    if (!attachment) throw sharedError("Shared Wasm object is not attached");
    if ("module" in attachment) return nativeClone(attachment.module);
    if ("memory" in attachment) return attachment.memory;
    throw sharedError("Invalid shared Wasm object");
  }
  function settled(id: string) {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    for (const waiter of request.waiters) {
      waiter.ids.delete(id);
      if (!waiter.ids.size) waiter.ready();
    }
  }
  function receive(value: unknown) {
    const response = sharedResponse(value);
    if (response.kind === "route-drained") { flushTerminals(); retryCredit?.(); return; }
    if (response.kind === "route-retired") {
      if (retiredTargets.size >= sharedObjectLimit) throw sharedError("Shared retired route limit exceeded");
      retiredTargets.add(response.id); return;
    }
    if (response.kind === "closed") { close(sharedError(response.message)); return; }
    if (response.kind === "pool") { acceptPool(response.grant); return; }
    if (response.kind === "unavailable") {
      for (const reference of response.references) {
        if (pending.get(reference.id)?.request !== response.request) continue;
        failures.set(reference.id, sharedError(response.message));
        settled(reference.id);
      }
      return;
    }
    for (const attachment of response.attachments) {
      const request = pending.get(attachment.id);
      if (!request || request.request !== response.request) continue;
      if (request.reference.byteLength !== attachment.byteLength) throw sharedError("Shared backing length mismatch");
      if (buffers.size + failures.size >= sharedObjectLimit) throw sharedError("Shared-object limit exceeded");
      buffers.set(attachment.id, attachment);
      identities.set(sharedAttachmentValue(attachment), attachment);
      port.postMessage({ kind: "accept", request: response.request, references: [request.reference] });
      settled(attachment.id);
    }
  }
  function onMessage(event: Event) {
    if (closed) return;
    try { receive(messageData(event)); }
    catch { close(sharedError("Invalid shared-object response")); }
  }
  function close(reason = sharedError("Shared-object service is closed")) {
    if (closed) return;
    closed = reason;
    rejectReady(reason);
    terminals.clear(); retryCredit = null;
    retiredTargets.clear();
    for (const publication of Array.from(publications)) publication.abort();
    mailboxPublication?.abort();
    const waiters = new Set(Array.from(pending.values()).flatMap(request => Array.from(request.waiters)));
    pending.clear(); buffers.clear(); failures.clear();
    port.removeEventListener("message", onMessage);
    port.removeEventListener("messageerror", onError);
    try { port.postMessage({ kind: "close" }); } catch { /* The peer may already be gone. */ }
    // The outbox stays readable: the broker drains what was committed before this close.
    port.close(); mailbox.close();
    for (const waiter of waiters) waiter.ready();
  }
  function onError() { close(sharedError("Shared-object transport failed")); }
  function begin(): SharedPublication {
    active();
    if (publications.size >= sharedObjectLimit) throw sharedError("Shared publication limit exceeded");
    const staged = new Map<SharedArrayBuffer | SharedWasmValue, SharedAttachment>();
    const transaction = crypto.randomUUID();
    let phase: "prepared" | "published" | "committed" | "aborted" = "prepared";
    function reference(buffer: SharedArrayBuffer): SharedReference {
      return stage(buffer, { buffer, byteLength: sharedBufferLength(buffer) });
    }
    function referenceWasm(value: SharedWasmValue): SharedReference {
      if (value instanceof WebAssembly.Module) return stage(value, { module: value, byteLength: 0 });
      sharedBufferLength(value.buffer);
      return stage(value, { memory: value, byteLength: 0 });
    }
    function stage(value: SharedArrayBuffer | SharedWasmValue, backing: Omit<SharedReference, "id"> & (
      { buffer: SharedArrayBuffer } | { module: WebAssembly.Module } | { memory: WebAssembly.Memory }
    )): SharedReference {
      active();
      if (phase !== "prepared") throw sharedError("Shared publication is not prepared");
      const poolId = "buffer" in backing ? poolIds.get(backing.buffer) : undefined;
      if (poolId !== undefined) return { id: poolId, byteLength: backing.byteLength };
      const known = identities.get(value) ?? staged.get(value);
      if (known) return known;
      if (reservedIdentities.has(value)) throw sharedError("Shared backing already has a pending publication");
      if (buffers.size + failures.size + reserved >= sharedObjectLimit) throw sharedError("Shared-object limit exceeded");
      const attachment = { id: `${owner}/${nextId++}`, ...backing };
      staged.set(value, attachment); reservedIdentities.add(value); reserved++;
      return attachment;
    }
    function publish() {
      active();
      if (phase !== "prepared") throw sharedError("Shared publication is not prepared");
      const attachments = Array.from(staged.values());
      if (attachments.length) port.postMessage({ kind: "publish", transaction, attachments });
      phase = "published";
      unreserve();
      for (const attachment of attachments) { buffers.set(attachment.id, attachment); identities.set(sharedAttachmentValue(attachment), attachment); }
      publications.delete(publication);
    }
    function unreserve() {
      reserved -= staged.size;
      for (const buffer of staged.keys()) reservedIdentities.delete(buffer);
    }
    function commit() {
      if (phase === "committed") return;
      if (phase !== "published") throw sharedError("Shared publication is not published");
      phase = "committed";
      staged.clear();
    }
    function abort() {
      if (phase === "aborted" || phase === "committed") return;
      const published = phase === "published";
      if (!published) unreserve();
      phase = "aborted";
      if (published) {
        for (const attachment of staged.values()) { buffers.delete(attachment.id); identities.delete(sharedAttachmentValue(attachment)); }
        try { if (staged.size) port.postMessage({ kind: "abort", transaction }); } catch { close(sharedError("Shared publication rollback failed")); }
      }
      staged.clear(); publications.delete(publication);
    }
    const publication = { reference, referenceWasm, publish, commit, abort };
    publications.add(publication);
    return publication;
  }
  function cancel(waiter: Waiter) {
    const canceled = new Map<string, SharedReference[]>();
    for (const id of waiter.ids) {
      const request = pending.get(id);
      request?.waiters.delete(waiter);
      if (!request || request.waiters.size) continue;
      pending.delete(id);
      const references = canceled.get(request.request) ?? [];
      references.push(request.reference); canceled.set(request.request, references);
    }
    waiter.ids.clear();
    if (!canceled.size || closed) return;
    try { for (const [request, references] of canceled) port.postMessage({ kind: "cancel", request, references }); }
    catch { close(sharedError("Shared cancellation failed")); }
  }
  function requestMissing(reference: SharedReference, waiter: Waiter, requested: SharedReference[], requestId: string) {
    let request = pending.get(reference.id);
    if (!request) {
      if (buffers.size + failures.size + pending.size + reserved >= sharedObjectLimit) throw sharedError("Shared-object pending limit exceeded");
      request = { reference, request: requestId, waiters: new Set() }; pending.set(reference.id, request); requested.push(reference);
    }
    if (request.reference.byteLength !== reference.byteLength) throw sharedError("Shared backing length mismatch");
    request.waiters.add(waiter);
  }
  function wait(references: readonly SharedReference[], ready: () => void) {
    const missing = references.filter(reference => !present(reference));
    if (!missing.length) return null;
    const waiter: Waiter = { ids: new Set(missing.map(reference => reference.id)), ready };
    const requested: SharedReference[] = [];
    try {
      const request = crypto.randomUUID();
      for (const reference of missing) requestMissing(reference, waiter, requested, request);
      if (requested.length) port.postMessage({ kind: "need", request, references: requested });
    } catch (error) { cancel(waiter); throw error; }
    return () => cancel(waiter);
  }
  port.addEventListener("message", onMessage);
  port.addEventListener("messageerror", onError);
  port.start();
  function guardedLane(lane: ReturnType<typeof openSharedLane>) {
    return { ...lane, reserve(text: string) { active(); return lane.reserve(text); }, drain(consume: (text: string) => void) { active(); return lane.drain(consume); } };
  }
  const lanes = { create: createLane, open(backing: LaneBacking, side: 0 | 1) {
    active();
    const { buffer, poolIndex } = backing;
    if (poolIndex === null) return guardedLane(openSharedLane(buffer, side, poolCursors ? { control: poolCursors, arena: pool?.overflow?.arena ?? null } : undefined));
    if (!Number.isInteger(poolIndex) || poolIndex < 0 || !pool || pool.lanes[poolIndex] !== buffer || !poolCursors) throw sharedError("Invalid shared lane pool index");
    return guardedLane(openSharedLane(buffer, side, { control: poolCursors, index: poolIndex, arena: pool.overflow?.arena ?? null }));
  } };
  return { ready, claimBuffer, poolStats: () => ({ claims: poolClaims, refused: poolRefused }), mailbox, lanes, routes: { owner, get enabled() { return routesEnabled; }, enable() { active(); routesEnabled = true; }, send: sendRoute, retired: (id: string) => retiredTargets.has(id), transaction, tryTransaction, onCredit(ready) { retryCredit = ready; }, credit }, begin, read, readWasm, wait, close,
    inspectRoutes: () => ({ outbound: outbox.inspect().queued, terminals: terminals.size, enabled: routesEnabled }),
    inspect: () => ({ buffers: buffers.size, pending: pending.size, staged: publications.size, closed: closed !== null }) };
}

export function exportSharedObjects(owner: string, host: BunSharedNativeHost) {
  const channel = new MessageChannel();
  const service = createSharedObjects(owner, channel.port1);
  try { host.postMessage({ type: "bun-shared-connect", owner, port: channel.port2 }, [channel.port2]); }
  catch (error) { service.close(); channel.port2.close(); throw error; }
  return service;
}
