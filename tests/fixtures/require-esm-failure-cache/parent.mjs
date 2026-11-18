import "./dep-fail.mjs";
globalThis.runs.parent = (globalThis.runs.parent || 0) + 1;
