import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

/**
 * Uploads through the real fetch, against a real server. Every other test replaces `globalThis.fetch`,
 * which skips the keep-alive pool: that is how a form Node built and npm undici sent as the text
 * "[object FormData]" reached production, where the API answered 415 to every file (prod 23-dec).
 */

const received = [];
const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);

  received.push({ type: request.headers["content-type"], body: Buffer.concat(chunks) });
  response.setHeader("Content-Type", "application/json").end("{}");
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
after(() => server.close());

process.env.DIDIT_API_BASE_URL = `http://127.0.0.1:${server.address().port}/v3`;
const { apiRequest, buildFormData, requestContext } = await import("../dist/config.js");
const { fetchThrough } = await import("../dist/auth-fetch.js");
const { Agent } = await import("undici");

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const form = () => buildFormData({ front_image: { base64: PNG.toString("base64") } }, { vendor_data: "José 日本" });

/** What the API parses out of the bytes it received. */
const parsed = ({ type, body }) => new Response(body, { headers: { "Content-Type": type } }).formData();

async function assertUploaded(request) {
  assert.match(request.type, /^multipart\/form-data; boundary=/);
  const fields = await parsed(request);
  const file = fields.get("front_image");

  assert.equal(fields.get("vendor_data"), "José 日本");
  assert.equal(file.name, "front_image.png");
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), PNG);
}

test("a file upload reaches the API as a multipart form with its file", async () => {
  await requestContext.run({ accessToken: "t" }, () => apiRequest("/id-verification/", { method: "POST", form: form() }));

  await assertUploaded(received.at(-1));
});

test("a file upload through a client-certificate dispatcher is a multipart form too", async () => {
  const dispatcher = new Agent();

  await fetchThrough(dispatcher)(`${process.env.DIDIT_API_BASE_URL}/id-verification/`, { method: "POST", body: form() });
  await dispatcher.close();

  await assertUploaded(received.at(-1));
});

test("a JSON body still travels as JSON", async () => {
  await requestContext.run({ accessToken: "t" }, () => apiRequest("/session/", { method: "POST", json: { a: 1 } }));

  assert.equal(received.at(-1).type, "application/json");
  assert.deepEqual(JSON.parse(received.at(-1).body), { a: 1 });
});
