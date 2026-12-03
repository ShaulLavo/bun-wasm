import { expect, test } from "bun:test";
import { hmrFrameReader, type FrameClock, type FrameSocket } from "./hmr-frame-reader.ts";

function fakeSocket() {
  const listeners: ((event: { data: ArrayBuffer }) => void)[] = [];
  const socket: FrameSocket = { addEventListener: (_type, listener) => { listeners.push(listener); } };
  const send = (...bytes: number[]) => { for (const listener of listeners) listener({ data: new Uint8Array(bytes).buffer }); };
  return { socket, send, listeners };
}

// Time only moves when the reader waits; `onWait` runs between polls.
function fakeClock(onWait: (time: number) => void = () => {}) {
  const waits: number[] = [];
  let time = 1_000;
  const clock: FrameClock = {
    now: () => time,
    wait: async ms => { waits.push(ms); time += ms; onWait(time); },
  };
  return { clock, waits };
}

const code = (type: string) => type.charCodeAt(0);
const missing = (type: string, pending: readonly Uint8Array[]) => new Error(`missing ${type} with ${pending.map(bytes => String.fromCharCode(bytes[0]!)).join(",")}`);

test("subscribes once when created and returns a queued frame without waiting", async () => {
  const { socket, send, listeners } = fakeSocket();
  const { clock, waits } = fakeClock();
  const next = hmrFrameReader(socket, missing, clock);
  expect(listeners).toHaveLength(1);
  send(code("V"), 1, 2);
  expect(Array.from(await next("V"))).toEqual([code("V"), 1, 2]);
  expect(waits).toEqual([]);
});

test("takes the oldest frame of the requested type and keeps the others queued in order", async () => {
  const { socket, send } = fakeSocket();
  const next = hmrFrameReader(socket, missing, fakeClock().clock);
  send(code("n"), 1);
  send(code("V"), 2);
  send(code("n"), 3);
  expect(Array.from(await next("n"))).toEqual([code("n"), 1]);
  expect(Array.from(await next("V"))).toEqual([code("V"), 2]);
  expect(Array.from(await next("n"))).toEqual([code("n"), 3]);
});

test("polls every 20 ms until the frame arrives", async () => {
  const { socket, send } = fakeSocket();
  const { clock, waits } = fakeClock(time => { if (time === 1_060) send(code("u"), 9); });
  const next = hmrFrameReader(socket, missing, clock);
  expect(Array.from(await next("u"))).toEqual([code("u"), 9]);
  expect(waits).toEqual([20, 20, 20]);
});

test("gives up after 15 seconds with the caller's diagnostic and the frames still queued", async () => {
  const { socket, send } = fakeSocket();
  const { clock, waits } = fakeClock();
  const next = hmrFrameReader(socket, missing, clock);
  send(code("V"));
  send(code("n"));
  await expect(next("u")).rejects.toThrow("missing u with V,n");
  expect(waits).toHaveLength(15_000 / 20);
});
