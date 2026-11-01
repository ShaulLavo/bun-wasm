import assert from "node:assert/strict";
import https from "node:https";

export async function runTlsHttpsClient(url: string): Promise<{ status: number | undefined; body: string }> {
  const result = await new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const request = https.get(url, response => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, body }));
    });
    request.on("error", reject);
  });
  assert.equal(result.status, 200);
  assert.equal(result.body, "tls-https ok");
  return result;
}
