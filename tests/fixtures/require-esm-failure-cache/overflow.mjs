globalThis.runs.overflow = (globalThis.runs.overflow || 0) + 1;
(function recurse() { recurse(); })();
