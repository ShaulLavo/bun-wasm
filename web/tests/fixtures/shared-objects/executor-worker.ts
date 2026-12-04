import { workerControlFixture } from "../../worker-control-fixture.ts";
import { bootstrap } from "waffle/adapter/worker";
import { createTestFilesystemConnection as createFilesystemConnection } from "../../../../tests/helpers/filesystem-identity.ts";
import { createWorkerProcessTransport } from "waffle/adapter/host";
import { createBunExecutor, type RunRequest, type WorkerMessage } from "../../../src/bun-executor.ts";
import { guest } from "../../../../scripts/fixtures/shared-objects/executor-guest.ts";

let resume: (() => void) | undefined;
const continued = new Promise<void>(resolve => { resume = resolve; });
const host = {
  crossOriginIsolated: true,
  location: { href: "https://example.test/executor-worker.js" },
  fetch: globalThis.fetch.bind(globalThis),
  postMessage(message: WorkerMessage, transfer: Transferable[] = []) { globalThis.postMessage(message, transfer); },
};
globalThis.onmessage = async (event: MessageEvent) => {
  if (event.data === "finish") { resume?.(); return; }
  if (typeof event.data !== "string") throw new Error("Expected route owner");
  const connection = createFilesystemConnection();
  const control = await workerControlFixture();
  const request: RunRequest = { controlGrant: control.grant,
    engine: "browser", adapter: "bun", module: guest(0), args: ["bun"], env: {},
    filesystem: connection.client, runtimeProcess: createWorkerProcessTransport({ pid: 1, job: 1 }),
    trace: false, net: null, slots: "off", sharedObjects: { owner: event.data },
  };
  const executor = createBunExecutor(request, host);
  try {
    control.attach(request.runtimeProcess);
    await bootstrap(request, { ...executor, setup(context) {
      context.fs.preopen = () => 1; context.fs.retain = () => {}; context.fs.release = () => {};
      executor.setup?.(context);
    }, async run(context, exited) {
      await continued;
      return executor.run?.(context, exited) ?? exited ?? 0;
    } }, host);
  } finally {
    connection.client.port.close(); connection.server.port.close();
    await control.dispose();
    globalThis.postMessage({ type: "fixture-cleaned" });
  }
};
