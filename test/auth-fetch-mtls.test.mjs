import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { listen, mtlsEnv, mtlsServer } from "./mtls-fixtures.mjs";

/**
 * A deployment with AUTH_MTLS_CERT and AUTH_MTLS_KEY: token introspection and every call to
 * DIDIT_AUTH_BASE_URL present the client certificate; the verification API is called as before.
 */

const auth = await listen(
  mtlsServer((peer, req) =>
    req.url.endsWith("/introspect/")
      ? { active: true, token_use: "mcp", sub: peer.subject?.CN, organization_id: "org-1", org_permissions: ["read:workflows"] }
      : { path: req.url, client: peer.subject?.CN },
  ),
  "https",
);
const verification = await listen(createServer((req, res) => res.end(JSON.stringify({ path: req.url }))), "http");

Object.assign(process.env, mtlsEnv(), {
  MCP_OAUTH_INTROSPECT_URL: `${auth}/auth/v2/introspect/`,
  DIDIT_AUTH_BASE_URL: `${auth}/auth/v2`,
  DIDIT_API_BASE_URL: `${verification}/v3`,
});
const { apiRequest } = await import("../dist/config.js");
const { IntrospectionTokenVerifier } = await import("../dist/auth/introspection-verifier.js");

test("token introspection presents the client certificate", async () => {
  const info = await new IntrospectionTokenVerifier().verifyAccessToken("header.payload.signature");

  assert.equal(info.extra.sub, "didit-mcp");
});

test("a call to the auth API presents the client certificate", async () => {
  assert.deepEqual(await apiRequest("/users/me/", { baseUrl: process.env.DIDIT_AUTH_BASE_URL }), { path: "/auth/v2/users/me/", client: "didit-mcp" });
});

test("a call to the verification API is the plain fetch, as before", async () => {
  assert.deepEqual(await apiRequest("/session/"), { path: "/v3/session/" });
});
