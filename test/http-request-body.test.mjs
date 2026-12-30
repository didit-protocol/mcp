import { createRequire } from "node:module";
import http from "node:http";
import { gzipSync } from "node:zlib";
import test from "node:test";
import assert from "node:assert/strict";

// Who gets a request body read, and how much of it (src/http.ts). Nobody without a usable
// credential gets a body parsed, no compressed body is inflated, and only a signed-in MCP call
// gets the upload limit. The bodies sent without a credential here are NOT valid JSON, so an
// answer of 401 also says nothing tried to parse them.

process.env.MCP_RESOURCE_URI = "https://mcp.didit.me/mcp";
process.env.DIDIT_OIDC_DISCOVERY_URL = "https://business.didit.me/.well-known/oauth-authorization-server";
process.env.MCP_OAUTH_INTROSPECT_URL = "https://auth.example.test/introspect/";
delete process.env.MCP_JSON_BODY_LIMIT;
delete process.env.MCP_PUBLIC_DISCOVERY;

const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

globalThis.fetch = async (url, init) => {
  if (String(url) === process.env.MCP_OAUTH_INTROSPECT_URL) {
    const active = String(init?.body).includes("good.access.token");
    return json(active ? { active, sub: "u-1", token_use: "mcp", client_id: "test", scope: "didit:management", exp: Math.floor(Date.now() / 1000) + 600 } : { active });
  }
  return json({
    issuer: "https://business.didit.me",
    authorization_endpoint: "https://business.didit.me/authorize",
    token_endpoint: "https://business.didit.me/api/auth/oauth-token",
  });
};

const require = createRequire(import.meta.url);
const { createHttpApp } = require("../dist/http.js");

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "probe", version: "1" } },
};
const LARGE_JUNK = "{".repeat(2 * 1024 * 1024);
const LARGE_VALID = JSON.stringify({ ...INITIALIZE, params: { ...INITIALIZE.params, padding: "x".repeat(2 * 1024 * 1024) } });
const GOOD = { Authorization: "Bearer good.access.token" };

function post(server, payload, { path = "/mcp", headers = {} } = {}) {
  const { port } = server.address();
  return new Promise((resolve, reject) => {
    let answered = false;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Content-Length": Buffer.byteLength(payload),
          ...headers,
        },
      },
      (res) => {
        answered = true;
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    // A refusal may close the connection while the body is still being written.
    req.on("error", (error) => answered || reject(error));
    req.end(payload);
  });
}

async function serve(t) {
  const server = (await createHttpApp()).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server;
}

const MCP_PATHS = ["/mcp", "/", "/mcp/payments"];

test("without a credential a body is refused unread, large or compressed", async (t) => {
  const server = await serve(t);
  for (const path of MCP_PATHS) {
    assert.equal(await post(server, LARGE_JUNK, { path }), 401, `large, ${path}`);
    assert.equal(await post(server, gzipSync("{not json"), { path, headers: { "Content-Encoding": "gzip" } }), 401, `gzip, ${path}`);
  }
});

test("with a token that does not verify a body is refused unread", async (t) => {
  const server = await serve(t);
  assert.equal(await post(server, LARGE_JUNK, { headers: { Authorization: "Bearer stale.access.token" } }), 401);
});

test("a compressed body is not inflated, even from a signed-in caller", async (t) => {
  const server = await serve(t);
  for (const encoding of ["gzip", "deflate", "br"]) {
    const status = await post(server, gzipSync(JSON.stringify(INITIALIZE)), { headers: { ...GOOD, "Content-Encoding": encoding } });
    assert.equal(status, 415, encoding);
  }
});

test("a signed-in caller still sends an upload-sized body", async (t) => {
  const server = await serve(t);
  for (const path of MCP_PATHS) assert.equal(await post(server, LARGE_VALID, { path, headers: GOOD }), 200, path);
});

test("a route that takes no body does not parse one", async (t) => {
  const server = await serve(t);
  for (const path of ["/healthz", "/register", "/token", "/.well-known/oauth-protected-resource"]) {
    assert.notEqual(await post(server, "{not json", { path }), 400, path);
  }
});
