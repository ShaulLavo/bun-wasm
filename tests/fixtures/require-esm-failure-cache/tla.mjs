globalThis.runs.tla = (globalThis.runs.tla || 0) + 1;
await new Promise(resolve => setTimeout(resolve, 5));
throw globalThis.tlaError = new Error("late");
