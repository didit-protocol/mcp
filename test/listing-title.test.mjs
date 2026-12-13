// Every marketplace and directory listing for Didit is titled exactly "Didit".
// Install identifiers stay unchanged so existing installs and registry URLs keep working.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));

test('the MCP Registry entry is titled "Didit" and keeps its name', () => {
  const server = read('server.json');
  assert.equal(server.title, 'Didit');
  assert.equal(server.name, 'me.didit/mcp');
  assert.ok(server.description.length <= 100, 'registry descriptions are limited to 100 characters');
});

test('plugin display names are "Didit" and install ids are unchanged', () => {
  assert.equal(read('.cursor-plugin/plugin.json').displayName, 'Didit');
  assert.equal(read('.antigravity-plugin/plugin.json').displayName, 'Didit');
  assert.equal(read('.cursor-plugin/plugin.json').name, 'didit-mcp');
  assert.equal(read('.antigravity-plugin/plugin.json').name, 'didit');
  assert.equal(read('.plugin/plugin.json').name, 'didit-mcp');
  assert.equal(read('gemini-extension.json').name, 'didit-mcp');
});

test('no manifest still uses an old listing title', () => {
  for (const path of ['server.json', '.plugin/plugin.json', '.cursor-plugin/plugin.json',
    '.antigravity-plugin/plugin.json', 'gemini-extension.json']) {
    assert.doesNotMatch(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'), /Didit MCP Server/, path);
  }
});
