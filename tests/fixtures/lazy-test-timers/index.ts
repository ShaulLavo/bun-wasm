const savedTimeout = globalThis.setTimeout;
const realBefore = Date.now();
const realTimer = new Promise<string>(resolve => savedTimeout(() => resolve("real"), 1));
Reflect.set(globalThis, "setTimeout", "x");
const { expect, jest } = Bun.jest();

function replacedTimeout() { throw new Error("replacement timer called"); }

try {
  for (const replacement of ["x", Symbol("timer"), 1n, replacedTimeout]) {
    Reflect.set(globalThis, "setTimeout", replacement);
    jest.useFakeTimers({ now: 0 });
    expect(globalThis.setTimeout).toBe(replacement);
    expect(Date.now()).toBe(0);
    expect(await realTimer).toBe("real");
    let fired = false;
    savedTimeout(() => { fired = true; }, 10);
    jest.advanceTimersByTime(9);
    expect(fired).toBe(false);
    jest.advanceTimersByTime(1);
    expect(fired).toBe(true);
    savedTimeout(() => { throw new Error("discarded fake timer fired"); }, 10);
    jest.useRealTimers();
    expect(globalThis.setTimeout).toBe(replacement);
    expect(Date.now()).toBeGreaterThanOrEqual(realBefore);
  }
} finally {
  jest.useRealTimers();
  globalThis.setTimeout = savedTimeout;
}
await new Promise<void>(resolve => setTimeout(resolve, 1));
console.log("lazy matcher timers ok");
