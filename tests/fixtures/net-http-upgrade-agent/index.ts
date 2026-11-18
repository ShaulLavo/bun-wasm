// An explicit keep-alive Agent pools an upgrade request's connection even when
// createConnection is also passed, as npm ws does for every client.
import http from "node:http";
import net from "node:net";
import type { Socket } from "node:net";

let serverWarm: Socket | undefined;
const server = http.createServer((req, res) => {
  serverWarm = req.socket;
  res.end("ok");
});
const upgraded = Promise.withResolvers<Socket>();
server.on("upgrade", (_req, socket: Socket) => {
  upgraded.resolve(socket);
  socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n");
});
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address() as net.AddressInfo;
const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
let created = 0;
const createConnection = (options: net.NetConnectOpts) => {
  created++;
  return net.connect(options);
};

let clientWarm: Socket | undefined;
await new Promise<void>((resolve, reject) => {
  const req = http.get({ port, host: "127.0.0.1", agent, createConnection }, res => {
    clientWarm = req.socket as Socket;
    res.resume();
    res.on("end", resolve);
  });
  req.on("error", reject);
});
await new Promise(resolve => setImmediate(resolve));
const req = http.request({ port, host: "127.0.0.1", agent, createConnection, headers: { Connection: "Upgrade", Upgrade: "test" } });
const clientUpgrade = new Promise<Socket>(resolve => req.on("upgrade", (_res, socket: Socket) => resolve(socket)));
req.end();
const serverSocket = await upgraded.promise;
const clientSocket = await clientUpgrade;
console.log("connections created:", created);
console.log("server socket reused:", serverSocket === serverWarm, "client socket reused:", clientSocket === clientWarm, "reusedSocket:", req.reusedSocket);

let plain = 0;
await new Promise<void>((resolve, reject) => {
  const once = http.get({ port, host: "127.0.0.1", createConnection: (options: net.NetConnectOpts) => { plain++; return net.connect(options); } }, res => {
    res.resume();
    res.on("end", resolve);
  });
  once.on("error", reject);
});
console.log("createConnection without an agent:", plain);
clientSocket.destroy();
agent.destroy();
server.close();
