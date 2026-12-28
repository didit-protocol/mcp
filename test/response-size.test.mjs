// Smaller tool results (Anthropic MCP Directory review, 26 Nov 2026). Measured on
// production: didit_org_get_balance answered 175 KB, didit_session_list 97 KB for 8 rows with 36
// presigned portrait and face-match links, and didit_workflow_delete returned the whole ~196 KB
// workflow to confirm an archive. Every call here goes through the real MCP dispatcher.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../dist/index.js";
import { shapeResult } from "../dist/response-shaping.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const methodOf = (init) => String(init?.method ?? "GET").toUpperCase();
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));

let tokenSeq = 0;
/** Calls one tool on a fresh local server; `route(url, method)` answers every Didit API request. */
async function call(name, args, route, { profile } = {}) {
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), method: methodOf(init), body: init?.body ? JSON.parse(init.body) : undefined });
    return route(String(url), methodOf(init));
  };
  process.env.DIDIT_ACCESS_TOKEN = `response-size-${++tokenSeq}`;
  process.env.MCP_DEFAULT_ORG = "org-1";
  process.env.MCP_DEFAULT_APP = "app-1";
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer(profile ? { profile } : {});
  await server.connect(serverTransport);
  const client = new Client({ name: "response-size-test", version: "1.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);
  try {
    const response = await client.callTool({ name, arguments: args });
    assert.ok(!response.isError, `${name} failed: ${response.content?.[0]?.text}`);
    return { result: JSON.parse(response.content[0].text), text: response.content[0].text, requests };
  } finally {
    await client.close();
    await server.close();
    delete process.env.DIDIT_ACCESS_TOKEN;
    delete process.env.MCP_DEFAULT_ORG;
    delete process.env.MCP_DEFAULT_APP;
  }
}

// ── didit_workflow_delete ─────────────────────────────────────────────

const BIG_WORKFLOW = {
  uuid: "ver-1",
  workflow_id: "wf-1",
  status: "published",
  workflow_label: "KYC",
  is_archived: false,
  graph: { nodes: { ocr: { config: { padding: "x".repeat(200_000) } } } },
};
const DELETE_KEYS = new Set(["deleted", "archived", "workflow_id", "version_uuid", "status", "note"]);

test("workflow_delete: a deleted workflow is confirmed in a few keys, never with its configuration", async () => {
  const { result, text } = await call("didit_workflow_delete", { workflow_id: "ver-1" }, () => json(BIG_WORKFLOW));

  assert.deepEqual(result, { deleted: true, archived: false, workflow_id: "wf-1", version_uuid: "ver-1" });
  assert.ok(text.length < 500, `confirmation is ${text.length} bytes`);
});

test("workflow_delete: the archive fallback is confirmed in a few keys, never with its configuration", async () => {
  const { result, text, requests } = await call("didit_workflow_delete", { workflow_id: "ver-1" }, (url, method) =>
    method === "DELETE" ? json({ detail: "Cannot delete the only version. Archive it instead." }, 400) : json({ ...BIG_WORKFLOW, is_archived: method === "PATCH" }),
  );

  assert.deepEqual(requests.map((r) => r.method), ["DELETE", "GET", "PATCH"]);
  assert.deepEqual(requests[2].body, { is_archived: true, status: "published" });
  for (const key of Object.keys(result)) assert.ok(DELETE_KEYS.has(key), `unexpected key ${key}`);
  assert.equal(result.deleted, false);
  assert.equal(result.archived, true);
  assert.equal(result.workflow_id, "wf-1");
  assert.equal(result.version_uuid, "ver-1");
  assert.equal(result.status, "published");
  assert.match(result.note, /archived instead/);
  assert.ok(text.length < 500, `confirmation is ${text.length} bytes`);
});

// ── didit_org_get_balance ─────────────────────────────────────────────

const HEAVY_BALANCE_KEYS = [
  "special_add_on_prices", "top_up_discount_tiers", "usage_by_country", "top_up_history",
  "database_validation_usage_summary", "phone_usage_summary", "sms_usage_summary", "whatsapp_usage_summary",
];
const COUNTRIES = Array.from({ length: 180 }, (_, i) => `C${String(i).padStart(2, "0")}`);
const FEATURES = ["id_verification", "passive_liveness", "active_liveness", "face_match", "aml_checks", "phone_verification", "email_verification", "proof_of_address", "nfc", "age_estimation", "database_validation", "ip_analysis", "white_label_sessions", "questionnaire", "kyb_registry"];
/** Shaped like GET /organization/{org}/top-up/ for a normal customer (175 KB on production 5.1.88). */
const TOP_UP = {
  balance: "142.5000",
  auto_refill_enabled: true,
  auto_refill_amount: "100.00",
  auto_refill_threshold: "20.00",
  has_auto_refill_payment_method: true,
  auto_refill_failed_attempts: 0,
  auto_refill_paused: false,
  allow_free_usage: true,
  top_ups_allowed: true,
  credit_validity_months: 12,
  low_balance_notification_threshold: "10.00",
  allow_topup_with_special_pricing: false,
  is_date_filtered: false,
  is_app_filtered: false,
  usage_summary: Object.fromEntries(FEATURES.map((f) => [f, { current_usage: 27, price: 0.15, total_cost: 4.05, free_tier_limit: 500, free_tier_used: 27 }])),
  special_add_on_prices: Object.fromEntries(FEATURES.map((f) => [f, Object.fromEntries(COUNTRIES.slice(0, 40).map((c) => [c, { price: 0.12, currency: "USD" }]))])),
  top_up_discount_tiers: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [String(250 * (i + 1)), { discount_percent: i % 15, label: `Tier ${i}` }])),
  usage_by_country: Object.fromEntries(COUNTRIES.map((c) => [c, Object.fromEntries(FEATURES.map((f) => [f, { usage: 3, total_cost: 0.6 }]))])),
  top_up_history: Array.from({ length: 150 }, (_, i) => ({ id: `in_${i}`, date: "2026-11-01", amount: "100.00", status: "Succeeded", invoice_id: `in_${i}`, failure_code: null, failure_message: null, decline_code: null })),
  database_validation_usage_summary: Object.fromEntries(COUNTRIES.slice(0, 40).map((c) => [c, { country_name: c, services: { registry: { service_name: "Registry", price: 0.2, usage: 3, total_cost: 0.6 } } }])),
  phone_usage_summary: Object.fromEntries(COUNTRIES.slice(0, 60).map((c) => [c, { name: c, channels: { sms: { usage: 10, price: 0.1, total_cost: 1 } } }])),
  sms_usage_summary: Object.fromEntries(COUNTRIES.slice(0, 60).map((c) => [c, { usage: 10, price: 0.1, total_cost: 1 }])),
  whatsapp_usage_summary: Object.fromEntries(COUNTRIES.slice(0, 60).map((c) => [c, { usage: 10, price: 0.05, total_cost: 0.5 }])),
};
const FREE_CREDIT = { receives: true, this_month: { amount: 10, used: 2.5 } };
const balanceRoute = (url) => {
  if (url.includes("/top-up/")) return json(TOP_UP);
  if (url.includes("/credits/")) return json({ free_credit: FREE_CREDIT });
  return json({ detail: "Not found." }, 404);
};

