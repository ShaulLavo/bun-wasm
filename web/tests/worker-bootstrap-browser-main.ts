import { SharedFilesystem, createProcessFilesystemIdentity } from "waffle/adapter/host";

void (async () => {
  const filesystem = new SharedFilesystem({ storage: "memory", worker: new URL("./fs-worker.js", location.href) });
  const worker = new Worker("./worker-bootstrap-browser-worker.js", { type: "module" });
  try {
    if (!crossOriginIsolated) throw new Error("bootstrap control requires cross-origin isolation");
    await filesystem.ready();
    const parent = filesystem.fork(), webIdl = filesystem.fork();
    const child = filesystem.connect(createProcessFilesystemIdentity(parent));
    const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
      worker.onmessage = event => resolve(event.data);
      worker.onerror = event => reject(new Error(event.message));
      worker.postMessage({ parent, child, webIdl }, [parent.port, child.port, webIdl.port]);
    });
    Reflect.set(globalThis, "workerBootstrapResult", Object.assign(result, { pending: [
      "complete child diagnostic delivery: Waffle child-diagnostics fix",
      "same-realm Atomics/shared-view tampering: Waffle intrinsic-capture fix",
    ] }));
  } catch (error) { Reflect.set(globalThis, "workerBootstrapResult", { ok: false, error: String(error) }); }
  finally { worker.terminate(); await filesystem.dispose(); }
})();
