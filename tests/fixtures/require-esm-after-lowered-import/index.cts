globalThis.order = [];
globalThis.dRuns = 0;
const lowered = new Function("s", "return import(s)");
const pending = lowered("./p.mjs");
require("./r.mjs");
pending.then(async () => {
  console.log("order", globalThis.order.join(","));
  console.log("d runs", globalThis.dRuns);
  console.log("same", await import("./d.mjs") === require("./d.mjs"));
});
