const namespace = require("./tla/sync.mts");
console.log("require ESM", namespace.default, namespace.count);
namespace.increment();
// CommonJS guest: no top-level await, and a failed import still surfaces as an unhandled rejection.
void import("./tla/sync.mts").then(imported => {
  console.log("shared ESM cache", namespace.identity === imported.identity, imported.count);
});
