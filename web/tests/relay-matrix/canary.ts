// Canary for denied destinations. The guest's denied rows target this container's address, so
// a correct policy leaves this log with no "accept" line.
import { createServer } from "node:net";

const log = (row: Record<string, unknown>) => process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), ...row })}\n`);
for (const port of [443, 5432]) {
  createServer(socket => {
    log({ event: "accept", port, remoteAddress: socket.remoteAddress });
    socket.on("error", () => socket.destroy());
    socket.end();
  }).listen(port, "0.0.0.0");
}
log({ event: "listening" });