test("org_get_balance: the default result is under 10 KB and has none of the heavy keys", async () => {
  assert.ok(bytes(TOP_UP) > 150_000, `fixture is ${bytes(TOP_UP)} bytes`);
  for (const profile of [undefined, "claude", "chatgpt"]) {
    const { result, text } = await call("didit_org_get_balance", {}, balanceRoute, { profile });

    assert.ok(text.length < 10_000, `${profile ?? "full"}: default balance is ${text.length} bytes`);
    for (const key of HEAVY_BALANCE_KEYS) assert.ok(!(key in result), `${profile ?? "full"}: ${key} left out`);
    assert.equal(result.balance, "142.5000");
    for (const key of ["auto_refill_enabled", "auto_refill_amount", "auto_refill_threshold", "allow_free_usage", "top_ups_allowed", "credit_validity_months", "low_balance_notification_threshold"]) {
      assert.deepEqual(result[key], TOP_UP[key], key);
    }
    assert.deepEqual(result.free_credit, FREE_CREDIT);
    assert.deepEqual(result.usage_summary.white_label_sessions, TOP_UP.usage_summary.white_label_sessions);
    assert.deepEqual([...result.details_omitted].sort(), [...HEAVY_BALANCE_KEYS].sort());
    if (profile !== "chatgpt") assert.match(result.next_steps.top_up_url, /top_up_amount=/);
  }
});

test("org_get_balance: include_details:true returns the full result, and the flag never reaches the API", async () => {
  const { result, requests } = await call("didit_org_get_balance", { include_details: true }, balanceRoute);

  assert.deepEqual(result, { free_credit: FREE_CREDIT, ...TOP_UP, next_steps: result.next_steps });
  assert.ok(result.next_steps.top_up_url);
  for (const { url } of requests) assert.doesNotMatch(url, /include_details/);
});

// ── didit_session_list / didit_session_search: no presigned media ─────

