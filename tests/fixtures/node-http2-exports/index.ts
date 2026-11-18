// node:http2's module shape without sessions: the compat classes Astro checks with
// instanceof, the constants table and the settings helpers.
import http2, { Http2ServerResponse } from "node:http2";
import { Readable, Stream } from "node:stream";

console.log(Object.keys(http2).join(","));
console.log(Object.getPrototypeOf(Http2ServerResponse) === Stream, Object.getPrototypeOf(http2.Http2ServerRequest) === Readable);
console.log({} instanceof Http2ServerResponse, Object.keys(http2.constants).length, http2.constants.HTTP2_HEADER_STATUS, http2.constants.NGHTTP2_CANCEL);
console.log(http2.getPackedSettings({ enablePush: false, maxFrameSize: 20000, customSettings: { 9: 1 } }).toString("hex"));
console.log(JSON.stringify(http2.getUnpackedSettings(http2.getPackedSettings({ headerTableSize: 1, maxHeaderListSize: 7 }))));
console.log(JSON.stringify(http2.getDefaultSettings()), http2.getPackedSettings().length, String(http2.sensitiveHeaders));
const failures: [string, () => unknown][] = [
  ["range", () => http2.getPackedSettings({ maxFrameSize: 1 })],
  ["type", () => http2.getPackedSettings({ enablePush: 1 } as never)],
  ["view", () => http2.getUnpackedSettings(new DataView(new ArrayBuffer(6)) as never)],
  ["length", () => http2.getUnpackedSettings(new Uint8Array(5))],
  ["validate", () => http2.getUnpackedSettings(new Uint8Array([0, 5, 0, 0, 0, 1]), { validate: true })],
];
for (const [name, run] of failures) {
  try {
    run();
    console.log(name, "accepted");
  } catch (error) {
    const { code, message } = error as { code: string; message: string };
    console.log(name, (error as Error).name, code, message);
  }
}
