import { createRequire } from "node:module";
import http from "node:http";
import zlib from "node:zlib";
import { test } from "node:test";
import assert from "node:assert/strict";

// tools/list caches immutable descriptor arrays after visibility and held-feature
// resolution, and HTTP responses use zlib level 3. Cached and uncached responses must decode
// identically across alternating permissions, profiles, selections, held features, request IDs,
// transports (modern JSON, legacy SSE, legacy JSON), and encodings (gzip, identity, omitted).

process.env.MCP_RESOURCE_URI = "https://mcp.didit.me/mcp";
process.env.MCP_AUTHORIZATION_SERVER_ORIGIN = "https://business.didit.me";
process.env.DIDIT_OIDC_DISCOVERY_URL = "https://business.didit.me/.well-known/oauth-authorization-server";
process.env.MCP_OAUTH_INTROSPECT_URL = "https://auth.example.test/introspect/";
process.env.MCP_PERMISSION_MODE = "enforce";
delete process.env.DIDIT_ACCESS_TOKEN;
delete process.env.DIDIT_IS_STAFF;
delete process.env.MCP_DEFAULT_TOOLSETS;

const require = createRequire(import.meta.url);
const { createHttpApp } = require("../dist/http.js");
const { createServer } = require("../dist/index.js");
const { caseCall, forgetCaseAnswers } = require("../dist/case-release.js");
const { parseSelection, SELECTABLE_TOOLSET_IDS } = require("../dist/toolsets.js");
const { profileEndpointPaths, profileServesWidgets } = require("../dist/chatgpt-app.js");

// The public open-source build swaps chatgpt-app for an inert stub (no /mcp/chatgpt or /mcp/claude).
const PROFILE_PATHS = new Set(profileEndpointPaths());
const HAS_CHATGPT_PROFILE = PROFILE_PATHS.has("/mcp/chatgpt") && profileServesWidgets("chatgpt");
const HAS_CLAUDE_PROFILE = PROFILE_PATHS.has("/mcp/claude");

const NOT_YET = {
  detail: "Case management is not available for this organization yet.",
  code: "plan_upgrade_required",
  required_plan: "growth",
  current_plan: "enterprise",
};
const ORG_OPEN = "org-open";
const ORG_CLOSED = "org-closed";

const TOKENS = {
  "admin.open.token": {
    active: true,
    sub: "u-admin-open",
    organization_id: ORG_OPEN,
    token_use: "mcp",
    org_permissions: [],
    exp: Math.floor(Date.now() / 1000) + 3600,
  },
  "admin.closed.token": {
    active: true,
    sub: "u-admin-closed",
    organization_id: ORG_CLOSED,
    token_use: "mcp",
    org_permissions: [],
    exp: Math.floor(Date.now() / 1000) + 3600,
  },
  "reader.open.token": {
    active: true,
    sub: "u-reader-open",
    organization_id: ORG_OPEN,
    token_use: "mcp",
    org_permissions: ["read:sessions", "list:sessions", "read:workflows", "list:cases", "read:cases"],
    exp: Math.floor(Date.now() / 1000) + 3600,
  },
  "reader.closed.token": {
    active: true,
    sub: "u-reader-closed",
    organization_id: ORG_CLOSED,
    token_use: "mcp",
    org_permissions: ["read:sessions", "list:sessions", "read:workflows", "list:cases", "read:cases"],
    exp: Math.floor(Date.now() / 1000) + 3600,
  },
  "cases.only.token": {
    active: true,
    sub: "u-cases-only",
    organization_id: ORG_OPEN,
    token_use: "mcp",
    org_permissions: ["list:cases", "read:cases", "write:cases"],
    exp: Math.floor(Date.now() / 1000) + 3600,
  },
  sk_live_open_cache_test_key: {
    active: true,
    sub: "app-open-uuid",
    client_id: "app-client",
    organization_id: ORG_OPEN,
    application_name: "OpenApp",
    application_mode: "live",
    claims: [],
    exp: Math.floor(Date.now() / 1000) + 3600,
    api_key: {
      uuid: "11111111-2222-4333-8444-555555555555",
      label: "open-key",
      prefix: "sk_live_open",
      primary: false,
      scopes: null,
      allowed_ips: [],
      expires_at: null,
    },
  },
  sk_live_closed_cache_test_key: {
    active: true,
    sub: "app-closed-uuid",
    client_id: "app-client",
    organization_id: ORG_CLOSED,
    application_name: "ClosedApp",
    application_mode: "live",
    claims: [],
    exp: Math.floor(Date.now() / 1000) + 3600,
    api_key: {
      uuid: "66666666-7777-4888-8999-aaaaaaaaaaaa",
      label: "closed-key",
      prefix: "sk_live_clos",
      primary: false,
      scopes: null,
      allowed_ips: [],
      expires_at: null,
    },
  },
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

globalThis.fetch = async (url, init = {}) => {
  const target = String(url);
  if (target === process.env.DIDIT_OIDC_DISCOVERY_URL) {
    return json({
      issuer: "https://business.didit.me",
      authorization_endpoint: "https://business.didit.me/authorize",
      token_endpoint: "https://business.didit.me/api/auth/oauth-token",
    });
  }
  if (target === process.env.MCP_OAUTH_INTROSPECT_URL) {
    const body = JSON.parse(String(init.body ?? "{}"));
    const credential = body.token ?? body.api_key;
    const answer = TOKENS[credential];
    return json(answer ?? { active: false });
  }
  const { pathname } = new URL(target);
  if (pathname === "/auth/v2/organizations/me/") {
    const auth = String(init.headers?.Authorization ?? init.headers?.authorization ?? "");
    const token = auth.replace(/^Bearer\s+/i, "");
    const org = TOKENS[token]?.organization_id ?? ORG_OPEN;
    return json([{ uuid: org, name: `Org ${org}` }]);
  }
  return json({ detail: "Not found." }, 404);
};

function postRaw(server, { path, body, headers }) {
  const { port } = server.address();
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks) }));
      },
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

