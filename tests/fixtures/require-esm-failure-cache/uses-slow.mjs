import "./slow.mjs";
globalThis.runs.usesSlow = (globalThis.runs.usesSlow || 0) + 1;
