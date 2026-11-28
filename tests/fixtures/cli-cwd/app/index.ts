import { basename } from "node:path";

console.log("ran app file", basename(process.cwd()), JSON.stringify(process.execArgv));
