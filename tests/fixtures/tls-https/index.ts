import assert from "node:assert/strict";
import https from "node:https";

const target = process.env.BUNWASM_TLS_HTTPS_URL;
if (!target) throw new Error("BUNWASM_TLS_HTTPS_URL is required for the TLS HTTPS fixture");

const response = await new Promise<{ statusCode: number | undefined; body: string }>((resolve, reject) => {
  const request = https.get(target, response => {
    let body = "";
    response.setEncoding("utf8");
    response.on("data", chunk => { body += chunk; });
    response.on("end", () => resolve({ statusCode: response.statusCode, body }));
  });
  request.on("error", reject);
});

assert.equal(response.statusCode, 200);
assert.equal(response.body, "tls-https ok");
console.log("HTTPS request used verified guest TLS");
