import { SharedFilesystem } from "waffle/adapter/host";

// The smoke worker's synchronous filesystem calls block on Atomics.wait, which only a Worker may do.
const filesystem = new SharedFilesystem({ storage: "memory", worker: new URL("/fs-worker.js", location.href) });
const worker = new Worker("/browser-smoke-worker.js", { type: "module" });
try {
  await filesystem.ready();
  await filesystem.mkdirp("/sandbox");
  await filesystem.writeFile("/sandbox/hello.txt", "browser host file");
  await filesystem.writeFile("/secret.txt", "outside preopen");
  const connection = filesystem.fork();
  const result = await new Promise<{ ok: boolean; error?: string }>((resolve, reject) => {
    worker.onmessage = ({ data }) => resolve(data);
    worker.onerror = event => reject(new Error(event.message));
    worker.postMessage(connection, [connection.port]);
  });
  // The read-only descriptor's denied write must leave the file as it was.
  const contents = new TextDecoder().decode(await filesystem.readFile("/sandbox/hello.txt") ?? new Uint8Array());
  if (result.ok && contents !== "browser host file") throw new Error(`denied write changed the file: ${contents}`);
  Reflect.set(globalThis, "smokeResult", result);
} catch (error) {
  Reflect.set(globalThis, "smokeResult", { ok: false, error: error instanceof Error ? error.stack : String(error) });
} finally { worker.terminate(); await filesystem.dispose(); }
