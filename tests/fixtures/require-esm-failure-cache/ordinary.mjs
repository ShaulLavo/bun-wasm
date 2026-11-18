globalThis.runs.ordinary = (globalThis.runs.ordinary || 0) + 1;
throw new Error("ordinary");
