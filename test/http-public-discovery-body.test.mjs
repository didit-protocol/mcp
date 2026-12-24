import { createRequire } from "node:module";
import http from "node:http";
import { gzipSync } from "node:zlib";
import test from "node:test";
import assert from "node:assert/strict";

// With MCP_PUBLIC_DISCOVERY the server reads a body before sign-in, to see which method it names.
// Only a small, uncompressed one.

process.env.MCP_RESOURCE_URI = "https://mcp.didit.me/mcp";
process.env.DIDIT_OIDC_DISCOVERY_URL = "https://business.didit.me/.well-known/oauth-authorization-server";
process.env.MCP_PUBLIC_DISCOVERY = "true";
delete process.env.MCP_JSON_BODY_LIMIT;

globalThis.fetch = async () =>
  new Response(
    JSON.stringify({
      issuer: "https://business.didit.me",
      authorization_endpoint: "https://business.didit.me/authorize",
      token_endpoint: "https://business.didit.me/api/auth/oauth-token",
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );

const require = createRequire(import.meta.url);
const { createHttpApp } = require("../dist/http.js");

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "probe", version: "1" } },
};

function post(server, payload, headers = {}) {
  const { port } = server.address();
  return new Promise((resolve, reject) => {
    let answered = false;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      },
      (res) => {
        answered = true;
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    req.on("error", (error) => answered || reject(error));
    req.end(payload);
  });
}

test("public discovery reads a small plain body before sign-in and nothing else", async (t) => {
  const server = (await createHttpApp()).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const small = JSON.stringify(INITIALIZE);
  const large = JSON.stringify({ ...INITIALIZE, padding: "x".repeat(2 * 1024 * 1024) });
  const length = (payload) => ({ "Content-Length": Buffer.byteLength(payload) });

  assert.equal(await post(server, small, length(small)), 200);
  assert.equal(await post(server, large, length(large)), 401, "a declared large body is refused unread");
  assert.equal(await post(server, large, { "Transfer-Encoding": "chunked" }), 413, "an undeclared one stops at the small limit");
  const packed = gzipSync(small);
  assert.equal(await post(server, packed, { ...length(packed), "Content-Encoding": "gzip" }), 415);
});
