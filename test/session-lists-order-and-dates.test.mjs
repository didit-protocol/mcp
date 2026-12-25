import { ownerMembershipResponse } from "./helpers/owner-membership.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../dist/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// A person with several applications asks for "the verifications that changed last" in one call.
// The list was refused (`ordering works in one application`), and so was a day written as an ISO
// date-time. Each page arrives already in the order asked for, so the first rows of the whole are
// among the first rows of each.

delete process.env.DIDIT_ACCESS_TOKEN;
delete process.env.MCP_DEFAULT_ORG;
delete process.env.MCP_DEFAULT_APP;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const at = (day, time = "00:00:00") => `2026-12-${String(day).padStart(2, "0")}T${time}Z`;

/** The person's organizations, with two applications each: one, because an order is a filter and a filter goes to one organization; `rows(path)` answers one whole list, served one page at a time as the API does. Returns what was asked. */
function stubFetch(rows = () => [], organizations = ["org-1"]) {
  const asked = [];
  globalThis.fetch = async (url) => {
    const membership = ownerMembershipResponse(url);
    if (membership) return membership;
    const { pathname, searchParams } = new URL(String(url));
    if (pathname === "/auth/v2/organizations/me/") return json(organizations.map((uuid) => ({ uuid, name: uuid })));
    const applications = /\/organizations\/me\/(org-\d)\/applications\/$/.exec(pathname);
    if (applications) return json(["a", "b"].map((id) => ({ uuid: `${applications[1]}-app-${id}`, name: id, mode: "live" })));
    if (!pathname.startsWith("/v3/")) return json({ detail: "Not found." }, 404);
    const path = pathname.replace("/v3", "");
    asked.push({ path, query: Object.fromEntries(searchParams) });

    const offset = Number(searchParams.get("offset") ?? 0);
    const limit = Number(searchParams.get("limit") ?? 50);
    const list = rows(path);
    if (list instanceof Response) return list;

    return json({ count: list.length, next: offset + limit < list.length ? "…" : null, results: list.slice(offset, offset + limit) });
  };

  return asked;
}

