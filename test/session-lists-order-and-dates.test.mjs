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
function stubFetch(rows = () => [], organizations = ["org-1"], cap = Infinity) {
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
    const limit = Math.min(Number(searchParams.get("limit") ?? 50), cap);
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

test("both kinds together answer both lists whole", async () => {
  const scoped = { organization_id: "org-1", application_id: "org-1-app-a", session_kind: "all" };
  const rows = (kind, status, day) => Array.from({ length: 30 }, (_, i) => ({ session_id: `${kind}-${i}`, status, created_at: at(day) }));
  stubFetch((path) => (path.endsWith("/business-sessions/") ? rows("business", "Declined", 1) : rows("user", "Approved", 9)));
  const { error, body } = await callTool("didit_session_list", scoped);
  assert.equal(error, undefined);
  // The ChatGPT card sums up the rows it is given: cut at 50 it showed 60 verifications and 20 of the 30 declined ones.
  assert.equal(body.count, 60);
  assert.equal(body.results.filter((row) => row.status === "Declined").length, 30);
});

const ONE_APP = { organization_id: "org-1", application_id: "org-1-app-a" };
/** A list as the API serves it: `days` maps each id to the days it was created and updated on. */
const listOf = (days) => (ordering) => {
  const time = ordering.includes("created_at") ? "created_at" : "updated_at";
  const rows = Object.entries(days).map(([session_id, [created, updated]]) => ({ session_id, status: "Approved", created_at: at(created), updated_at: at(updated) }));
  rows.sort((a, b) => a[time].localeCompare(b[time]));

  return ordering.startsWith("-") ? rows.reverse() : rows;
};
const USERS_A = { u1: [1, 20], u2: [5, 6] };
const USERS_B = { u3: [3, 16], u4: [7, 8] };
const COMPANIES_A = { b1: [2, 18], b2: [6, 7] };
const COMPANIES_B = { b3: [4, 14], b4: [8, 9] };
const business = (path) => path.replace("/sessions/", "/business-sessions/");

test("both kinds together come in each of the four orders, over one application and several", async () => {
  const several = {
    created_at: ["u1", "b1", "u3", "b3"], "-created_at": ["b4", "u4", "b2", "u2"],
    updated_at: ["u2", "b2", "u4", "b4"], "-updated_at": ["u1", "b1", "u3", "b3"],
  };
  const one = {
    created_at: ["u1", "b1", "u2"], "-created_at": ["b2", "u2", "b1"],
    updated_at: ["u2", "b2", "b1"], "-updated_at": ["u1", "b1", "b2"],
  };
  const organization = "/organization/org-1/sessions/";
  const scopes = [
    // The organization's own two lists.
    [{}, several, { [organization]: { ...USERS_A, ...USERS_B }, [business(organization)]: { ...COMPANIES_A, ...COMPANIES_B } }],
    // Each application's two lists, when the organization's do not answer.
    [{}, several, { [APP_A]: USERS_A, [APP_B]: USERS_B, [business(APP_A)]: COMPANIES_A, [business(APP_B)]: COMPANIES_B }],
    [ONE_APP, one, { [APP_A]: USERS_A, [business(APP_A)]: COMPANIES_A }],
  ];
  for (const [scope, expected, lists] of scopes) {
    for (const [ordering, first] of Object.entries(expected)) {
      for (const name of ["didit_session_list", "didit_session_search"]) {
        const asked = stubFetch((path) => (lists[path] ? listOf(lists[path])(ordering) : json({ detail: "No." }, 404)));
        const limit = name === "didit_session_list" ? String(first.length) : first.length;
        const { error, body } = await callTool(name, { ...scope, session_kind: "all", compact: true, ordering, limit });
        assert.equal(error, undefined);
        assert.deepEqual(ids(body), first, `${name} ${ordering}`);
        assert.ok(body.results.every((row) => row.session_kind === undefined || row.session_id[0] === row.session_kind[0]));
        assert.deepEqual([...new Set(asked.map(({ query }) => query.ordering))], [ordering]);
      }
    }
  }
});

test("both kinds in an order still say which kind the role cannot list", async () => {
  for (const name of ["didit_session_list", "didit_session_search"]) {
    stubFetch((path) => (path.includes("/business-sessions/") ? json({ detail: "No." }, 403) : listOf(USERS_A)("-updated_at")));
    const { error, body } = await callTool(name, { ...ONE_APP, session_kind: "all", ordering: "-updated_at" });
    assert.equal(error, undefined);
    assert.deepEqual(ids(body), ["u1", "u2"]);
    assert.match(body.left_out_note, /business verifications/);
  }
});

test("both kinds in an order are refused when a row does not show the time, and for any other order", async () => {
  for (const scope of [ONE_APP, {}]) {
    for (const name of ["didit_session_list", "didit_session_search"]) {
      // Only the business rows lack the time.
      stubFetch((path) => (path.includes("/business-sessions/") ? [{ session_id: "b1" }] : listOf(USERS_A)("-created_at")));
      const { error } = await callTool(name, { ...scope, session_kind: "all", ordering: "-created_at" });
      assert.match(error ?? "", /these rows do not show created_at. Name one application_id, and session_kind user or business/);

      const asked = stubFetch();
      for (const refused of [{ ordering: "status" }, { ordering: "-updated_at", offset: 1 }]) {
        const answer = await callTool(name, { ...scope, session_kind: "all", ...refused });
        assert.match(answer.error ?? "", refused.offset ? /offset works in one kind/ : /ordering must be one of created_at/);
      }
      assert.deepEqual(asked, []);
    }
  }
});

// With no limit each list answers its first 50. The 51st user verification is newer than every business one.
test("both kinds in an order stop where a list with more pages stops", async () => {
  const minute = (i) => at(20 - Math.floor(i / 60), `12:${String(59 - (i % 60)).padStart(2, "0")}:00`);
  const users = Array.from({ length: 55 }, (_, i) => ({ session_id: `u${i}`, created_at: minute(i) }));
  const companies = Array.from({ length: 10 }, (_, i) => ({ session_id: `b${i}`, created_at: at(9 - Math.floor(i / 2), i % 2 ? "01:00:00" : "02:00:00") }));
  stubFetch((path) => (path.includes("/business-sessions/") ? companies : users));
  const { error, body } = await callTool("didit_session_list", { ...ONE_APP, session_kind: "all", ordering: "-created_at" });

  assert.equal(error, undefined);
  assert.equal(body.count, 65);
  assert.deepEqual(ids(body), users.slice(0, 50).map((row) => row.session_id));
});

// The API answers Didit staff 25 rows a page, whatever the limit.
test("an ordered search stops where a capped page stops, and one list alone keeps its page", async () => {
  const rows = (id, day) => Array.from({ length: 60 }, (_, i) => ({ session_id: `${id}${i}`, created_at: at(day, `12:${String(59 - (i % 60)).padStart(2, "0")}:00`) }));
  const newest = rows("u", 20).slice(0, 25).map((row) => row.session_id);
  const search = { ordering: "-created_at", limit: 50 };
  const kinds = (path) => (path.includes("/business-sessions/") ? rows("b", 9) : rows("u", 20));
  for (const scope of [ONE_APP, { application_id: "org-1-app-a" }, {}]) {
    stubFetch(kinds, undefined, 25);
    const { error, body } = await callTool("didit_session_search", { ...scope, ...search, session_kind: "all" });
    assert.equal(error, undefined);
    assert.deepEqual(ids(body), newest);
    assert.equal(body.returned, 25);
  }
  // With no order asked for, nothing is cut: both pages come back.
  stubFetch(kinds, undefined, 25);
  assert.equal((await callTool("didit_session_search", { session_kind: "all", limit: 50 })).body.returned, 50);
  // One kind over several applications, and one list alone.
  stubFetch(byApplication({ [APP_A]: rows("u", 20), [APP_B]: rows("v", 9) }), undefined, 25);
  assert.deepEqual(ids((await callTool("didit_session_search", search)).body), newest);
  assert.deepEqual(ids((await callTool("didit_session_search", { ...ONE_APP, ...search })).body), newest);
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
    assert.match(error ?? "", /ordering works in one application and one kind here: these rows do not show updated_at/);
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