function decodeResponse(res, { transport, encoding }) {
  assert.equal(res.status, 200, res.bytes.toString("utf8").slice(0, 200));
  if (encoding === "gzip") {
    assert.equal(res.headers["content-encoding"], "gzip");
    assert.match(String(res.headers.vary ?? ""), /Accept-Encoding/i);
  } else {
    assert.equal(res.headers["content-encoding"], undefined);
  }
  const raw = encoding === "gzip" ? zlib.gunzipSync(res.bytes).toString("utf8") : res.bytes.toString("utf8");
  if (transport === "legacy-sse") {
    assert.match(String(res.headers["content-type"] ?? ""), /text\/event-stream/);
    assert.equal(res.headers["cache-control"], "no-cache, no-transform");
    const dataLine = raw.split("\n").find((line) => line.startsWith("data:"));
    assert.ok(dataLine, `missing SSE data frame: ${raw.slice(0, 200)}`);
    return JSON.parse(dataLine.slice(5));
  }
  assert.match(String(res.headers["content-type"] ?? ""), /application\/json/);
  return JSON.parse(raw);
}

async function listOverHttp(server, { path, token, id, transport, encoding }) {
  const isModern = transport === "modern-json";
  const body = isModern
    ? { jsonrpc: "2.0", id, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } }
    : { jsonrpc: "2.0", id, method: "tools/list", params: {} };
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: transport === "legacy-json" ? "application/json" : "application/json, text/event-stream",
    ...(isModern ? { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" } : {}),
    ...(encoding !== "omit" ? { "Accept-Encoding": encoding } : {}),
  };
  const res = await postRaw(server, { path, body, headers });
  const message = decodeResponse(res, { transport, encoding });
  assert.equal(message.jsonrpc, "2.0");
  assert.equal(message.id, id);
  return { message, bytes: res.bytes.length };
}

test.beforeEach(() => forgetCaseAnswers());