const S3 = (file) => `https://didit-media.s3.amazonaws.com/sessions/${file}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIA%2F20261129&X-Amz-Expires=3600&X-Amz-Signature=deadbeef`;
const CLOUDFRONT = (file) => `https://media.didit.me/${file}?Expires=1795000000&Signature=abc~def&Key-Pair-Id=K2`;
const sessionRow = (i) => ({
  session_id: `sess-${i}`,
  session_number: 1000 + i,
  status: "Approved",
  workflow_id: "wf-1",
  workflow_label: "KYC",
  vendor_data: `user-${i}`,
  created_at: "2026-11-28T10:00:00Z",
  session_url: `https://verify.didit.me/session/tok-${i}`,
  portrait_image: S3(`id-portrait-${i}.jpg`),
  features: [
    { feature: "ID_VERIFICATION", status: "Approved", full_front_image: CLOUDFRONT(`front-${i}.jpg`), document_type: "P" },
    { feature: "FACE_MATCH", status: "Approved", warnings: [] },
  ],
  investigator: {
    face_matches: [{ similarity: 98.2, source_image: S3(`p-portrait-${i}.jpg`), target_clip: S3(`face-match-${i}.mp4`) }],
    images: [S3(`dl-portrait-${i}.jpg`)],
  },
  selfie_video: null,
  warning_count: 1,
  tags: [{ name: "vip", color: "#000" }],
  metadata: { notes: "n".repeat(500) },
});
const SESSION_PAGE = { count: 3, next: null, previous: null, results: [0, 1, 2].map(sessionRow) };
const MEDIA_FIELDS = ["portrait_image", "full_front_image", "source_image", "target_clip", "images", "selfie_video"];
const SIGNED = /X-Amz-Signature|Signature=|Expires=/;

function assertNoMedia(result, label) {
  const text = JSON.stringify(result);
  assert.doesNotMatch(text, SIGNED, `${label}: a presigned URL is left`);
  assert.doesNotMatch(text, /\.(jpe?g|mp4)\b/, `${label}: a media link is left`);
  const walk = (value) => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (!value || typeof value !== "object") return;
    for (const [key, item] of Object.entries(value)) {
      assert.ok(!MEDIA_FIELDS.includes(key), `${label}: ${key} is left`);
      walk(item);
    }
  };
  walk(result);
}

const sessionRoute = (url) => (url.includes("session") ? json(SESSION_PAGE) : json({ count: 0, next: null, previous: null, results: [] }));

test("session_list: the default rows carry no presigned media; include_media:true returns them unchanged", async () => {
  const { result, requests } = await call("didit_session_list", {}, sessionRoute);
  assertNoMedia(result, "session_list");
  assert.equal(result.results.length, 3);
  assert.equal(result.results[0].session_url, "https://verify.didit.me/session/tok-0", "the hosted session link stays");
  assert.equal(result.results[0].features[0].document_type, "P");
  assert.equal(result.results[0].investigator.face_matches[0].similarity, 98.2);

  const withMedia = await call("didit_session_list", { include_media: true }, sessionRoute);
  assert.deepEqual(withMedia.result, SESSION_PAGE);
  for (const { url } of [...requests, ...withMedia.requests]) assert.doesNotMatch(url, /include_media|compact/);
});

test("session_search: the same default, and include_media:true brings the media back", async () => {
  const searchRoute = (url) =>
    url.includes("/organizations/me/") ? json([{ uuid: "org-1", name: "acme", applications: [{ uuid: "app-1", name: "KYC" }] }]) : json(SESSION_PAGE);
  const { result } = await call("didit_session_search", {}, searchRoute);
  assert.ok(Array.isArray(result.results) && result.results.length > 0, "search returned rows");
  assertNoMedia(result, "session_search");

  const withMedia = await call("didit_session_search", { include_media: true }, searchRoute);
  assert.match(JSON.stringify(withMedia.result), /X-Amz-Signature/);
  assert.deepEqual(withMedia.result.results[0].portrait_image, SESSION_PAGE.results[0].portrait_image);
});

test("didit_session_get_decision keeps its media", async () => {
  const decision = { session_id: "sess-0", status: "Approved", id_verifications: [{ portrait_image: S3("id-portrait-0.jpg") }] };
  const { result } = await call("didit_session_get_decision", { session_id: "sess-0" }, () => json(decision));
  assert.deepEqual(result, decision);
});

// ── compact ───────────────────────────────────────────────────────────

