import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../dist/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

/**
 * didit_workflow_build_graph: the deterministic spec->graph door for free-form
 * copilot builds (staging 2026-09-02: one request burned 151 editor calls).
 * Pins the gate-then-commit contract surface and the validate tool's now
 * optional workflow_id (an unsaved canvas has no version uuid to pass).
 */

async function listTools() {
  const server = createServer();
  const client = new Client({ name: "t", version: "0" }, { capabilities: {} });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const { tools } = await client.listTools();

  return new Map(tools.map((tool) => [tool.name, tool]));
}

test("build_graph is a read-only workflow tool with the spec surface", async () => {
  const byName = await listTools();
  const build = byName.get("didit_workflow_build_graph");

  assert.ok(build, "didit_workflow_build_graph missing from tools/list");
  assert.equal(build.annotations.readOnlyHint, true);
  for (const key of ["subject", "features", "countries", "document_rules", "per_feature_config", "branches"]) {
    assert.ok(build.inputSchema.properties[key], `missing property ${key}`);
  }
  assert.match(build.description, /unsupported.*questions|questions.*unsupported/s);
  assert.match(build.description, /ui_workflow_apply_graph \{spec\}/);
  assert.ok(build.inputSchema.properties.include_graph, "include_graph escape hatch missing");
  assert.match(build.description, /regulations are never consulted/i);
  assert.match(build.inputSchema.properties.per_feature_config.description, /didit_workflow_get_feature_config_schema/);
  const createFeatures = byName.get("didit_workflow_create").inputSchema.properties.features.description;
  assert.match(createFeatures, /only when the user asks/i);
  assert.doesNotMatch(createFeatures, /face_liveness_method|PASSIVE/);
  // The example is copied as-is: it must still compare the selfie with the document (FACE_MATCH) and set no config.
  const example = JSON.parse(createFeatures.slice(createFeatures.indexOf("Example: ") + "Example: ".length));
  assert.deepEqual(example.map((step) => step.feature), ["OCR", "LIVENESS", "FACE_MATCH"]);
  assert.ok(example.every((step) => step.config === undefined), "the create example sets no config key");
});

test("the spec root is CLOSED — the level that let `branch_rules` through", async () => {
  // every nested object of this schema was already closed; the root
  // was not, so a model could add a key nobody had declared and the backend's
  // 400 was the first thing that noticed.
  const byName = await listTools();
  const build = byName.get("didit_workflow_build_graph");

  assert.equal(build.inputSchema.additionalProperties, false);
});

test("build_graph refuses an invented spec key before any request, naming the real one", async () => {
  // The console copilot sent `branch_rules` for `branches` and three users of
  // one paying organization lost their workflow to the round trip. The schema
  // tells the model; this is what enforces it.
  const { buildWorkflow } = await import("../dist/tools/compliance.js");
  const { requestContext } = await import("../dist/config.js");
  let requested = 0;
  globalThis.fetch = async () => {
    requested += 1;
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  };

  await assert.rejects(
    requestContext.run({ accessToken: "tok-build", organizationId: "org-1", applicationId: "app-1" }, () =>
      buildWorkflow({ features: ["OCR"], branch_rules: [{ countries: ["MEX"], features: ["AML"] }] }),
    ),
    (error) => {
      assert.match(error.message, /Unknown spec key\(s\) branch_rules \(the key is "branches"\)/);
      assert.equal(error.shape.field, "branch_rules");
      assert.deepEqual(error.shape.allowed, [
        "branches",
        "countries",
        "document_rules",
        "features",
        "per_feature_config",
        "subject",
      ]);
      return true;
    },
  );
  assert.equal(requested, 0, "the invalid spec reached the API");
});

