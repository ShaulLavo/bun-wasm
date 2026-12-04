import { inheritedFilesystemControl, partialBindingRollbackControl, webIdlBoundaryControl, type ControlConnections } from "./worker-bootstrap-control.js";

// Synchronous filesystem calls block on Atomics.wait, which a page's main thread may not do.
self.onmessage = async ({ data }: MessageEvent<ControlConnections & { webIdl: ControlConnections["parent"] }>) => {
  try {
    const filesystem = await inheritedFilesystemControl(data);
    self.postMessage({ ok: true, filesystem, rollback: partialBindingRollbackControl(), webIdl: webIdlBoundaryControl(data.webIdl) });
  } catch (error) { self.postMessage({ ok: false, error: error instanceof Error ? error.stack ?? String(error) : String(error) }); }
};
