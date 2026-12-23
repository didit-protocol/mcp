import { test } from "node:test";
import assert from "node:assert/strict";
import { requestContext } from "../dist/config.js";
import { DiditError } from "../dist/security.js";
import { applicationApiKey, applicationApiKeyHeaders } from "../dist/app-api-key.js";

// The application API key the Bank data tools send (tools/bank-data.ts): the two reads the auth service
// answers it on, and what each refusal tells the caller. Every body carries the exact field set of the
// backend code that returns it (file:line cited); ids, timestamps and the key itself are placeholders.

delete process.env.DIDIT_ACCESS_TOKEN;

const AUTH = "https://apx.didit.me/auth/v2";
const ORG = "1f0e6b7a-4c2d-4e11-9a3b-8d5f2c6e0a10";
const APP = "2b7d9c4e-6a1f-4b83-8c2d-9e0f1a2b3c40";
const TOKEN = "tok-user";
// A placeholder, never a live credential: the stub below terminates every request.
const API_KEY = "recorded-application-api-key";

// The console application read (declared without a trailing slash), then the owner/admin
// membership read it falls back to.
const CONSOLE_KEY_URL = `${AUTH}/organizations/${ORG}/applications/${APP}`;
const ME_KEY_URL = `${AUTH}/organizations/me/${ORG}/applications/${APP}/`;

// GET /organizations/{org}/applications/{app} (service-didit-auth ApplicationModelSerializer;
// key order asserted by tests/organizations/views/test_application.py:231-253).
const CONSOLE_APPLICATION = {
  uuid: APP,
  permissions: ["read:sessions"],
  name: "Recorded application",
  client_id: "recorded-client-id",
  client_secret: API_KEY,
  website_url: "",
  redirect_uris: [],
  client_secret_updated_at: null,
  client_secret_last_used_at: null,
  previous_client_secret_expires_at: null,
  client_secret_prefix: "",
  client_secret_last4: "",
  created_at: "2026-02-11T09:14:22.318000Z",
  terms_url: "",
  privacy_url: "",
  products: ["phone_verification"],
  description: null,
  logo: null,
  is_app_already_setup: true,
  default_scopes: [],
  mode: "live",
};

// The same read for a role without create:sessions, or a console browser session on a live
// application while LIVE_PRIMARY_SECRET_REVEAL_ONLY is on (serializers/applications.py:100-111).
const CONSOLE_APPLICATION_KEY_HIDDEN = { ...CONSOLE_APPLICATION, client_secret: "" };

// GET /organizations/me/{org}/applications/{app}/ (organizations/views/me.py:65-98, where
// api_key is the client's primary secret).
const ME_APPLICATION = {
  uuid: APP,
  name: "Recorded application",
  client_id: "recorded-client-id",
  api_key: API_KEY,
  website_url: "",
  redirect_uris: [],
  terms_url: "",
  privacy_url: "",
  description: null,
  created_at: "2026-02-11T09:14:22.318000Z",
  products: ["phone_verification"],
};

// has_privileges refusals on the console read, and the hardcoded role check on the
// membership read (me.py:286-287).
const CONSOLE_FORBIDDEN = { detail: "You do not have permission to perform this action." };
const ME_FORBIDDEN = { detail: "Only organization owners and admins can manage applications." };

// The console read for an MCP sign-in whose consented scopes leave out didit:management, the
// scope that grants the `applications` resource (core/permissions.py:312, mcp_scopes.py:50-58).
const CONSOLE_SCOPE_REFUSED = { detail: "This token's scope does not permit this action." };

const scope = { accessToken: TOKEN, organizationId: ORG, applicationId: APP };
const inScope = (run) => requestContext.run(scope, run);

/**
 * One recording fetch stub per test. Routes are keyed by origin+pathname and hold
 * `{ body, status }`; anything unrouted 404s, so an unexpected path is a visible failure.
 * `setRoutes` swaps the table without installing a second mock on the same method.
 */
function stubFetch(t, initial = {}) {
  const calls = [];
  let routes = { ...initial };
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const parsed = new URL(String(url));
    calls.push({ url: parsed, method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body });
    const route = routes[`${parsed.origin}${parsed.pathname}`];
    if (route === undefined) return Response.json({ detail: "Not found." }, { status: 404 });
    return Response.json(route.body, { status: route.status ?? 200 });
  });
  return {
    calls,
    setRoutes(next) {
      routes = { ...next };
    },
  };
}

/** The console application read the key comes from, overridable per test. */
const keyRoute = (body = CONSOLE_APPLICATION, status = 200) => ({ [CONSOLE_KEY_URL]: { body, status } });

/** The console read refused, and the owner/admin membership read answering `body`. */
const fallbackKeyRoutes = (body = ME_APPLICATION, status = 200) => ({
  [CONSOLE_KEY_URL]: { body: CONSOLE_FORBIDDEN, status: 403 },
  [ME_KEY_URL]: { body, status },
});

test("the api-key is read per call and never cached in module state", async (t) => {
  const { calls } = stubFetch(t, keyRoute());
  for (let read = 0; read < 3; read += 1) assert.equal(await inScope(() => applicationApiKey()), API_KEY);
  assert.deepEqual(calls.map((call) => call.url.href), [CONSOLE_KEY_URL, CONSOLE_KEY_URL, CONSOLE_KEY_URL]);
});