test("build_graph refuses unknown config keys and invalid enum choices before the API call", async (t) => {
  const { buildWorkflow } = await import("../dist/tools/compliance.js");
  const { requestContext } = await import("../dist/config.js");
  const { configKeys } = await import("../dist/feature-config-schema.js");
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("invalid config reached the API"));

  for (const [key, value, allowed] of [
    ["id_document_quality_threshold", 50, configKeys("LIVENESS")], // valid only on OCR
    ["face_liveness_method", "ACTIVE", ["ACTIVE_3D", "FLASHING", "PASSIVE"]],
  ]) {
    await assert.rejects(
      requestContext.run({ accessToken: "tok-config", organizationId: "org-1", applicationId: "app-1" }, () =>
        buildWorkflow({ features: ["LIVENESS"], per_feature_config: { LIVENESS: { [key]: value } } }),
      ),
      (error) => {
        assert.equal(error.shape.code, "bad_request");
        assert.equal(error.shape.field, `per_feature_config.LIVENESS.${key}`);
        assert.ok(error.message.includes(key));
        if (key === "face_liveness_method") assert.match(error.message, /"ACTIVE"/);
        assert.deepEqual(error.shape.allowed, allowed);
        return true;
      },
    );
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("build_graph still passes the whole accepted vocabulary, routing args stripped", async () => {
  // The guard is a closed set, so it is also what would silently break the
  // builder's contract if it fell behind it. include_graph and the org/app
  // routing args are not spec keys and must survive.
  const { buildWorkflow } = await import("../dist/tools/compliance.js");
  const { requestContext } = await import("../dist/config.js");
  let body;
  globalThis.fetch = async (_url, init) => {
    body = JSON.parse(init.body);
    return new Response(JSON.stringify({ graph: null, questions: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const overrides = {
    OCR: { id_document_quality_threshold: 50, documents_allowed: { MEX: { P: {} } } },
    LIVENESS: { face_liveness_method: "FLASHING", face_liveness_multiple_faces_action: null },
  };
  await requestContext.run({ accessToken: "tok-build-ok", organizationId: "org-1", applicationId: "app-1" }, () =>
    buildWorkflow({
      organization_id: "org-1",
      application_id: "app-1",
      include_graph: true,
      subject: "kyc",
      features: ["OCR", "LIVENESS"],
      countries: { mode: "only", list: ["MEX"] },
      document_rules: [{ country: "USA", document: "DL", state: "NV" }],
      per_feature_config: overrides,
      branches: [{ countries: ["MEX"], features: ["AML"] }],
    }),
  );

  assert.deepEqual(body.per_feature_config, overrides);
  assert.deepEqual(Object.keys(body).sort(), [
    "branches",
    "countries",
    "document_rules",
    "features",
    "per_feature_config",
    "subject",
  ]);
});

test("validate_graph no longer demands a workflow id for an unsaved canvas", async () => {
  const byName = await listTools();
  const validate = byName.get("didit_workflow_validate_graph");

  assert.deepEqual(validate.inputSchema.required, ["graph"]);
  assert.ok(validate.inputSchema.properties.workflow_type, "workflow_type escape hatch missing");
});

test("validate_graph summarizes big configs on the unsaved-canvas path too", async () => {
  const { validateWorkflowGraph } = await import("../dist/tools/workflow-graph.js");
  const { requestContext } = await import("../dist/config.js");
  const documentsAllowed = Object.fromEntries(
    Array.from({ length: 200 }, (_, index) => [`C${index}`, { P: { subtypes: ["A", "B", "C"] } }]),
  );
  const graph = {
    start_node: "a",
    nodes: { a: { node_type: "feature", feature: "OCR", config: { documents_allowed: documentsAllowed } } },
  };

  globalThis.fetch = async () =>
    new Response(JSON.stringify({ valid: true, errors: [], graph }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  const result = await requestContext.run(
    { accessToken: "tok-validate-unsaved", organizationId: "org-1", applicationId: "app-1" },
    () => validateWorkflowGraph(undefined, graph),
  );

  assert.equal(result.config_summarized, true);
  assert.ok(JSON.stringify(result.graph).length < JSON.stringify(graph).length / 4, "config not summarized");
});

test("the spec says features is the trunk and a branch step goes in the branch only", async () => {
  // Staging, 2026-11-04 (customer demo): "ID verification, then liveness with flashing and AML for
  // UAE IDs, otherwise finish" came back with LIVENESS and AML in `features` AND in the UAE branch,
  // so every session ran them and the UAE ran them twice. The builder now asks instead; the
  // description is what lets a model write the right spec the first time.
  const byName = await listTools();
  const { properties } = byName.get("didit_workflow_build_graph").inputSchema;

  assert.match(properties.features.description, /TRUNK: the steps EVERY session runs/);
  assert.match(properties.features.description, /branch's features ONLY, never here too/);
  assert.match(properties.branches.items.properties.features.description, /ONLY these countries take/);
});

test("build_graph refuses a check repeated in the trunk and a branch before any request, with the fix", async () => {
  // The DeepSeek arm's spec for the 2026-11-04 demo prompt: LIVENESS and AML everywhere AND in the UAE branch.
  const { buildWorkflow } = await import("../dist/tools/compliance.js");
  const { requestContext } = await import("../dist/config.js");
  let requested = 0;
  globalThis.fetch = async () => {
    requested += 1;
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  };

  await assert.rejects(
    requestContext.run({ accessToken: "tok-repeat", organizationId: "org-1", applicationId: "app-1" }, () =>
      buildWorkflow({
        features: ["OCR", "LIVENESS", "AML"],
        branches: [{ countries: ["UAE"], features: ["LIVENESS", "AML"] }],
      }),
    ),
    (error) => {
      assert.match(error.message, /LIVENESS, AML are in features .* again in branches\[0\]\.features/);
      assert.match(error.shape.hint, /goes in that branch ONLY/);
      assert.match(error.shape.hint, /do not ask the user/);
      return true;
    },
  );
  assert.equal(requested, 0, "the repeated spec reached the API");
});

test("a second document or a branch registry check is not a repeat and reaches the builder", async () => {
  const { buildWorkflow } = await import("../dist/tools/compliance.js");
  const { requestContext } = await import("../dist/config.js");
  let requested = 0;
  globalThis.fetch = async () => {
    requested += 1;
    return new Response(JSON.stringify({ graph: null, questions: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  await requestContext.run({ accessToken: "tok-repeat-ok", organizationId: "org-1", applicationId: "app-1" }, () =>
    buildWorkflow({
      features: ["OCR", "DATABASE_VALIDATION"],
      branches: [{ countries: ["BRA"], features: ["OCR", "DATABASE_VALIDATION"] }],
    }),
  );
  assert.equal(requested, 1);
});
