import { test } from "node:test";
import assert from "node:assert/strict";
import { APP, backend, call, OA, ORG } from "./helpers/console-call.mjs";

/**
 * A workflow's settings carry its whole document allow-list (about 500 KB for a large one), so the
 * answer to one changed switch was cut by the client before the switch could be read (prod 21-dec).
 */

const ID = "3a1f0c2e-5b6d-4e7f-8a9b-0c1d2e3f4a5b";
const documents_allowed = Object.fromEntries(
  Array.from({ length: 220 }, (_, index) => [`C${index}`, { PASSPORT: { enabled: true, subtypes: Array(40).fill("ORDINARY") } }]),
);
const STORED = {
  uuid: ID,
  workflow_id: ID,
  workflow_label: "KYC",
  status: "published",
  is_desktop_allowed: false,
  features: [
    { feature: "OCR", config: { documents_allowed, expiration_date_not_detected_action: "DECLINE" } },
    { feature: "LIVENESS", config: {} },
  ],
};
const size = (value) => JSON.stringify(value).length;

function assertReadable(workflow) {
  assert.ok(size(workflow) < 5_000, `${size(workflow)} characters`);
  assert.equal(workflow.is_desktop_allowed, false);
  assert.deepEqual(workflow.features.map(({ feature }) => feature), ["OCR", "LIVENESS"]);
  assert.equal(workflow.features[0].config.expiration_date_not_detected_action, "DECLINE");
  assert.equal(workflow.features[0].config.documents_allowed._omitted, true);
}

test("updating a workflow answers with its settings, not its allow-lists", async (t) => {
  const calls = backend(t, () => STORED);

  assert.ok(size(STORED) > 80_000);
  assertReadable(await call("didit_workflow_update", { workflow_id: ID, is_desktop_allowed: false }));
  assert.deepEqual(calls.at(-1).body, { is_desktop_allowed: false, status: "published" });
});

test("finding a workflow by id answers with its settings, not its allow-lists", async (t) => {
  backend(t, ({ path }) => {
    if (path.endsWith("/organizations/me/")) return { body: [{ uuid: ORG, name: "Org" }] };
    if (path.endsWith("/applications/")) return { body: [{ uuid: APP, name: "App" }] };

    return path === `${OA}/verification-settings/${ID}/` ? STORED : { results: [] };
  });
  const found = await call("didit_workflow_search", { workflow_id: ID });

  assertReadable(found.results[0]);
});

test("a found workflow without a version uuid is still answered", async (t) => {
  const { uuid, ...stable } = STORED;

  backend(t, ({ path }) => {
    if (path.endsWith("/organizations/me/")) return { body: [{ uuid: ORG, name: "Org" }] };
    if (path.endsWith("/applications/")) return { body: [{ uuid: APP, name: "App" }] };

    return path === `${OA}/verification-settings/${uuid}/` ? stable : { results: [] };
  });
  const found = await call("didit_workflow_search", { workflow_id: uuid });

  assert.equal(found.results[0].workflow_id, ID);
});