let tokens = 0;
async function callTool(name, args) {
  process.env.DIDIT_ACCESS_TOKEN = `order-token-${tokens++}`; // fresh per call: the org/app map is cached per token
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  await server.connect(serverTransport);
  const client = new Client({ name: "order-test", version: "1.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);
  try {
    const answer = await client.callTool({ name, arguments: args });
    const text = answer.content[0].text;

    return { error: answer.isError ? text : undefined, body: answer.isError ? undefined : JSON.parse(text) };
  } finally {
    await client.close();
    await server.close();
  }
}

const ids = (body) => body.results.map((row) => row.session_id ?? row.vendor_data);

/** The organization's own list does not answer, so each application's is read and the lists are merged. */
const byApplication = (lists) => (path) => (path === "/organization/org-1/sessions/" ? json({ detail: "No." }, 404) : (lists[path] ?? []));
const APP_A = "/organization/org-1/application/org-1-app-a/sessions/";
const APP_B = "/organization/org-1/application/org-1-app-b/sessions/";

test("an order over several organizations is a filter: it is sent to none of them", async () => {
  const asked = stubFetch(() => [], ["org-1", "org-2"]);
  const { error } = await callTool("didit_session_search", { ordering: "-updated_at" });

  assert.match(error ?? "", /application_required/);
  assert.deepEqual(asked, []);
});

test("one organization's own list answers in the order asked for", async () => {
  const asked = stubFetch(() => [{ session_id: "new", updated_at: at(20) }, { session_id: "old", updated_at: at(10) }]);
  const { error, body } = await callTool("didit_session_list", { ordering: "-updated_at" });

  assert.equal(error, undefined);
  assert.deepEqual(ids(body), ["new", "old"]);
  assert.deepEqual(asked.map(({ path, query }) => [path, query.ordering]), [["/organization/org-1/sessions/", "-updated_at"]]);
});

test("the verifications that changed last come from every application, in that order", async () => {
  const lists = {
    [APP_A]: [
      { session_id: "one-new", created_at: at(1), updated_at: at(20) },
      { session_id: "one-old", created_at: at(9), updated_at: at(10) },
    ],
    [APP_B]: [
      { session_id: "two-new", created_at: at(2), updated_at: at(15) },
      { session_id: "two-old", created_at: at(8), updated_at: at(9) },
    ],
  };
  const asked = stubFetch(byApplication(lists));
  const { error, body } = await callTool("didit_session_list", { ordering: "-updated_at", limit: "3" });

  assert.equal(error, undefined);
  assert.deepEqual(ids(body), ["one-new", "two-new", "one-old"]);
  assert.deepEqual(asked.map(({ path, query }) => [path, query.ordering]).sort(), [
    [APP_A, "-updated_at"],
    [APP_B, "-updated_at"],
    ["/organization/org-1/sessions/", "-updated_at"],
  ]);
});

test("the oldest first is merged oldest first", async () => {
  const lists = {
    [APP_A]: [{ session_id: "b", created_at: at(5) }, { session_id: "d", created_at: at(9) }],
    [APP_B]: [{ session_id: "a", created_at: at(4) }, { session_id: "c", created_at: at(6) }],
  };
  stubFetch(byApplication(lists));
  const { error, body } = await callTool("didit_session_list", { ordering: "created_at", limit: "3" });

  assert.equal(error, undefined);
  assert.deepEqual(ids(body), ["a", "b", "c"]);
});

// The organization's list orders by `session_number` unless told otherwise, and each application
// counts its own from 1: its first page is the application with the most verifications, not the newest.
test("a list with no order asks every organization for its newest", async () => {
  for (const session_kind of ["user", "business"]) {
    const asked = stubFetch(() => [], ["org-1", "org-2"]);
    const { error } = await callTool("didit_session_search", { session_kind });

    assert.equal(error, undefined);
    assert.equal(asked.length, 2);
    assert.deepEqual([...new Set(asked.map(({ query }) => query.ordering))], ["-created_at"]);
  }
});

// Verifications alone, by the two times their list orders by and shows on every row.
test("any other order still needs one application, and so does every order of another list", async () => {
  const refused = [
    ["didit_session_list", "-expires_at"], ["didit_session_list", "status"], ["didit_session_list", "-created_at,status"],
    ["didit_vendor_user_list", "-created_at"], ["didit_case_list", "due_at"],
  ];
  for (const [name, ordering] of refused) {
    const asked = stubFetch();
    const { error } = await callTool(name, { ordering });
    assert.match(error ?? "", /ordering works in one application/, `${name} ${ordering}`);
    assert.deepEqual(asked, [], name);
  }
});

test("both kinds together answer both lists whole, and take no order", async () => {
  const scoped = { organization_id: "org-1", application_id: "org-1-app-a", session_kind: "all" };
  const rows = (kind, status, day) => Array.from({ length: 30 }, (_, i) => ({ session_id: `${kind}-${i}`, status, created_at: at(day) }));
  const asked = stubFetch((path) => (path.endsWith("/business-sessions/") ? rows("business", "Declined", 1) : rows("user", "Approved", 9)));
  const { error, body } = await callTool("didit_session_list", scoped);
  assert.equal(error, undefined);
  // The ChatGPT card sums up the rows it is given: cut at 50 it showed 60 verifications and 20 of the 30 declined ones.
  assert.equal(body.count, 60);
  assert.equal(body.results.filter((row) => row.status === "Declined").length, 30);

  asked.length = 0;
  for (const scope of [scoped, { ...scoped, application_id: undefined }]) {
    for (const extra of [{}, { fields: "ids", limit: "1" }]) {
      assert.match((await callTool("didit_session_list", { ...scope, ...extra, ordering: "-created_at" })).error ?? "", /ordering works in one kind/);
    }
  }
  assert.deepEqual(asked, []);
});

// Rows of ids alone show no time, and the rows of AML checks made through the API show no `updated_at`.
test("rows that do not show the time asked for are refused, and read in one application", async () => {
  const lists = {
    [APP_A]: [{ session_id: "older", created_at: at(9) }],
    [APP_B]: [{ session_id: "newer", created_at: at(1) }],
  };
  stubFetch(byApplication(lists));
  for (const filters of [{ session_type: "API", api_service: "AML" }, { fields: "ids" }]) {
    const { error } = await callTool("didit_session_search", { ...filters, ordering: "-updated_at", limit: "1" });
    assert.match(error ?? "", /ordering works in one application here: these rows do not show updated_at/);
  }
  const one = await callTool("didit_session_search", { application_id: "org-1-app-a", fields: "ids", ordering: "-updated_at" });
  assert.equal(one.error, undefined);
  assert.equal(one.body.results.length, 1);
});

test("a date-time is read as its UTC day, and the answer says so", async () => {
  const scoped = { organization_id: "org-1", application_id: "org-1-app-a" };
  const cases = [
    ["2026-12-21T18:00:00Z", "2026-12-21"], ["2026-12-21 18:00", "2026-12-21"], ["2026-12-22T23:59:59.999Z", "2026-12-22"],
    // 23:30 in New York is already the next day in UTC, which is how the list counts days.
    ["2026-12-21T23:30:00-05:00", "2026-12-22"],
  ];
  for (const [name, args] of [["didit_session_list", scoped], ["didit_session_list", {}], ["didit_session_search", scoped], ["didit_session_search", {}]]) {
    for (const field of ["date_from", "date_to"]) {
      for (const [given, day] of cases) {
        const asked = stubFetch();
        const { error, body } = await callTool(name, { ...args, [field]: given });
        assert.equal(error, undefined);
        assert.ok(asked.length > 0);
        for (const { query } of asked) assert.equal(query[field], day);
        assert.ok(body.date_note.includes(`${field} ${given} was read as ${day}`), body.date_note);
      }
    }
  }
  stubFetch();
  assert.equal((await callTool("didit_session_list", { date_from: "2026-12-21" })).body.date_note, undefined);
});

test("a date the server cannot read is left for the API to refuse", async () => {
  const asked = stubFetch();
  await callTool("didit_session_search", { organization_id: "org-1", date_from: "yesterday" });

  assert.equal(asked[0].query.date_from, "yesterday");
});

test("a day the calendar does not have is left for the API to refuse", async () => {
  for (const date_from of ["2026-02-29T00:00:00Z", "2026-04-31T10:00:00+02:00"]) {
    const asked = stubFetch();
    await callTool("didit_session_search", { organization_id: "org-1", date_from });
    assert.equal(asked[0].query.date_from, date_from);
  }
});

test("a deletion never reads a time of day as a whole day: it is refused and nothing is sent", async () => {
  const methods = [];
  stubFetch();
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    methods.push(init?.method ?? "GET");
    return inner(url, init);
  };
  const { error } = await callTool("didit_session_batch_delete", {
    organization_id: "org-1", application_id: "org-1-app-a", delete_all: true, confirm: true, filters: { date_from: "2026-12-21T18:00:00Z" },
  });

  assert.match(error, /a date is YYYY-MM-DD/);
  assert.ok(!methods.includes("DELETE"));
});

// Each list skips its own rows: with one row a day in turn, skipping one in both answered the third newest as the second.
test("an order over several applications takes no offset, however it is written, and one application does", async () => {
  // "\u0661" is the Arabic digit 1: JavaScript reads no number in it and the API reads 1.
  for (const offset of ["1", 1, "\u0661"]) {
    for (const scope of [{}, { organization_id: "org-1" }]) {
      const asked = stubFetch();
      const { error } = await callTool("didit_session_search", { ...scope, ordering: "-created_at", limit: 1, offset });
      assert.match(error ?? "", /ordering with an offset works in one application/);
      assert.deepEqual(asked, []);
    }
  }
  const asked = stubFetch();
  const one = await callTool("didit_session_search", { application_id: "org-1-app-a", ordering: "-created_at", offset: 1 });
  assert.equal(one.error, undefined);
  assert.equal(asked[0].query.offset, "1");
});

test("an order over applications that could not be looked up is refused, never answered as an empty list", async () => {
  const asked = stubFetch();
  const inner = globalThis.fetch;
  globalThis.fetch = (url, init) => (/\/(applications|members)\/$/.test(new URL(String(url)).pathname) ? json({ detail: "Try later." }, 503) : inner(url, init));
  const application_ids = ["0c1a3b0e-7c1d-4a2e-9d51-2f8f5c3a1b0d", "1c1a3b0e-7c1d-4a2e-9d51-2f8f5c3a1b0d"];
  const { error, body } = await callTool("didit_session_search", { application_ids, ordering: "-created_at" });

  assert.equal(body, undefined);
  assert.match(error ?? "", /was not found in your organizations, and the applications of at least one could not be read/);
  assert.deepEqual(asked, []);
});

test("every application that did not answer is counted in the list it is missing from", async () => {
  // One organization's list fails, one of its applications refuses and the other has no such route.
  const answers = { "/organization/org-1/sessions/": 503, "/organization/org-1/application/org-1-app-a/sessions/": 403, "/organization/org-1/application/org-1-app-b/sessions/": 404 };
  stubFetch((path) => (answers[path] ? json({ detail: "No." }, answers[path]) : [{ session_id: "read", created_at: at(1) }]), ["org-1", "org-2"]);
  const { error, body } = await callTool("didit_session_list", {});

  assert.equal(error, undefined);
  assert.deepEqual(ids(body), ["read"]);
  assert.equal(body.skipped_apps, 2);
});
