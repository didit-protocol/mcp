import assert from "node:assert/strict";
import { existsSync, lstatSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { catalogs, withCatalog } from "./helpers/tool-catalogs.mjs";
import { auditToolContract, strictInputSchema, toolArgumentError, validateToolEnvelope } from "../dist/tool-contract.js";
import { DiditError, privateToolError, redactDeep, sanitizeErrorShape, sanitizeText, toSafeErrorShape } from "../dist/security.js";
import { argsDigest, canonicalJson } from "../dist/audit-log.js";
import { dropBlankOptionals } from "../dist/blank-args.js";
import { keepAliveFetch } from "../dist/auth-fetch.js";
import { REGISTERED_TOOLS } from "../dist/tools/registered.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const seed = 13511;
const arbitrary = fc.oneof(
  fc.jsonValue(),
  fc.string({ unit: "grapheme" }),
  fc.integer(),
  fc.constantFrom(null, undefined, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
);

// Construct a witness from each published schema. Exercise nested required
// fields, enum members, bounded numbers, and both open and closed objects.
function witness(schema) {
  if (schema.enum) return schema.enum[0];
  if (schema.anyOf) return witness(schema.anyOf[0]);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (type) {
    case "object": return Object.fromEntries((schema.required ?? []).map(key => [key, witness(schema.properties[key])]));
    case "array": return Array.from({ length: schema.minItems ?? 1 }, () => witness(schema.items ?? {}));
    case "string": return schema.pattern ? fc.sample(fc.stringMatching(new RegExp(schema.pattern)), { seed, numRuns: 1 })[0]
      : "a".repeat(schema.minLength ?? 0);
    case "integer":
    case "number": return schema.minimum ?? Math.min(0, schema.maximum ?? 0);
    case "boolean": return false;
    default: return null;
  }
}

test("every registered tool contract passes wording, supplier/doc-name, and strict schema invariants", async (t) => {
  const covered = new Set();
  const variants = new Set();
  for (const [catalogName, options, auth] of catalogs) {
    await withCatalog(options, auth, async tools => {
      for (const tool of tools) {
        const { name, inputSchema } = tool;
        covered.add(name);
        assert.deepEqual(auditToolContract(tool), [], `${catalogName}:${name}`);
        const strict = strictInputSchema(inputSchema);
        assert.equal(strict.additionalProperties, false, `${catalogName}:${name}`);
        const id = JSON.stringify([name, inputSchema]);
        if (variants.has(id)) continue;
        variants.add(id);

        const valid = witness(inputSchema);
        assert.equal(toolArgumentError(inputSchema, valid), undefined, name);
        const props = Object.entries(inputSchema.properties ?? {});
        for (const [key, child] of props) {
          assert.equal(toolArgumentError(inputSchema, { ...valid, [key]: witness(child) }), undefined, name + "." + key);
        }
        for (const required of inputSchema.required ?? []) {
          const missing = { ...valid };
          delete missing[required];
          const err = toolArgumentError(inputSchema, missing);
          assert.ok(err, name + "." + required);
          assert.equal(err.code, required === "confirm" ? "unsafe_operation" : "bad_request", name + "." + required);
        }
        fc.assert(fc.property(arbitrary, fc.nat(), (value, index) => {
          const extraErr = toolArgumentError(inputSchema, { ...valid, extra_unknown_field: value });
          assert.ok(extraErr, name);
          assert.doesNotMatch(extraErr.message, /extra_unknown_field/);
          if (!value || typeof value !== "object" || Array.isArray(value)) {
            assert.ok(toolArgumentError(inputSchema, value), name);
          }
          if (props.length) {
            const [key, child] = props[index % props.length];
            if (value !== undefined) {
              assert.equal(
                Boolean(toolArgumentError(inputSchema, { ...valid, [key]: value })),
                Boolean(toolArgumentError(child, value, false)),
                name + "." + key,
              );
            }
          }
        }), { seed, numRuns: 20 });
      }
    });
  }
  for (const name of REGISTERED_TOOLS.keys()) assert.ok(covered.has(name), name);
  t.diagnostic(`${covered.size} tool names, ${variants.size} schema variants, seed ${seed}`);
});

test("error sanitizers, envelope validator, and canonical JSON hold formal safety invariants under fuzzing", () => {
  const secretToken = "sk_live_FixtureSecret987654";
  const bearerToken = "Bearer AbCdEf1234567890_secret";
  const jwtToken = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signaturePayload123";
  const regDoc = "document_name: INTERNAL_REGISTRY_DOC_42";

  fc.assert(fc.property(arbitrary, fc.string({ unit: "grapheme" }), (value, noise) => {
    // 1. Zero uncaught exceptions on arbitrary inputs.
    assert.equal(typeof sanitizeText(value), "string");
    assert.equal(typeof canonicalJson(value), "string");
    assert.equal(typeof argsDigest(value), "string");
    redactDeep(value);

    // 2. Zero secret / Bearer / JWT / internal registry document_name leakage.
    const dirty = `${noise} ${secretToken} ${bearerToken} ${jwtToken} ${regDoc}`;
    const cleaned = sanitizeText(dirty);
    assert.ok(!cleaned.includes(secretToken));
    assert.ok(!cleaned.includes("AbCdEf1234567890_secret"));
    assert.ok(!cleaned.includes(jwtToken));
    assert.ok(!cleaned.includes("INTERNAL_REGISTRY_DOC_42"));

    const safe = toSafeErrorShape(new DiditError({
      code: "bad_request",
      message: dirty,
      allowed: [value, secretToken, jwtToken],
    }));
    const serialized = JSON.stringify(safe);
    assert.ok(!serialized.includes(secretToken));
    assert.ok(!serialized.includes("AbCdEf1234567890_secret"));
    assert.ok(!serialized.includes(jwtToken));
    assert.ok(!serialized.includes("INTERNAL_REGISTRY_DOC_42"));

    // 3. privateToolError catches leaked secrets and never false-positives on enum metadata keys.
    assert.equal(privateToolError(`Rejected: ${secretToken}`, { nested: [{ password: secretToken }] }), true);
    assert.equal(privateToolError("credential_source: didit_test is sandbox_only", { credential_source: "didit_test" }), false);

    // 4. Envelope validator rejects all non-objects and never throws.
    if (value !== undefined && (!value || typeof value !== "object" || Array.isArray(value))) {
      assert.equal(validateToolEnvelope(value)?.code, "bad_request");
    }

    // 5. dropBlankOptionals never throws on arbitrary objects.
    if (value && typeof value === "object" && !Array.isArray(value)) {
      dropBlankOptionals(value, { properties: { a: { type: "string" } }, required: [] });
    }
  }), { seed, numRuns: 200 });

  // Cycle safety & throwing-getter safety across sanitizers and canonicalizer.
  const cyclic = { ok: "value", api_key: secretToken };
  cyclic.self = cyclic;
  assert.doesNotThrow(() => redactDeep(cyclic));
  assert.doesNotThrow(() => canonicalJson(cyclic));
  assert.equal(privateToolError("safe error", cyclic), false);
  const throwingError = Object.defineProperty({}, "message", { get() { throw new Error("boom"); } });
  assert.equal(toSafeErrorShape(throwingError).code, "error");
  assert.equal(sanitizeErrorShape({ code: "bad_request", message: regDoc }).code, "bad_request");

  // Prototype-pollution keys rejected at any nesting depth.
  assert.equal(validateToolEnvelope(JSON.parse('{"__proto__":{"polluted":true}}'))?.code, "bad_request");
  assert.equal(validateToolEnvelope({ nested: { constructor: {} } })?.code, "bad_request");
  assert.equal(validateToolEnvelope({ list: [{ prototype: "x" }] })?.code, "bad_request");

  // canonicalJson key-order invariance.
  fc.assert(fc.property(
    fc.dictionary(fc.string({ minLength: 1, maxLength: 12 }), fc.jsonValue(), { maxKeys: 12 }),
    (obj) => {
      const reversed = Object.fromEntries(Object.entries(obj).reverse());
      assert.equal(canonicalJson(obj), canonicalJson(reversed));
      assert.equal(argsDigest(obj), argsDigest(reversed));
    },
  ), { seed, numRuns: 100 });
});

test("dispatch envelope guard blocks forbidden keys, preserves null routing IDs, and scrubs leaked secrets", async (t) => {
  const secretToken = "sk_live_DispatchSecret987654";
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    return new Response(JSON.stringify({ detail: `Upstream error with ${secretToken}` }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  });

  // Forbidden prototype-pollution keys are rejected before any outbound request.
  const [, discoveryOptions, discoveryAuth] = catalogs.at(-1);
  await withCatalog(discoveryOptions, discoveryAuth, async (_tools, client) => {
    const poisoned = { organization_id: "fixture", nested: { constructor: { prototype: "x" } } };
    for (const params of [
      { name: "didit_org_list_members", arguments: poisoned },
      { name: "didit_tool_call_read", arguments: { name: "didit_org_list_members", arguments: poisoned } },
    ]) {
      const result = await client.callTool(params);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /^Error \[bad_request\]/);
    }
    assert.equal(requests, 0);
  });

  // API-key connections tolerate null routing IDs (blank optional args) and reject non-string ones,
  // while never leaking backend secrets or uncaught exceptions under fuzzed call arguments.
  const [, apiKeyOptions, apiKeyAuth] = catalogs.find(([name]) => name === "API key");
  await withCatalog(apiKeyOptions, apiKeyAuth, async (_tools, client) => {
    const badId = await client.callTool({ name: "didit_session_list", arguments: { organization_id: 123 } });
    assert.equal(badId.isError, true);
    assert.match(badId.content[0].text, /^Error \[bad_request\]: Routing identifiers must be strings\./);
    assert.equal(requests, 0);

    const nullId = await client.callTool({ name: "didit_session_list", arguments: { organization_id: null } });
    assert.equal(requests, 1);
    assert.equal(nullId.isError, true);
    assert.ok(!nullId.content[0].text.includes(secretToken));

    await fc.assert(fc.asyncProperty(
      fc.dictionary(fc.string({ minLength: 1, maxLength: 16 }), arbitrary, { maxKeys: 6 }),
      async (fuzzedArgs) => {
        const res = await client.callTool({ name: "didit_session_list", arguments: { ...fuzzedArgs, api_key: secretToken } });
        const text = (res.content ?? []).map((block) => block.text ?? "").join("\n");
        assert.ok(!text.includes(secretToken));
        assert.ok(!text.includes(apiKeyAuth.token));
      },
    ), { seed, numRuns: 25 });
  });
});

test("keepAliveFetch reuses persistent TCP sockets across sequential requests", async (t) => {
  let connections = 0;
  const server = createHttpServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end('{"ok":true}');
  });
  server.on("connection", () => { connections++; });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/ping`;

  for (let i = 0; i < 30; i++) {
    const res = await keepAliveFetch(url);
    assert.equal(res.status, 200);
    await res.text();
  }
  assert.ok(connections <= 2, `expected <= 2 reused TCP connections for 30 requests, opened ${connections}`);
});

test("canonical AGENTS.md/CLAUDE.md and pruned one-off reproduction docs guard", () => {
  const agents = join(ROOT, "AGENTS.md");
  const claude = join(ROOT, "CLAUDE.md");
  if (existsSync(agents)) {
    assert.ok(statSync(agents).size <= 2048, `AGENTS.md exceeds 2 KB (${statSync(agents).size} B)`);
    assert.equal(lstatSync(claude).isSymbolicLink(), true, "CLAUDE.md must be a symlink");
    assert.equal(readlinkSync(claude), "AGENTS.md");
  }
  const docsDir = join(ROOT, "docs");
  if (existsSync(docsDir)) {
    const obsolete = readdirSync(docsDir).filter((name) => /^[A-Z]+-\d+-reproduction\.md$/i.test(name));
    assert.deepEqual(obsolete, [], `obsolete investigation docs found: ${obsolete.join(", ")}`);
  }
});
