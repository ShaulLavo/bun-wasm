import "./cyc-b.mjs";
globalThis.runs.cycleA = (globalThis.runs.cycleA || 0) + 1;
throw new Error("cycle");