const COMPACT_TOOLS = [
  "didit_session_list", "didit_session_search", "didit_workflow_list", "didit_transaction_list", "didit_transaction_search",
  "didit_case_list", "didit_case_search", "didit_vendor_user_list", "didit_vendor_business_list", "didit_report_list",
];
const genericRow = (i) => ({
  uuid: `row-${i}`,
  workflow_id: "wf-1",
  status: "Approved",
  decision: "approved",
  created_at: "2026-11-28T10:00:00Z",
  workflow_label: "KYC",
  session_count: 4,
  tags: [{ name: "vip", color: "#000" }],
  features: [{ feature: "OCR", status: "Approved" }],
  metadata: { notes: "n".repeat(500) },
  amount: 125.5,
  description: "d".repeat(300),
});
const GENERIC_PAGE = { count: 2, next: null, previous: null, results: [0, 1].map(genericRow) };
const genericRoute = () => json(GENERIC_PAGE);
const COMPACT_KEY = /^(id|uuid|vendor_data|session_number|txn_id|reference|tags|labels)$|_(id|uuid)$|status|decision|(_at|_date|_on)$|^date(_|$)|(^|_)(label|title|name)$|(^|_)(count|total)(_|$)/;

function rowsOf(result) {
  if (Array.isArray(result)) return result;
  return Object.values(result).filter(Array.isArray).flat().filter((row) => row && typeof row === "object");
}

for (const name of COMPACT_TOOLS) {
  test(`compact: ${name} trims rows with compact:true, and compact:false is identical to no flag`, async () => {
    const plain = await call(name, {}, genericRoute);
    const off = await call(name, { compact: false }, genericRoute);
    assert.equal(off.text, plain.text, "compact:false changes nothing");

    const on = await call(name, { compact: true }, genericRoute);
    const rows = rowsOf(on.result);
    assert.ok(rows.length > 0, `${name} returned rows`);
    for (const row of rows) {
      for (const key of Object.keys(row)) assert.match(key, COMPACT_KEY, `${name}: ${key} kept in a compact row`);
      assert.ok(!("metadata" in row) && !("description" in row) && !("features" in row), `${name}: heavy fields dropped`);
      assert.equal(row.status, "Approved");
    }
    assert.ok(on.text.length < plain.text.length, `${name}: compact is smaller`);
    for (const { url, body } of [...plain.requests, ...off.requests, ...on.requests]) {
      assert.doesNotMatch(url, /compact/, `${name}: compact reached the API`);
      assert.ok(!body || !("compact" in body), `${name}: compact reached the API body`);
    }
  });
}

test("compact keeps the paging fields", async () => {
  const on = await call("didit_report_list", { compact: true }, genericRoute);
  for (const key of ["count", "next", "previous"]) assert.ok(key in on.result, key);
});

test("no other tool's result is shaped", () => {
  const big = { ...BIG_WORKFLOW, portrait_image: S3("p.jpg"), usage_by_country: { ESP: {} } };
  for (const name of ["didit_workflow_get", "didit_session_get_decision", "didit_case_get", "didit_transaction_get"]) {
    assert.equal(shapeResult(name, big, {}), big, name);
    assert.equal(shapeResult(name, big, { compact: true, include_media: false }), big, name);
  }
});

test("the new inputs are declared, and refuse a non-boolean value", async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  await server.connect(serverTransport);
  const client = new Client({ name: "response-size-test", version: "1.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);
  try {
    const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
    assert.equal(tools.get("didit_org_get_balance").inputSchema.properties.include_details.type, "boolean");
    assert.match(tools.get("didit_org_get_balance").description, /include_details/);
    for (const name of ["didit_session_list", "didit_session_search"]) assert.equal(tools.get(name).inputSchema.properties.include_media.type, "boolean", name);
    for (const name of COMPACT_TOOLS) assert.equal(tools.get(name).inputSchema.properties.compact.type, "boolean", name);
  } finally {
    await client.close();
    await server.close();
  }
  globalThis.fetch = async () => json(GENERIC_PAGE);
  process.env.DIDIT_ACCESS_TOKEN = "response-size-bad-flag";
  process.env.MCP_DEFAULT_ORG = "org-1";
  process.env.MCP_DEFAULT_APP = "app-1";
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const s2 = createServer();
  await s2.connect(st);
  const c2 = new Client({ name: "response-size-test", version: "1.0.0" }, { capabilities: {} });
  await c2.connect(ct);
  try {
    const response = await c2.callTool({ name: "didit_report_list", arguments: { compact: "yes" } });
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, /compact must be a boolean/);
  } finally {
    await c2.close();
    await s2.close();
    delete process.env.DIDIT_ACCESS_TOKEN;
    delete process.env.MCP_DEFAULT_ORG;
    delete process.env.MCP_DEFAULT_APP;
  }
});