test("cached and uncached tools/list responses match across permissions, profiles, held features, request IDs, transports and encodings", async () => {
  const server = (await createHttpApp()).listen(0);
  try {
    // Mark ORG_CLOSED as having Cases held; ORG_OPEN remains open.
    caseCall(`/organization/${ORG_CLOSED}/cases/`)(403, NOT_YET);

    const scenarios = [
      { name: "full/admin/open", path: "/mcp", token: "admin.open.token" },
      { name: "full/admin/held", path: "/mcp", token: "admin.closed.token" },
      { name: "full/reader/open", path: "/mcp", token: "reader.open.token" },
      { name: "full/reader/held", path: "/mcp", token: "reader.closed.token" },
      { name: "full/casesOnly/open", path: "/mcp", token: "cases.only.token" },
      { name: "full/apiKey/open", path: "/mcp", token: "sk_live_open_cache_test_key" },
      { name: "full/apiKey/held", path: "/mcp", token: "sk_live_closed_cache_test_key" },
      { name: "core/admin/open", path: "/mcp?toolsets=core", token: "admin.open.token" },
      { name: "core/admin/held", path: "/mcp?toolsets=core", token: "admin.closed.token" },
      { name: "core-ro/reader/open", path: "/mcp?toolsets=core&read_only=true", token: "reader.open.token" },
      ...(HAS_CHATGPT_PROFILE
        ? [
            { name: "chatgpt/admin/open", path: "/mcp/chatgpt", token: "admin.open.token" },
            { name: "chatgpt/admin/held", path: "/mcp/chatgpt", token: "admin.closed.token" },
            { name: "chatgpt/reader/open", path: "/mcp/chatgpt", token: "reader.open.token" },
          ]
        : []),
      ...(HAS_CLAUDE_PROFILE
        ? [
            { name: "claude/admin/open", path: "/mcp/claude", token: "admin.open.token" },
            { name: "claude/admin/held", path: "/mcp/claude", token: "admin.closed.token" },
          ]
        : []),
      { name: "payments/admin/open", path: "/mcp/payments", token: "admin.open.token" },
    ];

    // Pass 1: cold (uncached) baseline for every scenario via modern JSON + identity.
    const uncached = new Map();
    let seq = 1;
    for (const scenario of scenarios) {
      const { message } = await listOverHttp(server, {
        ...scenario,
        id: seq++,
        transport: "modern-json",
        encoding: "identity",
      });
      uncached.set(scenario.name, message.result.tools);
    }

    // Sanity-check that the scenarios actually differ along every axis we claim to test.
    const namesOf = (label) => uncached.get(label).map((t) => t.name);
    assert.ok(namesOf("full/admin/open").includes("didit_case_list"));
    assert.ok(!namesOf("full/admin/held").includes("didit_case_list"));
    assert.ok(namesOf("full/admin/open").length > namesOf("full/reader/open").length);
    assert.ok(!namesOf("full/reader/open").includes("didit_session_create"));
    assert.ok(namesOf("full/casesOnly/open").includes("didit_case_list"));
    assert.ok(!namesOf("full/casesOnly/open").includes("didit_session_create"));
    assert.ok(!namesOf("full/apiKey/open").includes("didit_org_list_members"));
    assert.ok(!("organization_id" in uncached.get("full/apiKey/open").find((t) => t.name === "didit_session_list").inputSchema.properties));
    assert.ok("organization_id" in uncached.get("full/admin/open").find((t) => t.name === "didit_session_list").inputSchema.properties);
    assert.ok(!namesOf("full/apiKey/held").includes("didit_case_list"));
    assert.ok(namesOf("core/admin/open").includes("didit_tool_search"));
    assert.ok(namesOf("core/admin/open").includes("didit_tool_call_write"));
    assert.ok(!namesOf("core-ro/reader/open").includes("didit_tool_call_write"));
    assert.ok(namesOf("payments/admin/open").includes("didit_org_top_up"));
    assert.ok(!namesOf("full/admin/open").includes("didit_org_top_up"));
    if (HAS_CLAUDE_PROFILE) {
      assert.ok(namesOf("full/admin/open").length > namesOf("claude/admin/open").length);
    }

    if (HAS_CHATGPT_PROFILE) {
      assert.ok(namesOf("chatgpt/admin/open").includes("didit_console_open"));
      // ChatGPT keeps console-callable case tools when held, switching their visibility to ["app"].
      const openCase = uncached.get("chatgpt/admin/open").find((t) => t.name === "didit_case_search");
      const heldCase = uncached.get("chatgpt/admin/held").find((t) => t.name === "didit_case_search");
      assert.deepEqual(openCase._meta.ui.visibility, ["model", "app"]);
      assert.deepEqual(heldCase._meta.ui.visibility, ["app"]);
    }

    // Pass 2: interleaved cached requests across alternating transports, encodings, and IDs.
    const transports = ["modern-json", "legacy-sse", "legacy-json"];
    const encodings = ["gzip", "identity", "omit"];
    const reversed = [...scenarios].reverse();
    for (let round = 0; round < transports.length; round++) {
      const transport = transports[round];
      for (let i = 0; i < reversed.length; i++) {
        const scenario = reversed[i];
        const encoding = encodings[(round + i) % encodings.length];
        const id = i % 2 === 0 ? `req-${round}-${i}` : 1000 + round * 100 + i;
        const { message } = await listOverHttp(server, { ...scenario, id, transport, encoding });
        assert.deepEqual(
          message.result.tools,
          uncached.get(scenario.name),
          `cached response drifted for ${scenario.name} (${transport}, ${encoding})`,
        );
      }
    }

    // Pass 3: releasing Cases for ORG_CLOSED immediately switches its response back to open.
    caseCall(`/organization/${ORG_CLOSED}/cases/`)(200, { count: 1, results: [{ uuid: "c-1" }] });
    for (const [label, path, token, expected] of [
      ["full/admin/released", "/mcp", "admin.closed.token", "full/admin/open"],
      ...(HAS_CHATGPT_PROFILE ? [["chatgpt/admin/released", "/mcp/chatgpt", "admin.closed.token", "chatgpt/admin/open"]] : []),
      ["apiKey/released", "/mcp", "sk_live_closed_cache_test_key", "full/apiKey/open"],
    ]) {
      const { message } = await listOverHttp(server, {
        path,
        token,
        id: `released-${label}`,
        transport: "legacy-sse",
        encoding: "gzip",
      });
      assert.deepEqual(message.result.tools, uncached.get(expected), label);
    }
  } finally {
    server.close();
  }
});

