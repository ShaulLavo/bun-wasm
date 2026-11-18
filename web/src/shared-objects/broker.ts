import { messageData, sharedError, sharedObjectLimit, sharedRequest, sharedRouteCommand } from "./protocol.ts";
import { createSharedMailbox } from "./mailbox.ts";
import type { SharedAttachment, SharedPort, SharedReference, SharedRequest, SharedResponse, SharedRouteCommand } from "./protocol.ts";

interface Client { readonly id: string; port: SharedPort | null; mailbox: ReturnType<typeof createSharedMailbox> | null; outbox: ReturnType<typeof createSharedMailbox> | null; readonly held: Set<string>; readonly retired: Set<string>; readonly waiting: Map<string, SharedReference>; detach: () => void; }
interface Entry { readonly attachment: SharedAttachment; readonly publisher: string; readonly transaction: string; readonly holders: Set<string>; mailbox: boolean; revoked: boolean; }
export function createSharedObjectBroker() {
  const clients = new Map<string, Client>();
  const entries = new Map<string, Entry>();
  let disposed = false;
  const routeOwners = new Map<string, string>();
  const pendingRoutes: { origin: string; target: string; command: SharedRouteCommand }[] = [];
  const pendingRouteLimit = sharedObjectLimit;
  function send(client: Client, packet: SharedResponse) {
    if (!client.port) { closeClient(client); return; }
    try { client.port.postMessage(packet); }
    catch { closeClient(client); }
  }
  function release(client: Client, id: string) {
    client.held.delete(id);
    const entry = entries.get(id);
    entry?.holders.delete(client.id);
    if (entry && !entry.holders.size) entries.delete(id);
  }
  function unavailable(client: Client, reference: SharedReference, message: string) {
    client.waiting.delete(reference.id);
    send(client, { kind: "unavailable", references: [reference], message });
  }
  function deliverAttachment(client: Client, reference: SharedReference, entry: Entry) {
    if (entry.attachment.byteLength !== reference.byteLength) { unavailable(client, reference, "Shared backing length mismatch"); return; }
    client.waiting.delete(reference.id);
    entry.holders.add(client.id); client.held.add(reference.id);
    send(client, { kind: "attached", attachments: [entry.attachment] });
  }
  function publish(client: Client, packet: Extract<SharedRequest, { kind: "publish" }>) {
    const seen = new Set<string>();
    for (const attachment of packet.attachments) {
      if (!attachment.id.startsWith(`${client.id}/`) || seen.has(attachment.id) || entries.has(attachment.id) || client.retired.has(attachment.id)) throw sharedError("Invalid shared publication");
      seen.add(attachment.id);
    }
    if (client.held.size + packet.attachments.length > sharedObjectLimit) throw sharedError("Shared-object limit exceeded");
    for (const attachment of packet.attachments) {
      entries.set(attachment.id, { attachment, publisher: client.id, transaction: packet.transaction, holders: new Set([client.id]), mailbox: false, revoked: false });
      client.held.add(attachment.id);
    }
    for (const peer of Array.from(clients.values())) deliverWaiting(peer);
  }
  function deliverWaiting(client: Client) {
    for (const reference of Array.from(client.waiting.values())) {
      const entry = entries.get(reference.id);
      if (entry) deliverAttachment(client, reference, entry);
    }
  }
  function need(client: Client, reference: SharedReference) {
    const entry = entries.get(reference.id);
    if (entry?.revoked) { unavailable(client, reference, "Shared publication was released"); return; }
    if (entry) { deliverAttachment(client, reference, entry); return; }
    const owner = reference.id.slice(0, reference.id.indexOf("/"));
    if (clients.get(owner)?.retired.has(reference.id)) { unavailable(client, reference, "Shared publication was released"); return; }
    if (!clients.has(owner)) { unavailable(client, reference, "Shared publisher is unavailable"); return; }
    if (client.waiting.size >= sharedObjectLimit) throw sharedError("Shared-object pending limit exceeded");
    client.waiting.set(reference.id, reference);
  }
  function abort(client: Client, transaction: string) {
    const ids: string[] = [];
    for (const [id, entry] of entries) if (entry.publisher === client.id && entry.transaction === transaction) ids.push(id);
    if (client.retired.size + ids.length > sharedObjectLimit) throw sharedError("Shared-object retired limit exceeded");
    for (const id of ids) {
      const entry = entries.get(id);
      if (entry) entry.revoked = true;
      client.retired.add(id);
      release(client, id);
      for (const peer of Array.from(clients.values())) rejectWaiting(peer, id);
    }
  }
  function rejectWaiting(client: Client, id: string) {
    const reference = client.waiting.get(id);
    if (reference) unavailable(client, reference, "Shared publication was released");
  }
  function retainPending(origin: string, target: string, command: SharedRouteCommand) {
    if (pendingRoutes.length >= pendingRouteLimit) throw sharedError("Shared route queue limit exceeded");
    pendingRoutes.push({ origin, target, command });
  }
  function purgePending(target: string, origin?: string) {
    for (let index = pendingRoutes.length - 1; index >= 0; index--) {
      const item = pendingRoutes[index];
      if (!item) continue;
      if (item.target === target || origin !== undefined && item.origin === origin) pendingRoutes.splice(index, 1);
    }
  }
  function flush(target: string) {
    for (let index = 0; index < pendingRoutes.length;) {
      const item = pendingRoutes[index];
      if (!item) break;
      if (item.target !== target) { index++; continue; }
      const owner = routeOwners.get(item.target);
      const client = owner ? clients.get(owner) : undefined;
      if (!client?.mailbox) { index++; continue; }
      const bytes = new TextEncoder().encode(JSON.stringify(item.command));
      if (!client.mailbox.write(bytes)) { index++; continue; }
      pendingRoutes.splice(index, 1);
    }
  }
  function flushOwner(owner: string) {
    for (const [id, targetOwner] of routeOwners) if (targetOwner === owner) flush(id);
  }
  function deliver(origin: string, command: SharedRouteCommand) {
    if (command.kind === "bind" || command.kind === "moving") {
      routeOwners.set(command.snapshot.id, origin);
      flush(command.snapshot.id);
      return;
    }
    if (command.kind === "closed") {
      routeOwners.delete(command.id);
      purgePending(command.id, origin);
      return;
    }
    if (command.kind !== "port-data" && command.kind !== "port-close") return;
    const target = routeOwners.get(command.id);
    const client = target ? clients.get(target) : undefined;
    if (!target || !client?.mailbox) { retainPending(origin, command.id, command); return; }
    const bytes = new TextEncoder().encode(JSON.stringify(command));
    if (!client.mailbox.write(bytes)) retainPending(origin, command.id, command);
  }
  function drainOutgoing(client: Client) {
    if (!client.outbox) return;
    client.outbox.drain(bytes => deliver(client.id, sharedRouteCommand(JSON.parse(new TextDecoder().decode(bytes)))));
  }
  function receive(client: Client, value: unknown) {
    const packet = sharedRequest(value);
    switch (packet.kind) {
      case "publish": publish(client, packet); return;
      case "abort": abort(client, packet.transaction); return;
      case "need": for (const reference of packet.references) need(client, reference); return;
      case "mailbox": {
        const inbound = entries.get(packet.inbound.id), outbound = entries.get(packet.outbound.id);
        if (!inbound || !outbound || inbound.publisher !== client.id || outbound.publisher !== client.id
          || inbound.attachment.byteLength !== packet.inbound.byteLength || outbound.attachment.byteLength !== packet.outbound.byteLength) throw sharedError("Invalid shared mailbox");
        inbound.mailbox = true; outbound.mailbox = true;
        client.mailbox = createSharedMailbox(inbound.attachment.buffer);
        client.outbox = createSharedMailbox(outbound.attachment.buffer);
        return;
      }
      case "route-ready": drainOutgoing(client); return;
      case "route-credit": flushOwner(client.id); return;
      case "cancel": for (const reference of packet.references) client.waiting.delete(reference.id); return;
      case "close": closeClient(client); return;
    }
  }
  function closeClient(client: Client) {
    if (!clients.delete(client.id)) return;
    try { client.port?.postMessage({ kind: "closed", message: "Shared-object route is closed" }); } catch { /* Stop retaining a failed route. */ }
    client.detach(); client.port?.close(); client.port = null;
    client.mailbox?.close(); client.mailbox = null;
    client.outbox?.close(); client.outbox = null;
    for (const [id, owner] of routeOwners) if (owner === client.id) { routeOwners.delete(id); purgePending(id, client.id); }
    purgePending(client.id, client.id);
    for (const id of Array.from(client.held)) release(client, id);
    client.waiting.clear();
    for (const peer of Array.from(clients.values())) rejectPublisher(peer, client.id);
  }
  function rejectPublisher(client: Client, owner: string) {
    for (const reference of Array.from(client.waiting.values())) {
      if (reference.id.startsWith(`${owner}/`)) unavailable(client, reference, "Shared publisher is unavailable");
    }
  }
  function register() {
    if (disposed) throw sharedError("Shared-object broker is disposed");
    if (clients.size >= sharedObjectLimit) throw sharedError("Shared client limit exceeded");
    const id = crypto.randomUUID();
    const client: Client = { id, port: null, mailbox: null, outbox: null, held: new Set(), retired: new Set(), waiting: new Map(), detach() {} };
    clients.set(id, client);
    function attach(port: SharedPort) {
      if (!clients.has(id) || client.port) { port.close(); throw sharedError("Shared-object route is unavailable"); }
      client.port = port;
      const onMessage = (event: Event) => {
        if (!clients.has(id)) return;
        try { receive(client, messageData(event)); }
        catch { closeClient(client); }
      };
      const onError = () => closeClient(client);
      client.detach = () => { port.removeEventListener("message", onMessage); port.removeEventListener("messageerror", onError); };
      port.addEventListener("message", onMessage); port.addEventListener("messageerror", onError); port.start();
    }
    return { id, attach, close: () => closeClient(client) };
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const client of Array.from(clients.values())) closeClient(client);
  }
  return { register, dispose, inspect: () => ({ clients: clients.size, objects: Array.from(entries.values()).filter(entry => !entry.mailbox).length, waiting: Array.from(clients.values()).reduce((count, client) => count + client.waiting.size, 0) }) };
}
