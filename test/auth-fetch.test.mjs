import { test } from "node:test";
import assert from "node:assert/strict";
import { Agent } from "undici";
import { listen, mtlsServer, pem } from "./mtls-fixtures.mjs";

/**
 * Optional mTLS to service-didit-auth (auth-fetch.ts): a region that ships AUTH_MTLS_CERT and
 * AUTH_MTLS_KEY presents its client certificate; one that does not keeps the plain global fetch.
 */

delete process.env.AUTH_MTLS_CERT;
delete process.env.AUTH_MTLS_KEY;
const { authDispatcher, authFetch, fetchThrough } = await import("../dist/auth-fetch.js");
const cert = () => pem("client.crt");
const key = () => pem("client.key");

test("no dispatcher without both the certificate and its key", () => {
  assert.equal(authDispatcher(), undefined);
  assert.equal(authDispatcher(cert(), ""), undefined);
  assert.equal(authDispatcher("", key()), undefined);
  assert.equal(authDispatcher(" ", " "), undefined);
});

test("a certificate that is not X.509 is refused", () => {
  assert.throws(() => authDispatcher(key(), key()));
  assert.throws(() => authDispatcher("not a pem", key()));
});

test("with an X.509 certificate and its key the dispatcher is an undici Agent", () => {
  assert.ok(authDispatcher(cert(), key()) instanceof Agent);
});

test("auth calls present the client certificate when the deployment has one", async () => {
  const url = `${await listen(mtlsServer(), "https")}/auth/v2/introspect/`;
  const response = await fetchThrough(authDispatcher(cert(), key()))(url, { method: "POST" });

  assert.deepEqual(await response.json(), { client: "didit-mcp" });
});

test("a PEM with escaped line breaks still works", async () => {
  const escape = (value) => value.replace(/\n/g, "\\n");
  const response = await fetchThrough(authDispatcher(escape(cert()), escape(key())))(await listen(mtlsServer(), "https"));

  assert.equal(response.status, 200);
});

test("the server refuses the same call without the client certificate", async () => {
  await assert.rejects(fetchThrough(undefined)(await listen(mtlsServer(), "https")));
});

test("without the variables auth calls are the global fetch, request untouched", async () => {
  const original = globalThis.fetch;
  const calls = [];
  const init = { method: "POST" };

  globalThis.fetch = async (...args) => (calls.push(args), new Response("ok"));
  try {
    await authFetch("https://auth.example/", init);
  } finally {
    globalThis.fetch = original;
  }

  assert.deepEqual(calls, [["https://auth.example/", init]]);
});
