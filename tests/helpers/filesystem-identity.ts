import { allocateVfsIdentity, createIdentityAllocator, type FilesystemConnection, type FilesystemIdentity } from "waffle/adapter/host";

/** A standalone filesystem identity with its own allocator, for fixtures that never reach a kernel. */
export function createTestFilesystemIdentity(): FilesystemIdentity {
  return allocateVfsIdentity({ allocator: createIdentityAllocator(), ownerEpoch: 1, rootRevocation: new SharedArrayBuffer(4) });
}

/** Both ends of a doorbell channel for a fresh identity; callers close `client.port` and `server.port`. */
export function createTestFilesystemConnection(identity: FilesystemIdentity = createTestFilesystemIdentity()): {
  readonly client: FilesystemConnection;
  readonly server: FilesystemConnection;
} {
  const channel = new MessageChannel();
  return { client: { ...identity, port: channel.port1 }, server: { ...identity, port: channel.port2 } };
}
