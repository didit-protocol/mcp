import { test } from "node:test";
import assert from "node:assert/strict";

/**
 * An auth service that does not answer is not an invalid token: a local first-try run of the
 * staging demo prompt (2026-11-04) got "Introspection request failed: TimeoutError" as a 401, and
 * the assistant told the user their session had expired in the middle of a workflow build.
 */

process.env.MCP_OAUTH_INTROSPECT_URL = "https://auth.example.test/introspect/";
const { IntrospectionTokenVerifier } = await import("../dist/auth/introspection-verifier.js");

// A person's access token is a JWT. A string with no dot would be introspected as an API key.
const TOKEN = "header.payload.signature";

const active = { active: true, token_use: "mcp", sub: "u-1", organization_id: "org-1", org_permissions: ["read:workflows"] };
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function auth(answers) {
  let calls = 0;
  globalThis.fetch = async () => {
    const answer = answers[Math.min(calls, answers.length - 1)];
    calls += 1;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return () => calls;
}

test("a timeout is retried once and the token verifies on the second answer", async () => {
  const calls = auth([new DOMException("The operation was aborted due to timeout", "TimeoutError"), json(active)]);

  const info = await new IntrospectionTokenVerifier().verifyAccessToken(TOKEN);

  assert.equal(info.extra.sub, "u-1");
  assert.equal(calls(), 2);
});

test("an auth service that keeps failing is a server error, never an invalid token", async () => {
  const calls = auth([json({}, 503), new Error("ECONNRESET")]);

  await assert.rejects(new IntrospectionTokenVerifier().verifyAccessToken(TOKEN), (error) => {
    assert.equal(error.constructor.name, "AuthServiceUnavailableError");
    assert.equal(error.errorCode, "server_error", "still a ServerError for a tool call that re-checks access");
    assert.match(error.message, /Token introspection unavailable/);
    return true;
  });
  assert.equal(calls(), 2);
});

test("an inactive token and a 4xx stay an invalid token, without a retry", async () => {
  const inactive = auth([json({ active: false })]);
  await assert.rejects(new IntrospectionTokenVerifier().verifyAccessToken(TOKEN), (error) => {
    assert.equal(error.constructor.name, "InvalidTokenError");
    return true;
  });
  assert.equal(inactive(), 1);

  const refused = auth([json({ detail: "bad client" }, 401)]);
  await assert.rejects(new IntrospectionTokenVerifier().verifyAccessToken(TOKEN), (error) => {
    assert.equal(error.constructor.name, "InvalidTokenError");
    return true;
  });
  assert.equal(refused(), 1);
});

test("a throttled auth service (429) is retried and then a server error, not an expired token", async () => {
  const calls = auth([json({ detail: "slow down" }, 429), json({ detail: "slow down" }, 429)]);

  await assert.rejects(new IntrospectionTokenVerifier().verifyAccessToken(TOKEN), (error) => {
    assert.equal(error.constructor.name, "AuthServiceUnavailableError");
    assert.equal(error.errorCode, "server_error", "still a ServerError for a tool call that re-checks access");
    return true;
  });
  assert.equal(calls(), 2);
});

// an internal issue review: the per-call answer carries the member's current permissions, and RFC 7662
// scope values may be a space-delimited string. Reading only the array made `permissions`
// undefined, which skipped every permission test and forwarded a demotion.
test("the per-call answer reads org_permissions as an array or a space-delimited string", async () => {
  const verifier = new IntrospectionTokenVerifier();
  const answer = (permissions) =>
    auth([json({ active: true, org_role: "Admin", org_permissions: permissions, accessible_applications: [] })]);

  answer(["read:sessions", "list:sessions"]);
  assert.deepEqual((await verifier.organizationAccess(TOKEN, "org-1")).permissions, ["read:sessions", "list:sessions"]);

  answer("read:sessions  list:sessions");
  assert.deepEqual((await verifier.organizationAccess(TOKEN, "org-1")).permissions, ["read:sessions", "list:sessions"]);

  // Absent is unknown (undeclared), never "this role has no permissions": the two must not be
  // confused, or a tool with no role check would be refused for a role that was merely not listed.
  answer(undefined);
  assert.equal((await verifier.organizationAccess(TOKEN, "org-1")).permissions, undefined);
});

// Where the organization role comes from is the auth service's to say (`org_role_source`). The
// server reads its word as it is and never fills one in: an answer that does not state it stays
// "not stated", which is what keeps the older proof (the membership route's refusal) in use.
test("the per-call answer reads where the organization role comes from, and never fills it in", async () => {
  const verifier = new IntrospectionTokenVerifier();
  const answer = (extra) =>
    auth([json({ active: true, org_role: "Reader", org_permissions: [], accessible_applications: [], ...extra })]);

  answer({ org_role_source: "staff_org_access" });
  assert.equal((await verifier.organizationAccess(TOKEN, "org-1")).roleSource, "staff_org_access");

  answer({ org_role_source: "membership" });
  assert.equal((await verifier.organizationAccess(TOKEN, "org-1")).roleSource, "membership");

  // Said, and empty: the answer names no role, so there is nothing it comes from.
  answer({ org_role: null, org_role_source: null });
  assert.equal((await verifier.organizationAccess(TOKEN, "org-1")).roleSource, null);

  // Anything that is not a word is not a source.
  answer({ org_role_source: true });
  assert.equal((await verifier.organizationAccess(TOKEN, "org-1")).roleSource, null);

  // Not stated at all (an auth service from before it did).
  answer({});
  assert.equal("roleSource" in (await verifier.organizationAccess(TOKEN, "org-1")), false);
});
