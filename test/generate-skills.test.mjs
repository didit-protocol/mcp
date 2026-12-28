/** The skills generator survives a short GitHub outage: both of its loaders retry, within limits. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { SKILL_PLUGINS, SKILLS_COMMIT, generate } from "../scripts/generate-skills.mjs";

const skillPath = (plugin) => `plugins/${plugin}/skills/${plugin}-skill/SKILL.md`;
const skillText = (plugin) => `---\nname: ${plugin}-skill\ndescription: A skill.\n---\nBody of ${plugin}\n`;

const TREE_PATH = `git/trees/${SKILLS_COMMIT}?recursive=1`;
const FILE_PATH = skillPath(SKILL_PLUGINS[0]);

/** The two loaders: the request each test breaks, and how its error message starts. */
const LOADERS = [
  { host: "api.github.com", path: TREE_PATH, what: `GitHub ${TREE_PATH}` },
  { host: "raw.githubusercontent.com", path: FILE_PATH, what: `raw ${FILE_PATH}` },
];

function healthy(url) {
  if (url.endsWith(`/${TREE_PATH}`)) {
    return Response.json({ truncated: false, tree: SKILL_PLUGINS.map((plugin) => ({ type: "blob", path: skillPath(plugin) })) });
  }
  const plugin = SKILL_PLUGINS.find((name) => url.endsWith(`/${skillPath(name)}`));
  assert.ok(plugin, `unexpected request ${url}`);
  return new Response(skillText(plugin));
}

const status = (code) => () => new Response("unavailable", { status: code });
const networkError = () => {
  throw new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
};
const cutBody = () =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("---\nname"));
        controller.error(new TypeError("terminated", { cause: Object.assign(new Error("closed"), { code: "UND_ERR_SOCKET" }) }));
      },
    }),
  );

/** GitHub where the loader's request gets `failures` first, one per try. No pause really waits. */
function fakeGitHub(t, { host, path }, failures) {
  const seen = { tries: 0, pauses: [] };
  t.mock.method(globalThis, "fetch", async (url) => {
    if (new URL(url).host !== host || !url.endsWith(`/${path}`)) return healthy(url);
    const failure = failures[seen.tries++];
    return failure ? failure() : healthy(url);
  });
  t.mock.method(globalThis, "setTimeout", (resolve, ms) => {
    seen.pauses.push(ms);
    queueMicrotask(resolve);
  });
  return seen;
}

for (const loader of LOADERS) {
  for (const [name, failure] of [["HTTP 503", status(503)], ["a network error", networkError], ["a body cut midway", cutBody]]) {
    test(`${loader.host}: ${name}, then 200, gives the file`, async (t) => {
      const seen = fakeGitHub(t, loader, [failure]);
      const output = await generate();
      for (const plugin of SKILL_PLUGINS) assert.ok(output.includes(JSON.stringify(skillText(plugin))));
      assert.deepEqual(seen, { tries: 2, pauses: [1000] });
    });
  }

  test(`${loader.host}: three times 503 fails, and names the path and the tries`, async (t) => {
    const seen = fakeGitHub(t, loader, Array(4).fill(status(503)));
    await assert.rejects(generate(), { message: `${loader.what}: HTTP 503 after 3 tries` });
    assert.deepEqual(seen, { tries: 3, pauses: [1000, 3000] });
  });

  // Response refuses a status over 599, which a server can still send.
  const http600 = () => Object.defineProperty(status(400)(), "status", { value: 600 });
  test(`${loader.host}: HTTP 600 is not a 5xx answer and fails after one try`, async (t) => {
    const seen = fakeGitHub(t, loader, [http600]);
    await assert.rejects(generate(), { message: `${loader.what}: HTTP 600` });
    assert.deepEqual(seen, { tries: 1, pauses: [] });
  });

  test(`${loader.host}: the body of every unsuccessful answer is cancelled`, async (t) => {
    let cancelled = 0;
    const open = (code) => () => new Response(new ReadableStream({ cancel: () => void cancelled++ }), { status: code });
    fakeGitHub(t, loader, [open(503), open(503), open(404)]);
    await assert.rejects(generate(), { message: `${loader.what}: HTTP 404` });
    assert.equal(cancelled, 3);
  });

  for (const code of [401, 403, 404, 429]) {
    test(`${loader.host}: HTTP ${code} fails after one try`, async (t) => {
      const seen = fakeGitHub(t, loader, [status(code)]);
      await assert.rejects(generate(), { message: `${loader.what}: HTTP ${code}` });
      assert.deepEqual(seen, { tries: 1, pauses: [] });
    });
  }
}

test("a network failure is reported by its code, never by the text of the fetch error", async (t) => {
  const quotesHeader = () => {
    throw new TypeError('"Bearer not-a-real-token" is an invalid header value.');
  };
  fakeGitHub(t, LOADERS[0], Array(3).fill(quotesHeader));
  await assert.rejects(generate(), (error) => {
    assert.equal(error.message, `${LOADERS[0].what}: request failed (TypeError) after 3 tries`);
    assert.equal(error.cause, undefined);
    return true;
  });

  t.mock.restoreAll();
  fakeGitHub(t, LOADERS[1], Array(3).fill(networkError));
  await assert.rejects(generate(), { message: `${LOADERS[1].what}: request failed (ECONNRESET) after 3 tries` });
});

test("a rejection without an error, and a nested connection error, are both reported", async (t) => {
  const nested = new AggregateError([new Error("no code"), Object.assign(new Error("refused"), { code: "ECONNREFUSED" })]);
  for (const [rejection, reported] of [[null, "unknown error"], [new TypeError("fetch failed", { cause: nested }), "ECONNREFUSED"]]) {
    fakeGitHub(t, LOADERS[0], Array(3).fill(() => Promise.reject(rejection)));
    await assert.rejects(generate(), { message: `${LOADERS[0].what}: request failed (${reported}) after 3 tries` });
    t.mock.restoreAll();
  }
});

test("a byte-order mark before the JSON is accepted", async (t) => {
  const withMark = async () => new Response(`\uFEFF${await healthy(`/${TREE_PATH}`).text()}`);
  fakeGitHub(t, LOADERS[0], [withMark]);
  assert.ok((await generate()).includes(JSON.stringify(skillText(SKILL_PLUGINS[0]))));
});
