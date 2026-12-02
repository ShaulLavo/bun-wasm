import type { RuntimeProcessContext } from "waffle/adapter/host";
import type { HostProcessService } from "waffle/adapter/host";
import { FilesystemClient } from "waffle/adapter/host";
import { createProcessFilesystemIdentity, reapFilesystem, revokeFilesystem, type FilesystemIdentity } from "waffle/adapter/host";
import { createFilesystemDescriptorCodec } from "waffle/adapter/worker";
import { createRuntimeTerminalCodec } from "waffle/adapter/worker";
import { createWorkerPipeCodec } from "waffle/adapter/worker";
import { attachPipePublicationRegistry } from "waffle/adapter/worker";
import { WorkerProcessClient, workerProcessPipeRegistry } from "waffle/adapter/worker";
import { type WorkerProcessMessage, type WorkerProcessTransport } from "waffle/adapter/host";
import type { SpawnRequest } from "waffle/adapter/host";
import { attachBunTerminal, type BunTerminal } from "../web/src/bun-terminal.js";

function prepare(filesystem: FilesystemClient, identity: FilesystemIdentity, registry: ReturnType<typeof attachPipePublicationRegistry>, pid: number, terminal: ReturnType<BunTerminal["spawnData"]> | undefined) {
  const release = filesystem.beginTransfer();
  let child: FilesystemIdentity | undefined;
  let enrolled = false;
  const cancel = () => {
    if (child) { revokeFilesystem(child); reapFilesystem(child); }
    if (enrolled) registry.collectProcess(pid);
  };
  try {
    child = createProcessFilesystemIdentity(identity);
    registry.registerProcess(pid);
    enrolled = true;
    return { data: { ...terminal, filesystem: child, pipeRegistry: registry.handle() }, release, cancel,
      codec: createRuntimeTerminalCodec({ fallback: createWorkerPipeCodec({ fallback: createFilesystemDescriptorCodec(filesystem, child) }) }),
    };
  } catch (error) {
    try { cancel(); }
    finally { release(); }
    throw error;
  }
}

/** The ordinary runtime-proc spawn path supplies the transport a real Bash Worker requires. */
export class PackageChildren {
  readonly filesystem: FilesystemClient;
  private readonly client: WorkerProcessClient;
  private readonly notices: WorkerProcessMessage[] = [];
  private readonly terminal: BunTerminal | undefined;

  constructor(filesystem: FilesystemClient, private readonly service: HostProcessService, private readonly context: RuntimeProcessContext, transport: WorkerProcessTransport, identity: FilesystemIdentity, checkActive: () => void) {
    this.filesystem = filesystem;
    const registry = attachPipePublicationRegistry(workerProcessPipeRegistry(transport));
    this.client = new WorkerProcessClient({ transport, descriptors: context.descriptors,
      registerRevocation: context.registerRevocation,
      codec: createRuntimeTerminalCodec({ fallback: createWorkerPipeCodec() }),
      postMessage: message => this.notices.push(message),
      prepareSpawn: pid => prepare(this.filesystem, identity, registry, pid, this.terminal?.spawnData()),
    });
    this.terminal = attachBunTerminal({ runtimeProcess: transport }, checkActive);
  }

  dispose(): void { this.terminal?.dispose(); }
  reserve(request: SpawnRequest): number { return this.client.spawn(this.context.pid, request); }
  async flush(): Promise<void> {
    for (let message = this.notices.shift(); message; message = this.notices.shift()) await this.service.runtimeMessage(message, this.context.pid);
  }
  wait(pid: number) { return this.client.wait(this.context.pid, pid); }
}
