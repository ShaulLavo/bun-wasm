// The entry links s.mjs, whose first dependency imports Fragment back from s.mjs
// before s.mjs or ri.mjs are linked. Both re-export an import under its own name.
import { Fragment, read } from "./s.mjs";
console.log(String(Fragment), read() === Fragment);
// A re-export cycle with no binding at its end still fails to link.
await import("./cycle-a.mjs").then(
  () => console.log("cycle linked"),
  error => console.log("cycle rejected:", error instanceof SyntaxError),
);
