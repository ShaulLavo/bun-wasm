const reason = new Error("inspected rejection");
const promise = Promise.reject(reason);
Bun.peek(promise);
require("node:util").inspect(promise);
