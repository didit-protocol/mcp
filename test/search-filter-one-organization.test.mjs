import { ownerMembershipResponse } from "./helpers/owner-membership.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../dist/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// A person in two organizations searched for a customer without saying where, and the customer's name
// was sent to both: the other organization could keep it in its logs. A filter goes to one
// organization, and a search that could mean several asks which one before it sends anything.

delete process.env.MCP_DEFAULT_ORG;
delete process.env.MCP_DEFAULT_APP;

const ACME = "11111111-1111-4111-8111-111111111111";
const BETA = "22222222-2222-4222-8222-222222222222";
const TWO = { [ACME]: ["acme-1", "acme-2"], [BETA]: ["beta-1"] };
const NAMES = { [ACME]: "Acme", [BETA]: "Beta" };

/** `unlistable`: organizations whose applications cannot be listed. Records what the verification API is asked. */
function stubFetch(orgs, { unlistable = [], organizationsStatus = 200 } = {}) {
  const asked = [];
  globalThis.fetch = async (url) => {
    const { pathname, searchParams, host } = new URL(String(url));
    const membership = ownerMembershipResponse(url);
    if (membership) return membership;
    if (pathname === "/auth/v2/organizations/me/") return organizationsStatus !== 200
      ? Response.json({ detail: "Error" }, { status: organizationsStatus })
      : Response.json(Object.keys(orgs).map((uuid) => ({ uuid, name: NAMES[uuid] })));
    const listed = /^\/auth\/v2\/organizations\/me\/([^/]+)\/applications\/$/.exec(pathname);
    if (listed) {
      return unlistable.includes(listed[1])
        ? Response.json({ detail: "Error" }, { status: 500 })
        : Response.json(orgs[listed[1]].map((uuid) => ({ uuid, name: `Name of ${uuid}`, mode: "live" })));
    }
    const [, org, app] = /^\/v3\/organization\/([^/]+)(?:\/application\/([^/]+))?\//.exec(pathname) ?? [];
    asked.push({ host, org, app, query: Object.fromEntries(searchParams), url: decodeURIComponent(String(url)) });

    return Response.json({ count: 1, results: [{ uuid: `row-${org}-${app}`, created_at: "2026-12-01T00:00:00Z" }] });
  };

  return asked;
}

