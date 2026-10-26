import { expect, test } from "bun:test";
import { Worker, MessagePort } from "node:worker_threads";
import { once } from "node:events";
import { PipeController, type PipeEndpointHandle } from "../node_modules/waffle/proc/pipes.ts";
import { createSharedObjectBroker } from "../web/src/shared-objects/broker";

type Handles = { input: PipeEndpointHandle; output: PipeEndpointHandle };
test("nested and sibling graph bytes cannot require a blocked root JS pump", async () => {
  const broker = createSharedObjectBroker();
  const pipes: PipeController[] = [];
  const endpoints: ReturnType<PipeController["retain"]>[] = [];
  const workers = new Map<string, Worker>();
  const ports: MessagePort[] = [];
  const barrier = new SharedArrayBuffer(8);
  const packets: Record<string, unknown>[] = [];
  const listeners = new Set<() => void>();
  let failure: Error | undefined;
  function pipe(): [Handles, Handles] {
    const first = new PipeController({ capacity: 65536 }), second = new PipeController({ capacity: 65536 });
    pipes.push(first, second);
    const firstWrite = first.retain(1, "write"), firstRead = first.retain(2, "read");
    const secondWrite = second.retain(2, "write"), secondRead = second.retain(1, "read");
    endpoints.push(firstWrite, firstRead, secondWrite, secondRead);
    return [{ input: secondRead.handle(), output: firstWrite.handle() }, { input: firstRead.handle(), output: secondWrite.handle() }];
  }
  function wait(predicate: () => boolean) {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { listeners.delete(check); reject(new Error("Nested fixture deadline")); }, 4000);
      function check() {
        if (!failure && !predicate()) return;
        clearTimeout(timer); listeners.delete(check);
        if (failure) reject(failure); else resolve();
      }
      listeners.add(check); check();
    });
  }
  function launch(role: string, parent: Handles | undefined, children: Handles[]) {
    const lease = broker.register();
    const worker = new Worker(new URL("./fixtures/shared-objects/nested-worker.ts", import.meta.url), { workerData: { role, owner: lease.id, parent, children, barrier } });
    workers.set(role, worker);
    worker.on("error", error => { failure = error instanceof Error ? error : new Error(String(error)); for (const listener of listeners) listener(); });
    worker.on("message", (packet: Record<string, unknown>) => {
      if (packet.type === "bun-shared-connect") {
        if (packet.owner !== lease.id || !(packet.port instanceof MessagePort)) throw new Error("Invalid native shared port");
        ports.push(packet.port); lease.attach(packet.port); return;
      }
      if (packet.kind === "initial") { workers.get(String(packet.role))!.postMessage({ kind: "init", graph: packet.graph }); return; }
      packets.push(packet); for (const listener of listeners) listener();
    });
    worker.once("exit", lease.close);
  }
  try {
    const [rootMiddle, middleRoot] = pipe(), [rootSibling, siblingRoot] = pipe(), [middleLeaf, leafMiddle] = pipe();
    launch("root", undefined, [rootMiddle, rootSibling]);
    launch("middle", middleRoot, [middleLeaf]); launch("leaf", leafMiddle, []); launch("sibling", siblingRoot, []);
    workers.get("root")!.postMessage({ kind: "init" });
    await wait(() => packets.filter(packet => packet.kind === "ready").length === 4);
    await new Promise(resolve => setTimeout(resolve, 40));
    workers.get("root")!.postMessage({ kind: "block" });
    await wait(() => packets.some(packet => packet.kind === "blocked"));
    for (const destination of ["leaf", "sibling"]) {
      workers.get("middle")!.postMessage({ kind: "send", destination });
      await wait(() => packets.some(packet => packet.kind === "result" && packet.destination === destination));
    }
    const results = packets.filter(packet => packet.kind === "result");
    const decodedWhileBlocked = packets.filter(packet => packet.kind === "decoded").length;
    Atomics.store(new Int32Array(barrier), 1, 1); Atomics.notify(new Int32Array(barrier), 1);
    await wait(() => packets.filter(packet => packet.kind === "decoded").length === 2);
    console.info(JSON.stringify({ nestedBytes: results, decodedWhileBlocked, decodedAfterUnblock: 2 }));
    expect(results.every(packet => packet.status === "ok" || packet.status === "not-equal")).toBe(true);
    expect(results.map(packet => packet.value)).toEqual([42, 42]);
    expect(results.map(packet => packet.callbacks)).toEqual([0, 0]);
    expect(decodedWhileBlocked).toBe(2);
  } finally {
    Atomics.store(new Int32Array(barrier), 1, 1); Atomics.notify(new Int32Array(barrier), 1);
    const exits = Array.from(workers.values(), worker => once(worker, "exit"));
    for (const worker of workers.values()) worker.postMessage({ kind: "stop" });
    await Promise.race([Promise.all(exits), new Promise(resolve => setTimeout(resolve, 500))]);
    await Promise.all(Array.from(workers.values(), worker => worker.terminate()));
    for (const port of ports) port.close();
    for (const endpoint of endpoints) endpoint.close();
    for (const pipe of pipes) pipe.dispose();
    broker.dispose();
    expect(broker.inspect()).toEqual({ clients: 0, objects: 0, waiting: 0 });
  }
}, 7000);
