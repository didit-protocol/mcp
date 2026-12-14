import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Every marketplace and directory lists Didit under the title "Didit"; the product
// lines go in keywords and descriptions. Directories (mcp.so, Glama, LobeHub) read the
// README heading, npm search reads package.json keywords, and the MCP registry reads
// server.json's title. This file is synced to the public repository, whose own copy it
// replaces, so it must hold in both trees: server.json exists only in the public one.

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (name) => fs.readFileSync(path.join(root, name), "utf8");

test("README heading is the listing title Didit", () => {
  const heading = read("README.md").split(/\r?\n/).find((line) => line.startsWith("# "));
  assert.equal(heading, "# Didit");
});

test("npm id is unchanged and keywords name every product line", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.name, "@didit-protocol/mcp-server");
  const keywords = new Set(pkg.keywords.map((k) => k.toLowerCase()));
  for (const line of [
    "kyc",
    "kyb",
    "aml screening",
    "age verification",
    "phone verification",
    "email verification",
    "transaction monitoring",
    "authentication",
  ]) {
    assert.ok(keywords.has(line), `package.json keywords miss "${line}"`);
  }
});

test("server.json title is Didit where the registry manifest exists", (t) => {
  if (!fs.existsSync(path.join(root, "server.json"))) {
    t.skip("server.json is only in the public repository");
    return;
  }
  assert.equal(JSON.parse(read("server.json")).title, "Didit");
});
