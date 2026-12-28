import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../dist/index.js";
import { apiKeyAuthInfo } from "../../dist/api-key-connection.js";
import { parseSelection } from "../../dist/toolsets.js";
import { createDiditWakeshift } from "../../dist/wakeshift.js";
import { createTestClient } from "@wakeshift/sdk/testing";

const person = { token: "catalog-fixture", clientId: "test", scopes: ["didit:management"], extra: { is_privileged: true } };
const key = apiKeyAuthInfo("catalog-fixture", { sub: "app", organization_id: "org", api_key: { scopes: null } });
export const catalogs = [
  ["local", {}],
  ["privileged payments", { hosted: true, moneyTools: true, wakeshift: createDiditWakeshift(createTestClient({ app: "Didit" })).hooks }, person],
  ["API key", { hosted: true, apiKey: true }, key],
  ["Claude", { hosted: true, profile: "claude" }, person],
  ["ChatGPT", { hosted: true, profile: "chatgpt" }, person],
  ["discovery", { hosted: true, selection: parseSelection("core") }, person],
];

export async function withCatalog(options, authInfo, run) {
  const [outgoing, incoming] = InMemoryTransport.createLinkedPair();
  const server = createServer(options);
  const client = new Client({ name: "contract-test", version: "1" });
  try {
    await server.connect(incoming);
    const receive = incoming.onmessage.bind(incoming);
    incoming.onmessage = (message, extra) => receive(message, { ...extra, authInfo });
    await client.connect(outgoing);
    return await run((await client.listTools()).tools, client);
  } finally {
    await client.close();
    await server.close();
  }
}
