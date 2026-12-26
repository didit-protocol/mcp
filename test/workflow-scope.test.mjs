import { ownerMembershipResponse } from "./helpers/owner-membership.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveWorkflowScope, searchWorkflows } from "../dist/tools/search.js";
import { requestContext } from "../dist/config.js";

const AUTH = "https://apx.didit.me/auth/v2";
const API = "https://verification.didit.me/v3";
const OLD_UUID = "46868985-8bfb-41a6-ad79-23f5f6757abe";

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Route fetches by exact URL path (query stripped); anything unrouted 404s like the backend. */
const stubFetch = (routes) => {
  globalThis.fetch = async (url) => {
    const membership = ownerMembershipResponse(url);
    if (membership) return membership;
    const handler = routes[String(url).split("?")[0]];

    if (!handler) return json({ detail: "Not found." }, 404);

    return typeof handler === "function" ? handler() : json(handler);
  };
};

// Distinct token per test — getOrgAppMap caches the org/app map per access token.
const inContext = (token, fn) => requestContext.run({ accessToken: token }, fn);

const ONE_ORG_TWO_APPS = {
  [`${AUTH}/organizations/me/`]: [{ uuid: "org-1", name: "Org One" }],
  [`${AUTH}/organizations/me/org-1/applications/`]: [
    { uuid: "app-1", name: "App One" },
    { uuid: "app-2", name: "App Two" },
  ],
  [`${API}/organization/org-1/application/app-1/verification-settings/`]: {
    results: [{ uuid: "current-1", workflow_id: "stable-1", workflow_label: "KYC" }],
  },
  [`${API}/organization/org-1/application/app-2/verification-settings/`]: { results: [] },
};

test("cross-app: resolves a version uuid the list endpoint does not surface (bug repro)", async () => {
  stubFetch({
    ...ONE_ORG_TWO_APPS,
    // The superseded version a session still references — only the direct version endpoint has it.
    [`${API}/organization/org-1/application/app-2/verification-settings/${OLD_UUID}/`]: {
      uuid: OLD_UUID,
      workflow_id: "stable-2",
      status: "published",
    },
  });
  const scope = await inContext("tok-1", () => resolveWorkflowScope(OLD_UUID));

  assert.equal(scope.organizationId, "org-1");
  assert.equal(scope.applicationId, "app-2");
  assert.equal(scope.workflow.uuid, OLD_UUID);
});

test("cross-app: list-based resolution keeps working as before (stable workflow_id)", async () => {
  stubFetch(ONE_ORG_TWO_APPS);
  const scope = await inContext("tok-2", () => resolveWorkflowScope("stable-1"));

  assert.equal(scope.organizationId, "org-1");
  assert.equal(scope.applicationId, "app-1");
  assert.equal(scope.workflow.uuid, "current-1");
});

test("scoped: org+app callers resolve via the direct fetch, no discovery calls", async () => {
  stubFetch({
    [`${API}/organization/org-9/application/app-9/verification-settings/wf-9/`]: {
      uuid: "wf-9",
      status: "draft",
    },
  });
  const scope = await inContext("tok-3", () => resolveWorkflowScope("wf-9", "org-9", "app-9"));

  assert.equal(scope.organizationId, "org-9");
  assert.equal(scope.applicationId, "app-9");
  assert.equal(scope.workflow.uuid, "wf-9");
});

test("didit_workflow_search: finds a hidden version uuid via the direct probe", async () => {
  stubFetch({
    ...ONE_ORG_TWO_APPS,
    [`${API}/organization/org-1/application/app-2/verification-settings/${OLD_UUID}/`]: {
      uuid: OLD_UUID,
      workflow_id: "stable-2",
      status: "published",
    },
  });
  const res = await inContext("tok-5", () => searchWorkflows({ workflow_id: OLD_UUID }));

  assert.equal(res.total_matched, 1);
  assert.equal(res.results[0].uuid, OLD_UUID);
  assert.equal(res.results[0].application_id, "app-2");
  assert.equal(res.unlistable_orgs, 0);
});

