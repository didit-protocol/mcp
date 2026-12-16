/**
 * Skills over MCP (the io.modelcontextprotocol/skills extension): the Didit skills of
 * didit-protocol/skills, generated into skills-content.ts at a pinned commit, listed with
 * `skills/list`, looked up with `skills/get` and read with `resources/read` (skill:// URIs).
 *
 * A skill is instructions, never a permission: every tool it mentions is still listed, gated and
 * refused exactly as it is without the skill (OAuth scopes, live role checks, `confirm: true`).
 *
 * What an endpoint serves (servedSkills):
 *   - only a skill whose every Didit tool the endpoint offers, so a skill never sends the model to
 *     a tool the connection cannot reach. A tool the hosted server never offers (the local-only
 *     ones) may be named only to say so ("`didit_org_top_up` is local server only");
 *   - on `claude` (the Claude directory, /mcp/claude), never a skill that tells the model to create
 *     a `travel_rule` transaction: the directory accepts crypto functionality read-only;
 *   - on `chatgpt`, nothing: that catalog is a reviewed allow-list served exactly as defined.
 * A connection that asks for `?skills=none` (or `X-MCP-Skills: none`) gets no skills and no
 * extension: the Didit plugin connects that way, because it ships the same skills itself.
 */
import { createHash } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import type { CatalogProfile } from "./chatgpt-app";
import { SKILL_SOURCES, type SkillSource } from "./skills-content";

export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";
const SKILL_SCHEME = "skill://";
const SKILL_MIME = "text/markdown";
const CACHE = { ttlMs: 60_000, cacheScope: "private" as const };

/** `didit_<name>` as a tool name; `didit_*` and other wildcards are not references. */
const TOOL_REFERENCE = /\bdidit_[a-z0-9]+(?:_[a-z0-9]+)*\b/g;
/**
 * Text that creates a Travel Rule transfer: the `travel_rule` transaction category (in backticks,
 * the way the skills write a value to send) or its `travel_rule_details` payload.
 */
const TRAVEL_RULE_WRITE = /`travel_rule`|\btravel_rule_details\b/;

export interface SkillFile {
  uri: string;
  digest: string;
  size: number;
}

export interface SkillEntry {
  uri: string;
  frontmatter: Record<string, string>;
  resources: SkillFile[];
}

interface PreparedSkill {
  source: SkillSource;
  entry: SkillEntry;
  /** URI → file text, for resources/read. */
  texts: Map<string, string>;
  /** Every `didit_*` tool any of its files names. */
  tools: ReadonlySet<string>;
  writesTravelRule: boolean;
}

function prepare(source: SkillSource): PreparedSkill {
  const texts = new Map<string, string>();
  const resources: SkillFile[] = [];
  const tools = new Set<string>();
  let writesTravelRule = false;
  // SKILL.md first, then the supporting files in path order.
  const paths = Object.keys(source.files).sort((a, b) => (a === "SKILL.md" ? -1 : b === "SKILL.md" ? 1 : a.localeCompare(b)));
  for (const path of paths) {
    const text = source.files[path];
    const bytes = Buffer.from(text, "utf8");
    const uri = `${SKILL_SCHEME}${source.name}/${path}`;
    texts.set(uri, text);
    // The manifest is computed from the exact bytes resources/read serves.
    resources.push({ uri, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, size: bytes.length });
    for (const match of text.matchAll(TOOL_REFERENCE)) tools.add(match[0]);
    writesTravelRule ||= TRAVEL_RULE_WRITE.test(text);
  }

  return {
    source,
    entry: { uri: `${SKILL_SCHEME}${source.name}/SKILL.md`, frontmatter: { ...source.frontmatter }, resources },
    texts,
    tools,
    writesTravelRule,
  };
}

const PREPARED: PreparedSkill[] = SKILL_SOURCES.map(prepare);

/** Every generated skill and the tools it names (for tests and the docs). */
export function skillCatalog(): Array<{ name: string; plugin: string; tools: string[]; writesTravelRule: boolean }> {
  return PREPARED.map((s) => ({ name: s.source.name, plugin: s.source.plugin, tools: [...s.tools].sort(), writesTravelRule: s.writesTravelRule }));
}

export interface EndpointTools {
  /** Every tool name this server defines anywhere: a `didit_*` word that is none of them is not a tool. */
  known: ReadonlySet<string>;
  /** Every tool this endpoint offers the connection, listed or one discovery call away. */
  offered: ReadonlySet<string>;
  /** Tools a skill may name without them being offered: the local-only ones, named to say so. */
  localOnly: ReadonlySet<string>;
}

/** The tools a skill names that this endpoint does not offer (empty: the skill can be served). */
export function unofferedTools(skill: { tools: Iterable<string> }, tools: EndpointTools): string[] {
  return [...skill.tools].filter((tool) => tools.known.has(tool) && !tools.offered.has(tool) && !tools.localOnly.has(tool));
}

/** The skills an endpoint serves. Empty means the extension is not announced. */
export function servedSkills(profile: CatalogProfile, tools: EndpointTools): PreparedSkill[] {
  if (profile === "chatgpt") return [];

  return PREPARED.filter(
    (skill) => unofferedTools(skill, tools).length === 0 && !(profile === "claude" && skill.writesTravelRule),
  );
}

function first(value: unknown): string | undefined {
  return Array.isArray(value) ? first(value[0]) : typeof value === "string" ? value : undefined;
}

/** False when the connection opted out: `?skills=none` on the server URL, or `X-MCP-Skills: none`. */
export function skillsWanted(query: Record<string, unknown>, headers: IncomingHttpHeaders): boolean {
  const value = (first(query.skills) ?? first(headers["x-mcp-skills"]))?.trim().toLowerCase();

  return !(value && ["none", "off", "false", "0"].includes(value));
}

const SkillsListRequest = z.object({
  method: z.literal("skills/list"),
  params: z.object({ cursor: z.string().optional() }).passthrough().optional(),
});
const SkillsGetRequest = z.object({
  method: z.literal("skills/get"),
  params: z.object({ uri: z.string() }).passthrough(),
});

/**
 * skills/list and skills/get on this server. The caller declares `resources` and the extension in
 * the capabilities, and routes resources/read for skill:// URIs to `readSkillFile`.
 */
export function registerSkillHandlers(server: Server, skills: readonly PreparedSkill[]): void {
  const byUri = new Map(skills.map((skill) => [skill.entry.uri, skill]));
  // One page: 19 entries is far below any size worth paginating, and an entry is never split.
  server.setRequestHandler(SkillsListRequest as never, async () => ({ skills: skills.map((s) => s.entry), ...CACHE }) as never);
  server.setRequestHandler(SkillsGetRequest as never, (async (request: z.infer<typeof SkillsGetRequest>) => {
    const skill = byUri.get(request.params.uri);
    if (!skill) throw new McpError(ErrorCode.InvalidParams, `Unknown skill: ${request.params.uri}`);

    return { skill: skill.entry, ...CACHE };
  }) as never);
}

/** The resources/read result for a skill file this endpoint serves; undefined for any other URI. */
export function readSkillFile(skills: readonly PreparedSkill[], uri: string): Record<string, unknown> | undefined {
  if (!uri.startsWith(SKILL_SCHEME)) return undefined;
  for (const skill of skills) {
    const text = skill.texts.get(uri);
    if (text !== undefined) return { contents: [{ uri, mimeType: SKILL_MIME, text }], ...CACHE };
  }

  return undefined;
}
