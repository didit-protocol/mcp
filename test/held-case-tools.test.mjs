import { ownerMembershipResponse } from "./helpers/owner-membership.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../dist/index.js";
import { caseCall, forgetCaseAnswers, organizationsWithoutCases } from "../dist/case-release.js";
import { parseSelection } from "../dist/toolsets.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// Cases opens one organization at a time. Until then the API refuses every case call, on every plan,
// and the case tools were listed all the same: assistants tried them about 125 times a day in
// December 2026 and never got an answer. The API's answer to the first of those calls now takes them
// off the list, for everyone whose organizations are all closed, until an answer says otherwise.

delete process.env.DIDIT_ACCESS_TOKEN;
delete process.env.MCP_DEFAULT_ORG;

const NOT_YET = { detail: "Case management is not available for this organization yet.", code: "plan_upgrade_required", required_plan: "growth", current_plan: "enterprise" };
const PLAN_TOO_LOW = { ...NOT_YET, detail: "This is available on the Growth plan.", current_plan: "free" };
const ROUTING_NOT_YET = { ...NOT_YET, detail: "Case routing is not available for this organization yet." };
const CLOSED = [403, NOT_YET];
const OPEN = [200, { count: 0, results: [] }];
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** `cases` maps an organization to [status, body] of its case routes, or to a function. Returns every request made. */
function stubFetch(cases) {
  const asked = [];
  globalThis.fetch = async (url, init = {}) => {
    const { pathname } = new URL(String(url));
    asked.push({ path: pathname, headers: init.headers ?? {} });
    const membership = ownerMembershipResponse(url);
    if (membership) return membership;
    if (pathname === "/auth/v2/organizations/me/") return json(Object.keys(cases).map((uuid) => ({ uuid, name: `Name of ${uuid}` })));
    const applications = /\/organizations\/me\/([^/]+)\/applications\/$/.exec(pathname);
    if (applications) return json([{ uuid: `app-of-${applications[1]}`, name: "Main", mode: "live" }]);
    const organization = /^\/v3\/organization\/([^/]+)\/(?:application\/[^/]+\/)?cases\//.exec(pathname)?.[1];
    if (!organization) return json({ detail: "Not found." }, 404);
    const answer = cases[organization];

    return typeof answer === "function" ? answer() : json(answer[1], answer[0]);
  };

  return asked;
}

let people = 0;
const person = (extra = {}) => ({ token: `held-${people++}`, clientId: "test", scopes: [], extra });

const needsCases = (name) => name.startsWith("didit_case_") && name !== "didit_case_catalog_list";