test("not-found error discloses apps/orgs that could not be scanned", async () => {
  stubFetch({
    [`${AUTH}/organizations/me/`]: [
      { uuid: "org-1", name: "Org One" },
      { uuid: "org-2", name: "Org Two" },
    ],
    [`${AUTH}/organizations/me/org-1/applications/`]: [{ uuid: "app-1", name: "App One" }],
    [`${AUTH}/organizations/me/org-2/applications/`]: () => json({ detail: "Forbidden." }, 403),
    [`${API}/organization/org-1/application/app-1/verification-settings/`]: () =>
      json({ detail: "Server error." }, 500),
  });
  const err = await inContext("tok-4", () => resolveWorkflowScope("missing-wf")).then(
    () => null,
    (e) => e,
  );

  assert.ok(err, "expected resolveWorkflowScope to throw");
  assert.match(err.message, /was not found in any of your applications/);
  assert.match(err.message, /1 application\(s\) returned errors/);
  assert.match(err.message, /1 organization\(s\) could not be listed/);
});

// No list shows a draft, so an id that no list has is asked of every application, and each organization
// can keep it in its own logs. The endpoint only knows uuids: anything else is what the model typed.
const DRAFT = { uuid: OLD_UUID, workflow_id: "stable-2", workflow_label: "Draft", status: "draft" };
const TWO_ORGS = {
  [`${AUTH}/organizations/me/`]: [{ uuid: "org-1", name: "Org One" }, { uuid: "org-2", name: "Org Two" }],
  [`${AUTH}/organizations/me/org-1/applications/`]: [{ uuid: "app-1", name: "App One" }],
  [`${AUTH}/organizations/me/org-2/applications/`]: [{ uuid: "app-2", name: "App Two" }],
  [`${API}/organization/org-1/application/app-1/verification-settings/`]: { results: [{ uuid: "current-1", workflow_id: "stable-1", workflow_label: "KYC" }] },
  [`${API}/organization/org-2/application/app-2/verification-settings/`]: { results: [] },
  [`${API}/organization/org-2/application/app-2/verification-settings/${OLD_UUID}/`]: DRAFT,
};
const recorded = (routes) => {
  stubFetch(routes);
  const inner = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, init) => {
    asked.push(`${decodeURIComponent(String(url))} ${init?.body ?? ""}`);

    return inner(url, init);
  };

  return asked;
};

test("a text that is no uuid is never sent to find a workflow", async () => {
  for (const [i, typed] of ["Jane Doe", "jane.doe@example.com", "X1234567"].entries()) {
    const asked = recorded(TWO_ORGS);
    const found = await inContext(`tok-typed-${i}`, () => searchWorkflows({ workflow_id: typed }));
    await assert.rejects(inContext(`tok-typed-${i}`, () => resolveWorkflowScope(typed)), /No workflow is labelled/);

    assert.deepEqual(found.results, []);
    assert.ok(asked.length > 0);
    assert.deepEqual(asked.filter((sent) => sent.includes(typed)), []);
  }
});

test("a draft is still found by its uuid alone, spaces around it included", async () => {
  for (const [i, id] of [OLD_UUID, ` ${OLD_UUID} `].entries()) {
    stubFetch(TWO_ORGS);
    const scope = await inContext(`tok-draft-${i}`, () => resolveWorkflowScope(id));

    assert.deepEqual([scope.organizationId, scope.workflow.uuid], ["org-2", OLD_UUID]);
  }
});

test("a blank id picks no workflow, whatever the labels are", async () => {
  const unnamed = { results: [{ ...DRAFT, workflow_label: "" }] };
  for (const [i, blank] of ["", "   ", undefined, null].entries()) {
    const asked = recorded({ ...TWO_ORGS, [`${API}/organization/org-2/application/app-2/verification-settings/`]: unnamed });
    await assert.rejects(inContext(`tok-blank-${i}`, () => resolveWorkflowScope(blank)), (e) => e.shape?.field === "workflow_id");

    assert.deepEqual(asked, []);
  }
});

test("a label matches in its own script only", async () => {
  const labelled = (workflow_label) => ({ ...TWO_ORGS, [`${API}/organization/org-2/application/app-2/verification-settings/`]: { results: [{ ...DRAFT, workflow_label }] } });

  stubFetch(labelled("本人確認"));
  assert.equal((await inContext("tok-script-1", () => resolveWorkflowScope("本人確認"))).workflow.uuid, OLD_UUID);
  for (const [i, [label, typed]] of [["本人確認", "年齢確認"], ["本人確認", "---"], ["", "---"], ["本人確認 KYC2", "年齢確認 KYC2"]].entries()) {
    stubFetch(labelled(label));
    await assert.rejects(inContext(`tok-script-miss-${i}`, () => resolveWorkflowScope(typed)), /No workflow is labelled/);
  }
});