let tokens = 0;
async function callTool(name, args) {
  process.env.DIDIT_ACCESS_TOKEN = `one-organization-${tokens++}`; // the org/app map is cached per token
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  await server.connect(serverTransport);
  const client = new Client({ name: "one-organization-test", version: "1.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);
  try {
    const answer = await client.callTool({ name, arguments: args });

    return { isError: Boolean(answer.isError), text: answer.content.map((part) => part.text).join("\n") };
  } finally {
    await client.close();
    await server.close();
  }
}

const orgsAsked = (asked) => [...new Set(asked.map((call) => call.org))].sort();

const PERSON = "Jane Doe";
const SEARCHES = {
  didit_session_search: "didit_session_list",
  didit_case_search: "didit_case_list",
  didit_transaction_search: "didit_transaction_list",
  didit_vendor_user_search: "didit_vendor_user_list",
  didit_vendor_business_search: "didit_vendor_business_list",
};

for (const name of Object.entries(SEARCHES).flat()) {
  test(`${name}: a filter that could mean two organizations is sent to neither, and both are offered`, async () => {
    const asked = stubFetch(TWO);
    const { isError, text } = await callTool(name, { search: PERSON });

    assert.deepEqual(asked, [], "nothing reaches the verification API");
    assert.equal(isError, true, text);
    assert.match(text, /^Error \[application_required\]/);
    for (const app of ["acme-1", "acme-2", "beta-1"]) assert.match(text, new RegExp(`application_id ${app}, `));
    for (const org of [ACME, BETA]) assert.match(text, new RegExp(`organization_id ${org}`));
    assert.doesNotMatch(text, /Jane/);
  });

  test(`${name}: the filter goes to the organization of the application named, and to no other`, async () => {
    const asked = stubFetch(TWO);
    const { isError, text } = await callTool(name, { search: PERSON, application_id: "beta-1" });

    assert.equal(isError, false, text);
    assert.deepEqual(asked.map((call) => [call.org, call.app, call.query.search]), [[BETA, "beta-1", PERSON]]);
  });

  test(`${name}: a person with one organization searches all of it, as before`, async () => {
    const asked = stubFetch({ [ACME]: ["acme-1", "acme-2"] });
    const { isError, text } = await callTool(name, { search: PERSON });

    assert.equal(isError, false, text);
    assert.deepEqual(orgsAsked(asked), [ACME]);
    assert.ok(asked.every((call) => call.query.search === PERSON));
  });

  test(`${name}: without a filter every organization is read, and nothing the caller wrote but the row limit is sent`, async () => {
    const asked = stubFetch(TWO);
    const { isError, text } = await callTool(name, { limit: name.endsWith("_list") ? "7" : 7 });

    assert.equal(isError, false, text);
    assert.deepEqual(orgsAsked(asked), [ACME, BETA]);
    // Verifications also carry this server's own order, a constant: never anything the caller wrote.
    const sent = name.includes("session") ? { limit: "7", ordering: "-created_at" } : { limit: "7" };
    for (const call of asked) assert.deepEqual(call.query, sent);
  });
}

test("naming the organization alone searches all its applications, and no other organization", async () => {
  const asked = stubFetch(TWO);
  const { isError, text } = await callTool("didit_vendor_user_search", { search: PERSON, organization_id: ACME });

  assert.equal(isError, false, text);
  assert.deepEqual(asked.map((call) => call.app).sort(), ["acme-1", "acme-2"]);
});

test("any filter counts, whatever its field: a name can be typed as a status, or as an argument the tool does not have", async () => {
  for (const args of [{ status: "Jane" }, { workflow_id: "Jane" }, { date_from: "Jane" }, { last_n_days: 7 }, { offset: 20 }, { nickname: "Jane" }]) {
    const asked = stubFetch(TWO);
    const { text } = await callTool("didit_session_search", args);

    assert.deepEqual(asked, [], JSON.stringify(args));
    assert.match(text, /^Error \[/, JSON.stringify(args));
  }
});

test("both kinds of verification follow the same rule", async () => {
  const asked = stubFetch(TWO);
  const { text } = await callTool("didit_session_search", { session_kind: "all", search: PERSON });

  assert.deepEqual(asked, []);
  assert.match(text, /^Error \[application_required\]/);
});

test("application_ids in two organizations do not take a filter to both", async () => {
  const asked = stubFetch(TWO);
  const { text } = await callTool("didit_case_search", { search: PERSON, application_ids: ["acme-1", "beta-1"] });

  assert.deepEqual(asked, []);
  assert.match(text, /^Error \[application_required\]/);
  assert.doesNotMatch(text, /acme-2/, "only the applications the call named are offered");
});

// The cases of the audits of this rule, as a person meets them: one hosted connection that first lists
// without a filter, so its organizations and applications are remembered for 60 s, and then, after a
// change, sends the filter. `now` is what the auth service answers at that moment, `open` what the live
// access check opens there (everything of `now` unless said otherwise). The answer is always a refusal
// that says what to name, never an empty result, and the filter reaches nobody.

let sessions = 0;
async function hostedConnection(claims = {}) {
  const state = { access: undefined };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const send = clientTransport.send.bind(clientTransport);
  const authInfo = { token: `header.hosted-${sessions++}.signature`, clientId: "test", scopes: [], ...claims };
  clientTransport.send = (message, options) => send(message, { ...options, authInfo });
  const server = createServer({ hosted: true, liveAccess: async (_token, org) => state.access(org) });
  await server.connect(serverTransport);
  const client = new Client({ name: "hosted-test", version: "1.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);

  return {
    async call(access, name, args) {
      state.access = access;
      const answer = await client.callTool({ name, arguments: args });

      return { isError: Boolean(answer.isError), text: answer.content.map((part) => part.text).join("\n") };
    },
    close: () => Promise.all([client.close(), server.close()]),
  };
}
const opens = (orgs) => (org) => (orgs[org] ? { role: "Reader", accessibleApplications: orgs[org] } : { role: null });

const ONE_EACH = { [ACME]: ["acme-1"], [BETA]: ["beta-1"] };
const ONLY_ACME = { [ACME]: ["acme-1"] };
const FIRST_APPLICATION = { before: { [ACME]: ["acme-1"], [BETA]: [] }, now: ONE_EACH };
const REFUSED = [
  { what: "an organization that just got its first application", ...FIRST_APPLICATION, says: /application_id beta-1, / },
  { what: "a second organization joined a moment ago", before: ONLY_ACME, now: ONE_EACH, says: /application_id beta-1, / },
  { what: "a second organization without applications", before: ONLY_ACME, now: FIRST_APPLICATION.before, says: /application_id acme-1, / },
  { what: "an organization whose applications cannot be read", before: ONE_EACH, now: ONE_EACH, unlistable: [BETA], says: /could not be listed/ },
  { what: "application_ids of two organizations", before: ONE_EACH, now: ONE_EACH, args: { application_ids: ["acme-1", "beta-1"] }, says: /application_id beta-1, / },
  { what: "application_ids of which one cannot be read", before: ONE_EACH, now: ONE_EACH, unlistable: [BETA], args: { application_ids: ["acme-1", "beta-1"] }, says: /was not found .* could not be read/ },
  { what: "an application of nobody's", before: ONE_EACH, now: ONE_EACH, args: { application_id: "other-1" }, says: /was not found/ },
  { what: "an application whose access is gone", before: TWO, now: TWO, open: ONE_EACH, args: { application_ids: ["acme-1", "acme-2"] }, says: /does not include access/ },
  { what: "an organization the person is not in", before: ONLY_ACME, now: ONLY_ACME, args: { organization_id: BETA }, code: "application_required|forbidden", says: /organization/ },
  { what: "no membership left", before: ONE_EACH, now: {}, says: /belongs to no organization/ },
  { what: "removed from both, while the list still has them", before: ONE_EACH, now: ONE_EACH, open: {}, says: /no longer a member/ },
  { what: "removed from the only one, while the list still has it", before: ONLY_ACME, now: ONLY_ACME, open: {}, code: "application_required|forbidden", says: /member|organization/ },
  { what: "no application in any organization", before: ONE_EACH, now: { [ACME]: [], [BETA]: [] }, says: /didit_context_get/ },
  { what: "one organization without applications", before: ONLY_ACME, now: { [ACME]: [] }, says: /no application you can open/ },
  { what: "organizations that cannot be read", before: ONE_EACH, now: ONE_EACH, organizationsStatus: 500, says: /could not be read just now/ },
  { what: "a sign-in that is gone", before: ONE_EACH, now: ONE_EACH, open: null, code: "missing_auth", says: /sign in again/ },
];
/** A list takes no application_ids of its own. */
const CALLS = [
  ["didit_session_search", { search: PERSON }],
  ["didit_session_search", { search: PERSON, session_kind: "all" }],
  ["didit_vendor_user_search", { search: PERSON }],
  ["didit_session_list", { search: PERSON }],
  ["didit_vendor_user_list", { search: PERSON }],
];

for (const { what, before, now, open = now, unlistable, organizationsStatus, args = {}, code = "application_required", says } of REFUSED) {
  test(`refused, and sent to nobody: ${what}`, async () => {
    for (const [name, filter] of CALLS) {
      if (args.application_ids && name.endsWith("_list")) continue;
      const connection = await hostedConnection();
      try {
        stubFetch(before);
        await connection.call(opens(before), name, {});
        const asked = stubFetch(now, { unlistable, organizationsStatus });
        const { isError, text } = await connection.call(open === null ? () => null : opens(open), name, { ...filter, ...args });

        assert.equal(isError, true, `${name}: ${text}`);
        assert.deepEqual(asked, [], `${name}: ${text}`);
        assert.match(text, says, name);
        if (!/^(Your|You|Didit)/.test(text)) assert.match(text, new RegExp(`^Error \\[(${code})\\]`), name);
        assert.doesNotMatch(text, /Jane/, name);
        if (open === null) assert.doesNotMatch(text, /acme-|beta-|Acme|Beta/, name);
      } finally {
        await connection.close();
      }
    }
  });
}

test("only what the person can open now is offered", async () => {
  const connection = await hostedConnection();
  const asked = stubFetch(TWO);
  const { text } = await connection.call(opens(ONE_EACH), "didit_session_search", { search: PERSON });
  await connection.close();

  assert.match(text, /application_id acme-1, .*\n.*application_id beta-1, /);
  assert.deepEqual(asked, []);
  assert.doesNotMatch(text, /- Name of acme-2/);
});

test("both kinds of a session search go where one decision says, although the organizations change in between", async () => {
  const connection = await hostedConnection();
  const asked = stubFetch(ONLY_ACME);
  const answering = globalThis.fetch;
  let organizationReads = 0;
  globalThis.fetch = async (url, init) => {
    if (new URL(String(url)).pathname === "/auth/v2/organizations/me/" && ++organizationReads > 1) stubFetch(ONE_EACH);
    return answering(url, init);
  };
  const { isError, text } = await connection.call(opens(ONE_EACH), "didit_session_search", { search: PERSON, session_kind: "all" });
  await connection.close();

  assert.equal(isError, false, text);
  assert.equal(organizationReads, 1);
  assert.equal(asked.length, 2);
  assert.deepEqual(orgsAsked(asked), [ACME]);
});

test("applications that cannot be read never read as no result: the organization's own list answers, or the call is refused", async () => {
  const sessions = stubFetch(ONLY_ACME, { unlistable: [ACME] });
  const found = await callTool("didit_session_search", { search: PERSON });

  assert.equal(found.isError, false, found.text);
  assert.deepEqual(sessions.map((call) => [call.org, call.app]), [[ACME, undefined]]);

  const users = stubFetch(ONLY_ACME, { unlistable: [ACME] });
  const refused = await callTool("didit_vendor_user_search", { search: PERSON });

  assert.equal(refused.isError, true, refused.text);
  assert.match(refused.text, /could not be read/);
  assert.deepEqual(users, []);
});

test("a local server's default organization and application count as named for a list", async () => {
  process.env.MCP_DEFAULT_ORG = BETA;
  process.env.MCP_DEFAULT_APP = "beta-1";
  try {
    const asked = stubFetch(TWO);
    const { isError, text } = await callTool("didit_session_list", { search: PERSON });

    assert.equal(isError, false, text);
    assert.deepEqual(asked.map((call) => [call.org, call.app]), [[BETA, "beta-1"]]);
  } finally {
    delete process.env.MCP_DEFAULT_ORG;
    delete process.env.MCP_DEFAULT_APP;
  }
});

test("a local server's default application alone is read by itself, in the organization that has it", async () => {
  process.env.MCP_DEFAULT_APP = "acme-2";
  try {
    for (const name of ["didit_session_list", "didit_case_list", "didit_transaction_list", "didit_vendor_user_list"]) {
      const asked = stubFetch(TWO);
      const { isError, text } = await callTool(name, { search: PERSON });

      assert.equal(isError, false, text);
      assert.deepEqual(asked.map((call) => [call.org, call.app]), [[ACME, "acme-2"]], name);
    }
  } finally {
    delete process.env.MCP_DEFAULT_APP;
  }
});

test("a hosted sign-in for one organization does not decide where a filter goes, and is not told that every organization is listed", async () => {
  const connection = await hostedConnection({ extra: { organization_id: ACME } });
  const asked = stubFetch(TWO);
  const { isError, text } = await connection.call(opens(TWO), "didit_session_list", { search: PERSON });
  assert.equal(isError, true, text);
  assert.deepEqual(asked, []);
  assert.match(text, /application_id beta-1, /);
  assert.doesNotMatch(text, /every organization/);

  const unfiltered = await connection.call(opens(TWO), "didit_session_list", {});
  await connection.close();
  assert.equal(unfiltered.isError, false, unfiltered.text);
  assert.deepEqual(orgsAsked(asked), [ACME]);
});

test("an ordered search is told to name the application, because an organization alone is refused again", async () => {
  stubFetch(TWO);
  const { text } = await callTool("didit_session_search", { ordering: "-created_at" });

  assert.match(text, /^Error \[application_required\]/);
  assert.doesNotMatch(text, /only its organization_id/);
});