test("descriptor cache returns immutable frozen arrays, reuses hits, and evicts oldest entries at the LRU bound", async () => {
  const callList = async (options, authInfo) => {
    const srv = createServer({ hosted: true, ...options });
    const handler = srv._requestHandlers.get("tools/list");
    return handler({ method: "tools/list", params: {} }, { authInfo });
  };

  const adminAuth = { token: "admin.open.token", clientId: "c", scopes: [], extra: { organization_id: ORG_OPEN } };
  const readerAuth = {
    token: "reader.open.token",
    clientId: "c",
    scopes: ["read:sessions", "list:sessions"],
    extra: { organization_id: ORG_OPEN },
  };

  const first = await callList({ profile: "full" }, adminAuth);
  const second = await callList({ profile: "full" }, adminAuth);
  assert.equal(first.tools, second.tools, "repeat call with identical visibility must hit the descriptor cache");
  assert.ok(Object.isFrozen(first.tools), "cached tools array must be frozen");
  assert.ok(Object.isFrozen(first.tools[0]), "cached tool descriptor must be frozen");
  assert.ok(Object.isFrozen(first.tools[0]._meta), "cached descriptor _meta must be frozen");

  const reader = await callList({ profile: "full" }, readerAuth);
  assert.notEqual(reader.tools, first.tools);
  assert.ok(reader.tools.length < first.tools.length);

  // Fill >64 distinct toolset combinations for the same variant to evict `first` from the LRU cache.
  const ids = SELECTABLE_TOOLSET_IDS.slice(0, 7); // 2^7 - 1 = 127 non-empty combinations > 64
  for (let mask = 1; mask <= 66; mask++) {
    const chosen = ids.filter((_, bit) => (mask & (1 << bit)) !== 0).join(",");
    await callList({ profile: "full", selection: parseSelection(chosen, false, "all") }, adminAuth);
  }

  // Re-requesting the evicted key performs a fresh uncached build that must deep-equal `first`.
  const rebuilt = await callList({ profile: "full" }, adminAuth);
  assert.notEqual(rebuilt.tools, first.tools, "evicted entry must be rebuilt uncached");
  assert.deepEqual(rebuilt.tools, first.tools, "rebuilt uncached descriptors must match the cached ones");
});
