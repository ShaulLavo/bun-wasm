// EventEmitterAsyncResource runs listeners in the async scope captured at construction.
import { EventEmitterAsyncResource } from "node:events";
import { AsyncLocalStorage } from "node:async_hooks";
const als = new AsyncLocalStorage();
const emitter = als.run("captured", () => new EventEmitterAsyncResource({ name: "Probe" }));
emitter.on("ping", () => console.log("store in listener", als.getStore()));
als.run("other", () => emitter.emit("ping"));
console.log("type", emitter.asyncResource.type, typeof emitter.asyncId, typeof emitter.triggerAsyncId, emitter.asyncResource.eventEmitter === emitter);
class Named extends EventEmitterAsyncResource {}
console.log("subclass", new Named().asyncResource.type, new EventEmitterAsyncResource("byString").asyncResource.type);
try { new EventEmitterAsyncResource(); } catch (e) { console.log(e.code, e.message); }
try { new EventEmitterAsyncResource({}); } catch (e) { console.log(e.code, e.message); }
console.log("emit result", emitter.emit("ping"), emitter.emit("none"));
try {
  new (await import("node:events")).EventEmitter({ captureRejections: 1 as never });
} catch (e) {
  console.log((e as { code: string }).code, (e as Error).message);
}
