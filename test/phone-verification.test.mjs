import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/index.js";
import { requestContext } from "../dist/config.js";
import { DiditError } from "../dist/security.js";
import { TOOL_PERMISSIONS } from "../dist/permissions.js";
import { phoneCheck, phoneSend } from "../dist/tools/standalone.js";

// The phone code tools on both kinds of connection: a person's sign-in calls the console's
// /organization/{org}/application/{app}/apis/phone/{send,check}/ with their own Bearer, and an API
// key connection the public {API}/phone/{send,check}/ with its own key. Neither reads another
// credential first. Each body below carries the exact field set and literal strings of the backend
// code that returns it (file:line cited); ids, timestamps and the key itself are placeholders.

delete process.env.DIDIT_ACCESS_TOKEN;

const API = "https://verification.didit.me/v3";
const ORG = "1f0e6b7a-4c2d-4e11-9a3b-8d5f2c6e0a10";
const APP = "2b7d9c4e-6a1f-4b83-8c2d-9e0f1a2b3c40";
const TOKEN = "tok-user";
// A placeholder, never a live credential: the stub below terminates every request.
const API_KEY = "recorded-application-api-key";
const PHONE = "+14155552671";
const CONSOLE_CHECKS = `${API}/organization/${ORG}/application/${APP}/apis`;

// POST /phone/send/ 200 (apis/views/phone.py:294-303).
const SEND_SUCCESS = {
  request_id: "6c1d0f2a-3b48-4c57-9d21-7e8f9a0b1c23",
  status: "Success",
  reason: null,
  risk_factors: [],
  vendor_data: "customer-42",
  metadata: { plan: "recorded" },
};

// The same response for a send while an earlier code is still pending (is_retry, phone.py:154-227).
const SEND_RETRY = { ...SEND_SUCCESS, request_id: "7d2e1a3b-4c59-4d68-8e32-8f9a0b1c2d34", status: "Retry" };

// POST /phone/send/ 200 when the number was refused (phone.py:224-228, 277-288).
const SEND_BLOCKED = {
  ...SEND_SUCCESS,
  request_id: "8e3f2b4c-5d6a-4e79-9f43-9a0b1c2d3e45",
  status: "Blocked",
  reason: "suspicious",
  risk_factors: ["disposable_number"],
};

// POST /phone/send/ on a sandbox application: the mock carries no risk_factors
// (core/sandbox/mock_router.py:355-363).
const SEND_SANDBOX = {
  request_id: "1c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f",
  status: "Success",
  reason: null,
  vendor_data: null,
  metadata: null,
};

// POST /phone/check/ on a sandbox application: the mock approves whatever code was sent
// (core/sandbox/mock_router.py:366-383, wired in at phone.py:326-330).
const CHECK_SANDBOX = {
  request_id: "2d5e6f70-8b9c-4dae-9f10-2b3c4d5e6f70",
  status: "Approved",
  message: "The verification code is correct.",
  phone: {
    status: "Approved",
    phone_number: PHONE,
    country_code: null,
    carrier_name: "Sandbox Mobile",
    line_type: "mobile",
    flags: [],
  },
  vendor_data: null,
  metadata: null,
  created_at: "2026-10-16T15:03:27.204000+00:00",
};

