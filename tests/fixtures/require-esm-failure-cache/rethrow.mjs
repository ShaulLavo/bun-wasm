globalThis.runs.rethrow = (globalThis.runs.rethrow || 0) + 1;
throw globalThis.saved;