/** Runs `use` with a client; `headers` are those of the HTTP request the hosted server would have received. */
async function connected(authInfo, use, { headers, ...options } = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, extra) => send(message, { ...extra, ...(authInfo ? { authInfo } : {}) });
  const server = createServer({ hosted: true, ...options });
  await server.connect(serverTransport);
  if (headers) {
    const receive = serverTransport.onmessage;
    serverTransport.onmessage = (message, extra) => receive(message, { ...extra, requestInfo: { headers } });
  }
  const client = new Client({ name: "held-test", version: "1.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);
  try {
    return await use(client);
  } finally {
    await client.close();
    await server.close();
  }
}

const listed = (authInfo, options) =>
  connected(authInfo, async (client) => {
    const names = (await client.listTools()).tools.map((tool) => tool.name);

    return { names, cases: names.filter(needsCases) };
  }, options);

const search = (authInfo, options) =>
  connected(authInfo, async (client) => JSON.stringify(await client.callTool({ name: "didit_tool_search", arguments: { query: "case list manage" } })), options);

/** A real case call of `organization`, whose answer the server learns from. */
const callCases = (organization, authInfo = person()) =>
  connected(authInfo, (client) =>
    client.callTool({ name: "didit_case_list", arguments: { organization_id: organization, application_id: `app-of-${organization}` } }));

test.beforeEach(() => forgetCaseAnswers());

test("one refused case call takes the case tools off the list, and nothing else", async () => {
  stubFetch({ "org-1": CLOSED });
  const before = await listed(person());
  assert.ok(before.cases.includes("didit_case_list") && before.cases.length > 1, before.cases.join());

  assert.equal((await callCases("org-1")).isError, true);
  const after = await listed(person());
  assert.deepEqual(after.cases, []);
  assert.deepEqual(after.names, before.names.filter((name) => !needsCases(name)));
  assert.ok(after.names.some((name) => name.startsWith("didit_regulatory_")), "a regulatory report needs no Cases");
  assert.ok(after.names.includes("didit_case_catalog_list"), "its report templates need no Cases");
});

// The auth service records a member as active in every organization a request is made in, and the
// organization's audit log would show a case read that nobody made.
test("listing and searching the tools never sends a request in an organization", async () => {
  const asked = stubFetch({ "org-1": CLOSED, "org-2": CLOSED });
  const selection = parseSelection("webhooks", false, "core");
  await listed(person());
  await search(person(), { selection });
  assert.deepEqual(asked, [], "nothing is asked while no organization is known to be closed");

  await callCases("org-1");
  await callCases("org-2");
  asked.length = 0;
  assert.deepEqual((await listed(person())).cases, []);
  await search(person(), { selection });
  assert.deepEqual(asked.map(({ path }) => path), ["/auth/v2/organizations/me/", "/auth/v2/organizations/me/"]);
});

test("the discovery tool does not find them either", async () => {
  stubFetch({ "org-1": CLOSED });
  const selection = parseSelection("webhooks", false, "core");
  assert.match(await search(person(), { selection }), /didit_case_(?!catalog_list)/);

  await callCases("org-1");
  assert.doesNotMatch(await search(person(), { selection }), /didit_case_(?!catalog_list)/);
});

test("the read of the person's organizations says who asked and for which tool", async () => {
  const asked = stubFetch({ "org-1": CLOSED });
  await callCases("org-1");
  asked.length = 0;
  const headers = { "x-didit-actor-via": "copilot" };
  await listed(person(), { headers });
  await search(person(), { headers, selection: parseSelection("webhooks", false, "core") });

  assert.deepEqual(asked.map((request) => request.headers["X-Didit-Actor-Via"]), ["copilot", "copilot"]);
  assert.match(asked[1].headers["User-Agent"], /tool\/didit_tool_search/);
});

test("they stay listed while one of the person's organizations is not known to be closed", async () => {
  stubFetch({ "org-1": CLOSED, "org-2": OPEN });
  await callCases("org-1");

  assert.ok((await listed(person({ organization_id: "org-1" }))).cases.length > 1);
});

test("a refusal that is not about the release keeps them listed", async () => {
  const answers = {
    "a plan that is too low": [403, PLAN_TOO_LOW],
    "case routing alone": [403, ROUTING_NOT_YET],
    "a role refusal": [403, { detail: "No.", code: "permission_denied" }],
    "a lost sign-in": [401, { detail: "No." }],
    "a failure": [503, { detail: "No." }],
    "no connection": () => { throw new TypeError("fetch failed"); },
  };
  for (const [label, answer] of Object.entries(answers)) {
    forgetCaseAnswers();
    stubFetch({ "org-1": answer });
    await callCases("org-1");
    assert.ok((await listed(person())).cases.length > 1, label);
  }
});

test("a call is never refused here, and its answer brings the tools back", async () => {
  stubFetch({ "org-1": CLOSED });
  await callCases("org-1");
  assert.deepEqual((await listed(person())).cases, []);

  for (const released of [OPEN, [403, PLAN_TOO_LOW]]) {
    stubFetch({ "org-1": CLOSED });
    await callCases("org-1");
    stubFetch({ "org-1": released });
    await callCases("org-1");
    assert.ok((await listed(person())).cases.length > 1);
  }
});

test("the refusal of a second case about the same person shows the release", () => {
  const cases = "/organization/org-1/application/app-1/cases/";
  caseCall(cases)(403, NOT_YET);
  assert.equal(organizationsWithoutCases().size, 1);
  // The API's whole answer: a detail and no code.
  caseCall(cases)(409, { detail: "A case already exists for this subject. Open it or explain why this is a separate incident." });
  assert.equal(organizationsWithoutCases().size, 0);
});

// A member who can open no application is answered an empty list, before the release as after it.
test("an empty list of the whole organization does not bring the tools back, and one with cases does", () => {
  caseCall("/organization/org-1/cases/")(403, NOT_YET);
  caseCall("/organization/org-1/cases/")(200, { count: 0, results: [] });
  assert.equal(organizationsWithoutCases().size, 1);
  caseCall("/organization/org-1/cases/")(200, { count: 1, results: [{ uuid: "case" }] });
  assert.equal(organizationsWithoutCases().size, 0);
});

test("a release seen while the person's organizations are being read keeps the tools listed", async () => {
  stubFetch({ "org-1": CLOSED });
  await callCases("org-1");
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (new URL(String(url)).pathname === "/auth/v2/organizations/me/") caseCall("/organization/org-1/application/app-1/cases/")(...OPEN);
    return inner(url, init);
  };

  assert.ok((await listed(person())).cases.length > 1);
});