// POST /phone/check/ 200 approved (phone.py:459-476; `phone` from PhoneV2Serializer,
// phone/serializers/phone.py:121-148, carrier from CarrierSerializer :42-47, lifecycle :190-300).
const CHECK_APPROVED = {
  request_id: "6c1d0f2a-3b48-4c57-9d21-7e8f9a0b1c23",
  status: "Approved",
  message: "The verification code is correct.",
  phone: {
    status: "Approved",
    phone_number_prefix: "+1",
    phone_number: "4155552671",
    full_number: PHONE,
    country_code: "US",
    country_name: "United States",
    carrier: { name: "Recorded Carrier", type: "mobile" },
    is_disposable: false,
    is_virtual: false,
    verification_method: "whatsapp",
    verification_attempts: 1,
    verified_at: "2026-10-16T14:58:03.412000Z",
    warnings: [],
    lifecycle: [
      {
        type: "PHONE_VERIFICATION_MESSAGE_SENT",
        timestamp: "2026-10-16T14:57:41.118000Z",
        details: { status: "Success", reason: null, channel: "whatsapp", actual_channel: "whatsapp" },
        fee: 0.0687,
      },
      {
        type: "VALID_CODE_ENTERED",
        timestamp: "2026-10-16T14:58:03.401000Z",
        details: { code_tried: "483920", status: "Approved" },
        fee: 0,
      },
      { type: "PHONE_VERIFICATION_APPROVED", timestamp: "2026-10-16T14:58:03.412000Z", details: null, fee: 0 },
    ],
    matches: [],
  },
  vendor_data: "customer-42",
  metadata: { plan: "recorded" },
  created_at: "2026-10-16T14:58:03.420000Z",
};

// POST /phone/check/ 200, wrong code with attempts left (phone.py:426-442).
const CHECK_FAILED = {
  request_id: "9a2b3c4d-5e6f-4a70-8b91-c2d3e4f5a607",
  status: "Failed",
  message: "The verification code is incorrect. Attempts remaining: 2",
  phone: null,
  vendor_data: "customer-42",
  metadata: null,
  created_at: "2026-10-16T15:01:44.551000Z",
};

// POST /phone/check/ 200 for a number with no pending code (phone.py:403-417). This is the
// call the issue accepts as live proof for the check tool: it delivers nothing and bills nothing.
const CHECK_EXPIRED_OR_NOT_FOUND = {
  request_id: "0b3c4d5e-6f70-4b81-9c02-d3e4f5a6b718",
  status: "Expired or Not Found",
  message: "No pending phone verification found in the last 5 minutes.",
  vendor_data: null,
  metadata: null,
  created_at: "2026-10-16T15:02:11.907000Z",
};

// POST /phone/send/ 429 (phone.py:264-275, phone/utils/rate_limit.py:1-8).
const SEND_RATE_LIMITED = {
  detail: "Too many verification attempts. Please try again later.",
  code: "PHONE_RATE_LIMITED",
};

// POST /phone/send/ 403 on a short balance (phone.py:144-148).
const SEND_NO_BALANCE = { error: "You don't have enough credits to perform this request." };

// POST /phone/send/ 403 on a live application before the organization's first top-up
// (phone.py:115-119, applications/models/organization.py:121-125).
const SEND_TOP_UP_REQUIRED = {
  detail:
    "To protect against abuse, phone verification is disabled until your organization has a paid plan or makes its " +
    "first top-up. You can still test it for free on a sandbox application.",
};

const scope = {
  accessToken: TOKEN,
  organizationId: ORG,
  applicationId: APP,
  toolName: "didit_verify_phone_send",
};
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

const sendRoutes = (body = SEND_SUCCESS, status = 200) => ({ [`${CONSOLE_CHECKS}/phone/send/`]: { body, status } });

const checkRoutes = (body = CHECK_APPROVED, status = 200) => ({ [`${CONSOLE_CHECKS}/phone/check/`]: { body, status } });

const textOf = (res) => res.content.map((c) => c.text).join("\n");

/** Capture the JSON audit lines written to stderr while `fn` runs (audit-log.test.mjs pattern). */
async function captureAuditLines(fn) {
  const lines = [];
  const original = console.error;
  console.error = (line) => lines.push(String(line));
  try {
    await fn();
  } finally {
    console.error = original;
  }
  return lines;
}

