globalThis.runs.dependency = (globalThis.runs.dependency || 0) + 1;
throw new Error("dependency");
