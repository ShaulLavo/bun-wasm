globalThis.runs.slow = (globalThis.runs.slow || 0) + 1;
await new Promise(resolve => setTimeout(resolve, 5));
throw new Error("slow");