async function withClient({ authInfo, hosted = true } = {}, fn) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer({ hosted });
  await server.connect(serverTransport);
  if (authInfo) {
    const onmessage = serverTransport.onmessage?.bind(serverTransport);
    serverTransport.onmessage = (msg, extra) => onmessage?.(msg, { ...extra, authInfo });
  }
  const client = new Client({ name: "phone-verification-test", version: "1.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);
  try {
    return await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}

/** Run with MCP_PERMISSION_MODE set (permissions.test.mjs pattern). */
async function withMode(mode, fn) {
  const previous = process.env.MCP_PERMISSION_MODE;
  process.env.MCP_PERMISSION_MODE = mode;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.MCP_PERMISSION_MODE;
    else process.env.MCP_PERMISSION_MODE = previous;
  }
}

// A Developer, with what the codes need of the role (organization_role.py:115-127) and only the scope their checks need.
const DEVELOPER = {
  token: TOKEN,
  clientId: "client-1",
  scopes: ["didit:verification", "read:sessions", "create:sessions", "write:api-keys"],
  extra: { sub: "user-1", organization_id: ORG },
};

// A Reader: reads applications and sessions, never creates them (organization_role.py:21-32).
const READER = {
  token: TOKEN,
  clientId: "client-1",
  scopes: ["didit:verification", "didit:management", "read:applications", "read:sessions", "list:sessions"],
  extra: { sub: "user-2", organization_id: ORG },
};

test("a person's send and check run on their own sign-in, and no key is read", async (t) => {
  const { calls } = stubFetch(t, { ...sendRoutes(), ...checkRoutes() });
  const as = (toolName, run) => requestContext.run({ ...scope, toolName }, run);
  const sent = await as("didit_verify_phone_send", () => phoneSend({ phone_number: PHONE, vendor_data: "customer-42", metadata: { plan: "recorded" } }));
  const checked = await as("didit_verify_phone_check", () => phoneCheck({ phone_number: PHONE, code: "483920" }));

  assert.deepEqual(sent, SEND_SUCCESS);
  assert.deepEqual(checked, CHECK_APPROVED);
  assert.deepEqual(
    calls.map(({ method, url, body }) => ({ method, url: url.href, body: JSON.parse(body) })),
    [
      { method: "POST", url: `${CONSOLE_CHECKS}/phone/send/`, body: { phone_number: PHONE, vendor_data: "customer-42", metadata: { plan: "recorded" } } },
      { method: "POST", url: `${CONSOLE_CHECKS}/phone/check/`, body: { phone_number: PHONE, code: "483920" } },
    ],
  );
  for (const { headers } of calls) {
    assert.equal(headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(headers["x-api-key"], undefined);
    assert.equal(headers["Content-Type"], "application/json");
  }
  // Each request names its own tool, which is what the audit log records it under.
  assert.deepEqual(
    calls.map(({ headers }) => headers["User-Agent"].split(" ").at(-1)),
    ["tool/didit_verify_phone_send", "tool/didit_verify_phone_check"],
  );
});

test("an API key connection sends and checks on the public API with its own key", async (t) => {
  const { calls } = stubFetch(t, {
    [`${API}/phone/send/`]: { body: SEND_SUCCESS },
    [`${API}/phone/check/`]: { body: CHECK_APPROVED },
  });
  const byKey = (run) => requestContext.run({ apiKey: API_KEY, organizationId: ORG, applicationId: APP }, run);
  assert.deepEqual(await byKey(() => phoneSend({ phone_number: PHONE })), SEND_SUCCESS);
  assert.deepEqual(await byKey(() => phoneCheck({ phone_number: PHONE, code: "483920" })), CHECK_APPROVED);

  assert.deepEqual(calls.map((call) => call.url.href), [`${API}/phone/send/`, `${API}/phone/check/`]);
  for (const { headers } of calls) {
    assert.equal(headers["x-api-key"], API_KEY);
    assert.equal(headers.Authorization, undefined);
  }
});

test("every send and check outcome is returned unchanged", async (t) => {
  const { setRoutes } = stubFetch(t);
  const outcomes = [
    ["send Success", () => phoneSend({ phone_number: PHONE }), sendRoutes(SEND_SUCCESS), SEND_SUCCESS],
    ["send Retry", () => phoneSend({ phone_number: PHONE }), sendRoutes(SEND_RETRY), SEND_RETRY],
    ["send Blocked", () => phoneSend({ phone_number: PHONE }), sendRoutes(SEND_BLOCKED), SEND_BLOCKED],
    ["send on a sandbox application", () => phoneSend({ phone_number: PHONE }), sendRoutes(SEND_SANDBOX), SEND_SANDBOX],
    [
      "check Approved",
      () => phoneCheck({ phone_number: PHONE, code: "483920" }),
      checkRoutes(CHECK_APPROVED),
      CHECK_APPROVED,
    ],
    [
      "check Failed",
      () => phoneCheck({ phone_number: PHONE, code: "000000" }),
      checkRoutes(CHECK_FAILED),
      CHECK_FAILED,
    ],
    [
      "check Expired or Not Found",
      () => phoneCheck({ phone_number: PHONE, code: "000000" }),
      checkRoutes(CHECK_EXPIRED_OR_NOT_FOUND),
      CHECK_EXPIRED_OR_NOT_FOUND,
    ],
    [
      "check on a sandbox application",
      () => phoneCheck({ phone_number: PHONE, code: "000000" }),
      checkRoutes(CHECK_SANDBOX),
      CHECK_SANDBOX,
    ],
  ];
  for (const [name, run, routes, expected] of outcomes) {
    setRoutes(routes);
    assert.deepEqual(await inScope(run), expected, name);
  }
});

test("a throttled send, a short balance and a first top-up still due surface as structured errors", async (t) => {
  const { calls, setRoutes } = stubFetch(t);
  const failures = [
    ["rate_limited", sendRoutes(SEND_RATE_LIMITED, 429), /Too many verification attempts/],
    ["forbidden", sendRoutes(SEND_NO_BALANCE, 403), /enough credits/],
    ["forbidden", sendRoutes(SEND_TOP_UP_REQUIRED, 403), /first top-up\. You can still test it for free on a sandbox/],
  ];
  for (const [code, routes, message] of failures) {
    setRoutes(routes);
    calls.length = 0;
    await assert.rejects(
      inScope(() => phoneSend({ phone_number: PHONE })),
      (error) =>
        error instanceof DiditError && error.shape.code === code && message.test(error.shape.message),
      `${code} ${message}`,
    );
    assert.equal(calls.length, 1, "a refused send is not sent again");
  }
});

test("both routing ids are guarded before any request", async (t) => {
  const { calls } = stubFetch(t, sendRoutes());
  for (const id of ["../unexpected-resource", ".", "..", "one/two", "id?query", "id#fragment"]) {
    for (const override of [{ organizationId: id }, { applicationId: id }]) {
      await assert.rejects(
        requestContext.run({ ...scope, ...override }, () => phoneSend({ phone_number: PHONE })),
        (error) => error instanceof DiditError && error.shape.code === "bad_request",
        JSON.stringify(override),
      );
    }
  }
  assert.equal(calls.length, 0);
});

test("the dispatcher runs both tools on the person's sign-in and logs no credential", async (t) => {
  const { calls } = stubFetch(t, { ...sendRoutes(), ...checkRoutes(CHECK_EXPIRED_OR_NOT_FOUND) });

  const auditLines = await captureAuditLines(async () => {
    await withClient({ authInfo: DEVELOPER }, async (client) => {
      const sent = await client.callTool({
        name: "didit_verify_phone_send",
        arguments: { organization_id: ORG, application_id: APP, phone_number: PHONE },
      });
      assert.equal(sent.isError, undefined, textOf(sent));
      assert.deepEqual(JSON.parse(textOf(sent)), SEND_SUCCESS);

      const checked = await client.callTool({
        name: "didit_verify_phone_check",
        arguments: { organization_id: ORG, application_id: APP, phone_number: PHONE, code: "000000" },
      });
      assert.equal(checked.isError, undefined, textOf(checked));
      assert.deepEqual(JSON.parse(textOf(checked)), CHECK_EXPIRED_OR_NOT_FOUND);
    });
  });

  assert.deepEqual(
    calls.map((call) => call.url.href),
    [`${CONSOLE_CHECKS}/phone/send/`, `${CONSOLE_CHECKS}/phone/check/`],
  );
  for (const call of calls) {
    assert.equal(call.headers.Authorization, `Bearer ${TOKEN}`);
    // The routing ids are in the path; they never reach the phone body.
    const body = JSON.parse(call.body);
    assert.equal(body.organization_id, undefined);
    assert.equal(body.application_id, undefined);
  }

  const logged = auditLines.filter((line) => line.startsWith("{")).map((line) => JSON.parse(JSON.parse(line).message));
  assert.equal(logged.length, 2, "one audit line per call");
  for (const line of auditLines) assert.ok(!line.includes(TOKEN), `the sign-in reached the log: ${line}`);
  for (const record of logged) {
    assert.equal(record.event, "mcp.tool_call");
    assert.equal(record.outcome, "ok");
  }
  assert.deepEqual(
    logged.map((record) => record.tool),
    ["didit_verify_phone_send", "didit_verify_phone_check"],
  );
});

test("both phone tools need create:sessions, the permission their routes check", () => {
  assert.equal(TOOL_PERMISSIONS.didit_verify_phone_send, "create:sessions");
  assert.equal(TOOL_PERMISSIONS.didit_verify_phone_check, "create:sessions");
});

test("enforce mode: a reader is refused before any request, a developer gets through", async (t) => {
  const { calls } = stubFetch(t, sendRoutes());

  const refused = await withMode("enforce", () =>
    withClient({ authInfo: READER }, (client) =>
      client.callTool({
        name: "didit_verify_phone_send",
        arguments: { organization_id: ORG, application_id: APP, phone_number: PHONE },
      }),
    ),
  );
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /^Error \[missing_scope\]/);
  assert.match(textOf(refused), /create:sessions/);
  assert.equal(calls.length, 0, "the refusal must happen before any request");

  const allowed = await withMode("enforce", () =>
    withClient({ authInfo: DEVELOPER }, (client) =>
      client.callTool({
        name: "didit_verify_phone_send",
        arguments: { organization_id: ORG, application_id: APP, phone_number: PHONE },
      }),
    ),
  );
  assert.equal(allowed.isError, undefined, textOf(allowed));
  assert.deepEqual(
    calls.map((call) => call.url.href),
    [`${CONSOLE_CHECKS}/phone/send/`],
  );
});

test("the phone tool descriptions describe the endpoints that really exist", async () => {
  await withClient({ authInfo: DEVELOPER }, async (client) => {
    const tools = (await client.listTools()).tools;
    const send = tools.find((tool) => tool.name === "didit_verify_phone_send");
    const check = tools.find((tool) => tool.name === "didit_verify_phone_check");
    assert.ok(send && check);

    assert.match(send.description, /WhatsApp by default/);
    assert.match(send.description, /falling back to SMS/);
    assert.match(send.description, /application's setting \(1 to 15 minutes; expires_in/);
    assert.match(send.description, /Success.*Retry.*Blocked/s);
    assert.match(send.description, /PHONE_RATE_LIMITED/);
    assert.match(send.description, /403 until the organization's first top-up/);
    assert.ok(!/via SMS\./.test(send.description), "the old SMS-only claim survived");

    assert.match(check.description, /attempts per code \(3 to 10\) and its lifetime are the application's settings/);
    assert.match(check.description, /Approved.*Failed.*Declined.*Expired or Not Found/s);
    assert.match(check.description, /sandbox application accepts code 123456/);

    for (const tool of [send, check]) {
      assert.doesNotMatch(tool.description, /API key|didit:management/, "a sign-in needs no key for the codes");
    }

    for (const never of ["code", "fraud_override", "trusted_user", "rate_limits", "factor_id"]) {
      assert.ok(!(never in send.inputSchema.properties), `${never} is never an argument of the send`);
    }
    assert.deepEqual(send.inputSchema.required, ["phone_number"]);
    assert.deepEqual(check.inputSchema.required, ["code"]);
    assert.match(check.inputSchema.properties.code.description, /WhatsApp or SMS/);
  });
});