test("a failure after a refusal changes nothing", async () => {
  stubFetch({ "org-1": CLOSED });
  await callCases("org-1");
  stubFetch({ "org-1": [503, { detail: "No." }] });
  await callCases("org-1");

  assert.deepEqual((await listed(person())).cases, []);
});

test("without another call they are back within the hour, and nothing of the organization is kept", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-25T12:00:00Z") });
  stubFetch({ "org-1": CLOSED });
  await callCases("org-1");
  t.mock.timers.setTime(Date.parse("2026-12-25T12:59:00Z"));
  assert.deepEqual((await listed(person())).cases, []);
  t.mock.timers.setTime(Date.parse("2026-12-25T13:01:00Z"));
  assert.ok((await listed(person())).cases.length > 1);

  t.mock.timers.setTime(Date.parse("2026-12-25T12:59:00Z"));
  assert.equal(organizationsWithoutCases().size, 0, "an expired answer is deleted, not only ignored");
});

test("an older call answered late does not replace a newer call's answer", () => {
  const older = caseCall("/organization/org-1/application/app-1/cases/");
  const newer = caseCall("/organization/ORG-1/cases/");
  newer(200, { results: [{}] });
  older(403, NOT_YET);
  assert.equal(organizationsWithoutCases().size, 0);

  const [first, second] = [caseCall("/organization/org-1/cases/"), caseCall("/organization/org-1/cases/")];
  second(403, NOT_YET);
  first(200, { results: [{}] });
  assert.deepEqual([...organizationsWithoutCases()], ["org-1"]);
  assert.equal(caseCall("/organization/org-1/application/app-1/report-templates/"), undefined);
});

test("slow organizations do not hold the tool list back, and nothing is asked after it went out", async () => {
  stubFetch({ "org-1": CLOSED });
  await callCases("org-1");
  const asked = [];
  let answer;
  globalThis.fetch = (url) => {
    asked.push(new URL(String(url)).pathname);
    return new Promise((resolve) => (answer = () => resolve(json([{ uuid: "org-1", name: "One" }]))));
  };
  const started = Date.now();
  assert.ok((await listed(person())).cases.length > 1);
  assert.ok(Date.now() - started < 4000, `${Date.now() - started} ms`);

  answer();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(asked, ["/auth/v2/organizations/me/"]);
});

test("a local server keeps its whole list", async () => {
  const asked = stubFetch({ "org-1": CLOSED });
  await callCases("org-1");
  asked.length = 0;

  assert.ok((await listed(undefined, { hosted: false })).cases.length > 1);
  assert.deepEqual(asked, []);
});

test("an application key learns from its own calls, and its list asks nothing", async () => {
  const asked = stubFetch({ "org-1": CLOSED });
  const key = person({ credential: "api_key", api_key: { organizationId: "org-1", applicationId: "app-of-org-1" }, organization_id: "org-1" });
  assert.ok((await listed(key)).cases.length > 1);
  await callCases("org-1", key);
  asked.length = 0;

  assert.deepEqual((await listed(key)).cases, []);
  assert.deepEqual(asked, []);
});

// Remembered from the tool list, the applications of a minute ago would decide where a call that names none acts.
test("listing the tools does not decide which application a later call acts in", async () => {
  const signedIn = person();
  stubFetch({ "org-1": CLOSED });
  await callCases("org-1");
  await listed(signedIn);

  const { getOrgAppMap } = await import("../dist/orgapp.js");
  const { requestContext } = await import("../dist/config.js");
  const inner = globalThis.fetch;
  globalThis.fetch = (url, init) =>
    new URL(String(url)).pathname === "/auth/v2/organizations/me/org-1/applications/"
      ? json([{ uuid: "app-a", name: "A" }, { uuid: "app-b", name: "B" }])
      : inner(url, init);
  const map = await requestContext.run({ accessToken: signedIn.token }, () => getOrgAppMap());
  assert.deepEqual(map[0].apps.map(({ appId }) => appId), ["app-a", "app-b"]);
});
