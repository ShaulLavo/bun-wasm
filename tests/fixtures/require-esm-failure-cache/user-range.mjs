globalThis.runs.userRange = (globalThis.runs.userRange || 0) + 1;
throw new RangeError("too much recursion");
