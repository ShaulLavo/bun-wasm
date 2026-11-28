import { appendFileSync } from "node:fs";

appendFileSync(`${import.meta.dir}/marker.txt`, `${process.argv[2] ?? "ran"}\n`);