test("an API key connection uses its own key without a read", async (t) => {
  const { calls } = stubFetch(t);
  assert.equal(await requestContext.run({ apiKey: "connection-key" }, () => applicationApiKey()), "connection-key");
  assert.equal(calls.length, 0);
});

test("a refused console read falls back to the owner/admin read (a local didit_account_login token)", async (t) => {
  const { calls } = stubFetch(t, fallbackKeyRoutes());
  assert.equal(await inScope(() => applicationApiKey()), API_KEY);
  assert.deepEqual(
    calls.map((call) => call.url.href),
    [CONSOLE_KEY_URL, ME_KEY_URL],
  );
  assert.equal(calls[1].headers.Authorization, `Bearer ${TOKEN}`);
});

test("a caller neither read lets through is told which roles can", async (t) => {
  const { calls } = stubFetch(t, fallbackKeyRoutes(ME_FORBIDDEN, 403));
  await assert.rejects(inScope(() => applicationApiKey()), (error) => {
    assert.ok(error instanceof DiditError);
    assert.equal(error.shape.code, "forbidden");
    assert.equal(error.shape.status, 403);
    assert.match(error.shape.message, /owners and admins/);
    assert.match(error.shape.hint, /create:sessions \(Owner, Admin or Developer\)/);
    assert.match(error.shape.hint, /organization owner or admin/);
    return true;
  });
  assert.deepEqual(
    calls.map((call) => call.url.href),
    [CONSOLE_KEY_URL, ME_KEY_URL],
  );
});

test("a sign-in refused for its scopes is told to add didit:management, and never falls back", async (t) => {
  // The owner/admin read checks the grant's organizations but not its scopes (me.py:263-276), so
  // falling back would hand an owner's verification-only sign-in the key it was not granted.
  const { calls } = stubFetch(t, {
    ...keyRoute(CONSOLE_SCOPE_REFUSED, 403),
    [ME_KEY_URL]: { body: ME_APPLICATION },
  });
  await assert.rejects(inScope(() => applicationApiKey()), (error) => {
    assert.ok(error instanceof DiditError);
    assert.equal(error.shape.code, "missing_scope");
    assert.equal(error.shape.status, 403);
    assert.equal(error.shape.message, CONSOLE_SCOPE_REFUSED.detail);
    assert.match(error.shape.hint, /didit:management scope/);
    assert.ok(!/different role|Owner, Admin or Developer/.test(error.shape.hint), "a scope gap was blamed on the role");
    return true;
  });
  assert.deepEqual(
    calls.map((call) => call.url.href),
    [CONSOLE_KEY_URL],
  );
});

test("any other console read failure is reported as is, without the fallback read", async (t) => {
  const { calls } = stubFetch(t, keyRoute({ detail: "Not found." }, 404));
  await assert.rejects(
    inScope(() => applicationApiKey()),
    (error) => error instanceof DiditError && error.shape.code === "not_found",
  );
  assert.deepEqual(
    calls.map((call) => call.url.href),
    [CONSOLE_KEY_URL],
  );
});

test("a hidden or missing key is an error, never a blank key", async (t) => {
  const { setRoutes } = stubFetch(t);
  const blanks = [
    ["console read without create:sessions", keyRoute(CONSOLE_APPLICATION_KEY_HIDDEN)],
    ["console read with a null key", keyRoute({ ...CONSOLE_APPLICATION, client_secret: null })],
    ["console read with no key field", keyRoute({})],
    ["owner/admin read with a hidden key", fallbackKeyRoutes({ ...ME_APPLICATION, api_key: "" })],
    ["owner/admin read with no key field", fallbackKeyRoutes({})],
  ];
  for (const [name, keys] of blanks) {
    setRoutes(keys);
    await assert.rejects(
      inScope(() => applicationApiKey()),
      (error) => {
        assert.ok(error instanceof DiditError);
        assert.equal(error.shape.code, "missing_scope");
        assert.match(error.shape.hint, /create:sessions/);
        assert.match(error.shape.hint, /Didit MCP connector/);
        return true;
      },
      name,
    );
  }
});

test("the api-key read guards both routing ids before any request", async (t) => {
  const { calls } = stubFetch(t, keyRoute());
  for (const id of ["../unexpected-resource", ".", "..", "one/two", "id?query", "id#fragment"]) {
    for (const override of [{ organizationId: id }, { applicationId: id }]) {
      await assert.rejects(
        requestContext.run({ ...scope, ...override }, () => applicationApiKey()),
        (error) => error instanceof DiditError && error.shape.code === "bad_request",
        JSON.stringify(override),
      );
    }
  }
  assert.equal(calls.length, 0);
});

test("applicationApiKeyHeaders carries the key and nothing else", async (t) => {
  stubFetch(t, keyRoute());
  assert.deepEqual(await inScope(() => applicationApiKeyHeaders()), {
    "Content-Type": "application/json",
    "x-api-key": API_KEY,
  });
  assert.equal(await inScope(() => applicationApiKey()), API_KEY);
});
