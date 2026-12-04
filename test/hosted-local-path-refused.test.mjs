import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, symlinkSync, rmSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../dist/index.js";
import { validateLocalFile, resolveFileSource } from "../dist/security.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// a `*_path` input names a file on the machine running the MCP server. On the hosted
// server that is Didit's own server, so `//proc/self/root/...` read a server file and
// didit_branding_update uploaded it as a favicon. Hosted calls must refuse every `*_path` input
// before touching the disk; local (stdio) calls keep them, judged on the canonical path.

for (const name of ["DIDIT_ACCESS_TOKEN", "MCP_PERMISSION_MODE", "DIDIT_TOOLSETS", "MCP_DEFAULT_ORG", "MCP_DEFAULT_APP"]) delete process.env[name];

const ORG = "0d6b5c1e-2f3a-4b7c-8d9e-1a2b3c4d5e6f";
const APP = "a1b2c3d4-0000-4000-8000-000000000002";
const SCOPE = { organization_id: ORG, application_id: APP };
const PERSON = {
  token: "hosted.person.token",
  clientId: "hosted-path-test",
  scopes: ["didit:verification", "didit:management", "create:sessions"],
  extra: { sub: "user-1", organization_id: ORG },
};
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

let dir;
let png;
let linkedDir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "mcp-path-"));
  mkdirSync(join(dir, "real"));
  png = join(dir, "real", "logo.png");
  writeFileSync(png, Buffer.from(PNG_BASE64, "base64"));
  linkedDir = join(dir, "linked");
  symlinkSync(join(dir, "real"), linkedDir);
});
after(() => rmSync(dir, { recursive: true, force: true }));

/** Every spelling of a server file the report and the issue name. */
const variants = () => [
  `//proc/self/root${png}`,
  `/proc/self/root${png}`,
  `${dir}/real/../real/logo.png`,
  `${linkedDir}/logo.png`,
  `/${png.split("/").filter(Boolean).map(encodeURIComponent).join("%2F")}`,
  `%2F%2Fproc%2Fself%2Froot${encodeURIComponent(png)}`,
  png, // even a plain, legitimate-looking path: the hosted server has no caller files
];

/** Each tool with a file input, and how to name a path in it. */
const FILE_TOOLS = [
  ["didit_verify_document_ai", (p) => ({ document_path: p })],
  ["didit_verify_id", (p) => ({ front_image_path: p })],
  ["didit_verify_id", (p) => ({ front_image_base64: PNG_BASE64, back_image_path: p })],
  ["didit_verify_poa", (p) => ({ document_image_path: p })],
  ["didit_verify_passive_liveness", (p) => ({ image_path: p })],
  ["didit_verify_face_match", (p) => ({ image_1_path: p, image_2_base64: PNG_BASE64 })],
  ["didit_verify_face_match", (p) => ({ image_1_base64: PNG_BASE64, image_2_path: p })],
  ["didit_verify_face_search", (p) => ({ image_path: p })],
  ["didit_verify_age", (p) => ({ image_path: p })],
  ["didit_branding_update", (p) => ({ image_favicon_path: p })],
  ["didit_branding_update", (p) => ({ image_square_path: p })],
  ["didit_branding_update", (p) => ({ image_rectangular_path: p })],
  ["didit_branding_update", (p) => ({ image_rectangular_dark_path: p })],
  ["didit_lists_entry_upload_face", (p) => ({ list_uuid: "b1b2c3d4-0000-4000-8000-000000000009", image_path: p })],
  // The internal-only travel-rule file input is covered in travel-rule.test.mjs (not published).
];

/** A hosted server whose backend records every request except the auth service's application read. */
async function withHosted(fn) {
  const uploads = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (init.body instanceof FormData) uploads.push(String(url));
    return new Response(JSON.stringify({ uuid: APP, client_secret: "k", request_id: "r-1" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer({ hosted: true });
  await server.connect(serverTransport);
  const onmessage = serverTransport.onmessage?.bind(serverTransport);
  serverTransport.onmessage = (message, extra) => onmessage?.(message, { ...extra, authInfo: PERSON });
  const client = new Client({ name: "hosted-path-test", version: "1.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);
  try {
    return await fn({ uploads, call: (name, args) => client.callTool({ name, arguments: { ...SCOPE, ...args } }) });
  } finally {
    globalThis.fetch = original;
    await client.close();
    await server.close();
  }
}

const textOf = (result) => result.content.map((block) => block.text).join("\n");

test("the hosted server refuses every *_path input of every file tool, and uploads nothing", async () => {
  await withHosted(async ({ uploads, call }) => {
    for (const [name, args] of FILE_TOOLS) {
      for (const path of variants()) {
        const result = await call(name, args(path));
        const text = textOf(result);
        assert.equal(result.isError, true, `${name} ${path}: ${text}`);
        assert.match(text, /not accepted by the hosted MCP server/, `${name} ${path}: ${text}`);
        assert.match(text, /_base64/, `${name}: the refusal names the hosted alternative`);
      }
    }
    assert.deepEqual(uploads, [], "no file content left the hosted server");
  });
});

test("the hosted server still accepts file content as *_base64", async () => {
  await withHosted(async ({ uploads, call }) => {
    const result = await call("didit_branding_update", { image_favicon_base64: PNG_BASE64 });
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(uploads.length, 1);
  });
});

test("a local (stdio) call still reads a real image by absolute path", () => {
  const resolved = resolveFileSource({ path: png }, "image");
  assert.equal(resolved.filename, "logo.png");
  assert.equal(resolved.buffer.toString("base64"), PNG_BASE64);
  // A symlinked directory or `..` resolves to the same file, which is what is read.
  assert.equal(validateLocalFile(`${linkedDir}/logo.png`), realpathSync(png));
  assert.equal(validateLocalFile(`${dir}/real/../real/logo.png`), realpathSync(png));
});

test("a local call judges the restricted prefixes on the canonical path", () => {
  for (const path of ["//proc/self/environ.png", "///etc/passwd.png", "//etc//shadow.png", "/proc//self/root/x.png"]) {
    assert.throws(() => validateLocalFile(path), /restricted system path/, path);
  }
});

test("a symlinked directory into a restricted tree is refused locally", (t) => {
  let shm;
  try {
    shm = mkdtempSync("/dev/shm/mcp-path-");
  } catch {
    t.skip("/dev/shm is not writable here");
    return;
  }
  try {
    writeFileSync(join(shm, "inside.png"), Buffer.from(PNG_BASE64, "base64"));
    const link = join(dir, "to-dev");
    symlinkSync(shm, link);
    assert.throws(() => validateLocalFile(join(link, "inside.png")), /restricted system path/);
  } finally {
    rmSync(shm, { recursive: true, force: true });
  }
});

test("a file outside the image/PDF allow-list is never read, whatever the path", () => {
  for (const path of ["/proc/self/environ", "//proc/self/environ", `${dir}/../../proc/self/environ`]) {
    assert.throws(() => validateLocalFile(path), /restricted system path|unsupported file extension/, path);
  }
});
