import { test } from "node:test";
import assert from "node:assert/strict";
import { getWorkflowGraph } from "../dist/tools/workflow-graph.js";
import { APP, backend, ORG, person } from "./helpers/console-call.mjs";

/**
 * `aml_field_sources: {}` is the default, and it means "screen the ID document's data". Read bare, it
 * was explained to customers as "AML does not use the name", in Spanish and in Russian, and one of
 * them published a Document AI step they did not need (prod 21/23-dec).
 */

const aml = (config) => ({ node_type: "feature", feature: "AML", config });
const read = (t, nodes, includeConfig = false) => {
  backend(t, ({ path }) =>
    path.endsWith("/workflow-graph/")
      ? { graph: { start_node: "ocr", nodes }, status: "published" }
      : { uuid: "wf", status: "published", response_attributes: null },
  );

  return person(() => getWorkflowGraph("wf", { organization_id: ORG, application_id: APP }, includeConfig));
};

for (const [label, config] of [["empty", { aml_field_sources: {} }], ["null", { aml_field_sources: null }], ["absent", {}]]) {
  test(`an AML step with ${label} field sources says where its data comes from`, async (t) => {
    const { aml_inputs } = await read(t, { ocr: { feature: "OCR" }, screen: aml(config) });

    assert.deepEqual(aml_inputs.default_sources, ["screen"]);
    assert.match(aml_inputs.semantics, /name/);
    assert.match(aml_inputs.semantics, /not a missing setting/);
  });
}

test("the full-config read says it too", async (t) => {
  const { aml_inputs } = await read(t, { screen: aml({ aml_field_sources: {} }) }, true);

  assert.deepEqual(aml_inputs.default_sources, ["screen"]);
});

test("a step that maps its own sources, and a workflow without AML, carry no note", async (t) => {
  const mapped = aml({ aml_field_sources: { full_name: { source: "document_ai", key: "holder" } } });

  assert.equal("aml_inputs" in (await read(t, { screen: mapped })), false);
});

test("a workflow without AML carries no note", async (t) => {
  assert.equal("aml_inputs" in (await read(t, { ocr: { feature: "OCR" } })), false);
});

test("the note tells a person step from a company step and claims no source was used", async (t) => {
  const { aml_inputs } = await read(t, { screen: aml({ aml_entity_type: "company" }) });

  assert.match(aml_inputs.semantics, /aml_entity_type/);
  assert.match(aml_inputs.semantics, /whichever of these the workflow has/);
  assert.doesNotMatch(aml_inputs.semantics, /in a business workflow, the company/);
});

test("the note comes before the graph, which a client may cut from the end", async (t) => {
  for (const includeConfig of [false, true]) {
    const text = JSON.stringify(await read(t, { screen: aml({}) }, includeConfig));

    assert.ok(text.indexOf('"aml_inputs"') < text.indexOf('"graph"'));
  }
});
