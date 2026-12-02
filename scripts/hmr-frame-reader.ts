// Collects Bun's binary HMR frames from a WebSocket and waits for the next
// frame of one type. Callers own the socket, closing it, and the error for a
// frame that never arrives.

export interface FrameSocket {
  addEventListener(type: "message", listener: (event: { data: ArrayBuffer }) => void): void;
}

export interface FrameClock {
  now(): number;
  wait(ms: number): Promise<void>;
}

/** Builds the caller's diagnostic from the awaited type and the frames still queued. */
export type MissingFrame = (type: string, pending: readonly Uint8Array[]) => Error;

const timeoutMs = 15_000;
const pollMs = 20;
const realClock: FrameClock = { now: Date.now, wait: ms => new Promise(ready => setTimeout(ready, ms)) };

/** Starts collecting immediately; the returned `next` removes and returns the oldest frame whose first byte is `type`. */
export function hmrFrameReader(socket: FrameSocket, missing: MissingFrame, clock: FrameClock = realClock) {
  const frames: Uint8Array[] = [];
  socket.addEventListener("message", event => frames.push(new Uint8Array(event.data)));
  return async function next(type: string): Promise<Uint8Array> {
    const end = clock.now() + timeoutMs;
    while (clock.now() < end) {
      const index = frames.findIndex(bytes => bytes[0] === type.charCodeAt(0));
      if (index !== -1) return frames.splice(index, 1)[0]!;
      await clock.wait(pollMs);
    }
    throw missing(type, frames);
  };
}
