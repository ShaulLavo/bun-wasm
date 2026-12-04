import type { RuntimeProcessContext } from "waffle/adapter/host";
import type { HostProcessService } from "waffle/adapter/host";
import { createProcessFilesystemIdentity, revokeFilesystem, type FilesystemIdentity } from "waffle/adapter/host";
import { createRuntimeTerminalCodec } from "waffle/adapter/worker";
import { createWorkerPipeCodec } from "waffle/adapter/worker";
import { attachPipePublicationRegistry } from "waffle/adapter/worker";
import { WorkerProcessClient, workerProcessPipeRegistry } from "waffle/adapter/worker";
import { type WorkerProcessMessage, type WorkerProcessTransport } from "waffle/adapter/host";
import type { SpawnRequest } from "waffle/adapter/host";
import { attachBunTerminal, type BunTerminal } from "../web/src/bun-terminal.js";

// Children inherit only pipe and terminal stdio: the guest declines file stdio before handoff.
function prepare(identity: FilesystemIdentity, registry: ReturnType<typeof attachPipePublicationRegistry>, pid: number, terminal: ReturnType<BunTerminal["spawnData"]> | undefined) {
  let child: FilesystemIdentity | undefined;
  let enrolled = false;
  const cancel = () => {
    if (child) revokeFilesystem(child);
    if (enrolled) registry.collectProcess(pid);
  };
  try {
    child = createProcessFilesystemIdentity(identity);
    registry.registerProcess(pid);
    enrolled = true;
    return { data: { ...terminal, filesystem: child, pipeRegistry: registry.handle() }, cancel,
      codec: createRuntimeTerminalCodec({ fallback: createWorkerPipeCodec() }),
    };
  } catch (error) {
    cancel();
    throw error;
  }
}

/** The ordinary runtime-proc spawn path supplies the transport a real Bash Worker requires. */
export class PackageChildren {
  private readonly client: WorkerProcessClient;
  private readonly notices: WorkerProcessMessage[] = [];
  private readonly terminal: BunTerminal | undefined;

  constructor(private readonly service: HostProcessService, private readonly context: RuntimeProcessContext, transport: WorkerProcessTransport, identity: FilesystemIdentity, checkActive: () => void) {
    const registry = attachPipePublicationRegistry(workerProcessPipeRegistry(transport));
    this.client = new WorkerProcessClient({ transport, descriptors: context.descriptors,
      registerRevocation: context.registerRevocation,
      codec: createRuntimeTerminalCodec({ fallback: createWorkerPipeCodec() }),
      postMessage: message => this.notices.push(message),
      prepareSpawn: pid => prepare(identity, registry, pid, this.terminal?.spawnData()),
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
