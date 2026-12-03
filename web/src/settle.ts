/** Waits for `promise` until the performance-clock `deadlineMs`, reporting how it ended. */
export async function withDeadline<T>(
  promise: Promise<T>,
  deadlineMs: number,
): Promise<{ timedOut: false; rejected: false; value: T } | { timedOut: false; rejected: true; error: unknown } | { timedOut: true; rejected: false }> {
  const remaining = deadlineMs - performance.now();
  if (remaining <= 0) return { timedOut: true, rejected: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ timedOut: true; rejected: false }>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true, rejected: false }), remaining);
  });
  const outcome = promise.then(
    (value) => ({ timedOut: false as const, rejected: false as const, value }),
    (error: unknown) => ({ timedOut: false as const, rejected: true as const, error }),
  );
  try {
    return await Promise.race([outcome, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Keeps `promise` in `unsettled` until it settles; a rejection is recorded in `failures`. */
export function trackUnsettledPromise(
  promise: Promise<void>,
  unsettled: Set<Promise<void>>,
  failures: unknown[],
): Promise<void> {
  unsettled.add(promise);
  void promise.then(
    () => { unsettled.delete(promise); },
    (err) => {
      unsettled.delete(promise);
      failures.push(err);
    },
  );
  return promise;
}

/** Rejects with the signal's reason once it aborts; otherwise settles as `promise` does. */
export function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([promise, aborted]).finally(() => signal.removeEventListener("abort", onAbort!));
}
