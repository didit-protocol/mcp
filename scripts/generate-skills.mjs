#!/usr/bin/env node
/**
 * Writes src/skills-content.ts: the Didit skills this server serves over MCP (the
 * io.modelcontextprotocol/skills extension, src/skills.ts), taken byte for byte from
 * didit-protocol/skills at one pinned commit. That repository is the only source of the text:
 * change a skill there, then move SKILLS_COMMIT here and run `npm run skills:generate`.
 *
 *   node scripts/generate-skills.mjs            regenerate src/skills-content.ts
 *   node scripts/generate-skills.mjs --check    exit 1 when the file differs from what the
 *                                               pinned commit generates (hand edits, drift)
 *   --source <dir>                              read a local clone of didit-protocol/skills
 *                                               (git objects at SKILLS_COMMIT) instead of GitHub
 *
 * GITHUB_TOKEN, when set, is sent to the GitHub API (the repository is public; the token only
 * lifts the anonymous rate limit).
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const SKILLS_REPOSITORY = "didit-protocol/skills";
export const SKILLS_COMMIT = "dcdc82cd596f79e06c1e3cc0d7671d249b7ea291";
/** The plugins whose skills are served. didit-user-management is not: its guidance targets the console. */
export const SKILL_PLUGINS = ["didit", "didit-authentication", "didit-transaction-monitoring"];

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "src/skills-content.ts");

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

/** Pauses in ms before the second and the third try. */
const RETRY_PAUSES = [1000, 3000];

/** The code of a failed fetch: its cause's, or that of a connection error nested in the cause. */
function errorCode(error) {
  const cause = error?.cause;
  return [cause, ...(cause?.errors ?? [])].find((e) => e?.code)?.code ?? error?.name ?? "unknown error";
}

/**
 * The body of `url`. A 5xx answer or a network error, also while the body is read, is tried
 * again; any other answer fails at once. `what` names the request in the error message. A network
 * error is reported by its code only: the text of a fetch error can quote the Authorization header.
 */
async function fetchBytes(url, what, headers) {
  for (let tries = 1; ; tries++) {
    let failure;
    let retryable = true;
    try {
      const res = await fetch(url, { headers });
      if (res.ok) return Buffer.from(await res.arrayBuffer());
      failure = `HTTP ${res.status}`;
      retryable = res.status >= 500 && res.status <= 599;
      res.body?.cancel().catch(() => {}); // frees the connection; nothing reads this body
    } catch (error) {
      failure = `request failed (${errorCode(error)})`;
    }
    if (!retryable) throw new Error(`${what}: ${failure}`);
    if (tries > RETRY_PAUSES.length) throw new Error(`${what}: ${failure} after ${tries} tries`);
    await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSES[tries - 1]));
  }
}

async function github(path) {
  const headers = { "User-Agent": "didit-mcp-server-skills-generator", Accept: "application/vnd.github+json" };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const body = await fetchBytes(`https://api.github.com/repos/${SKILLS_REPOSITORY}/${path}`, `GitHub ${path}`, headers);
  return JSON.parse(new TextDecoder().decode(body)); // unlike toString, drops a byte-order mark
}

/** Every file path at the pinned commit, and a reader for one of them. */
async function sourceAt(sourceDir) {
  if (sourceDir) {
    const git = (...args) => execFileSync("git", ["-C", sourceDir, ...args], { maxBuffer: 64 * 1024 * 1024 });
    const paths = git("ls-tree", "-r", "--name-only", SKILLS_COMMIT).toString("utf8").split("\n").filter(Boolean);
    return { paths, read: async (path) => git("show", `${SKILLS_COMMIT}:${path}`) };
  }
  const tree = await github(`git/trees/${SKILLS_COMMIT}?recursive=1`);
  if (tree.truncated) throw new Error("GitHub returned a truncated tree; use --source <clone>");
  const paths = tree.tree.filter((entry) => entry.type === "blob").map((entry) => entry.path);
  const read = (path) => fetchBytes(`https://raw.githubusercontent.com/${SKILLS_REPOSITORY}/${SKILLS_COMMIT}/${path}`, `raw ${path}`);
  return { paths, read };
}

/**
 * The frontmatter as flat `key: value` lines, which is all the source skills use. Anything else
 * (nesting, lists, block scalars) stops the generator: the server must publish the frontmatter
 * unchanged, and a guess would not be unchanged.
 */
export function parseFrontmatter(text, where) {
  const match = text.match(/^---\n([\s\S]*?)\n---\n/);
  if (!match) throw new Error(`${where}: SKILL.md does not start with YAML frontmatter`);
  const frontmatter = {};
  for (const line of match[1].split("\n")) {
    const kv = line.match(/^([A-Za-z][\w-]*): (.+)$/);
    if (!kv || /^["'|>[{&*!]/.test(kv[2])) throw new Error(`${where}: unsupported frontmatter line ${JSON.stringify(line)}`);
    frontmatter[kv[1]] = kv[2];
  }
  if (!frontmatter.name || !frontmatter.description) throw new Error(`${where}: frontmatter needs name and description`);
  return frontmatter;
}

export async function generate(sourceDir) {
  const { paths, read } = await sourceAt(sourceDir);
  const skills = [];
  for (const plugin of SKILL_PLUGINS) {
    const prefix = `plugins/${plugin}/skills/`;
    const dirs = [...new Set(paths.filter((p) => p.startsWith(prefix) && p.endsWith("/SKILL.md")).map((p) => p.slice(prefix.length, -"/SKILL.md".length)))]
      .filter((dir) => !dir.includes("/"))
      .sort();
    if (dirs.length === 0) throw new Error(`no skills under ${prefix} at ${SKILLS_COMMIT}`);
    for (const dir of dirs) {
      const files = {};
      for (const path of paths.filter((p) => p.startsWith(`${prefix}${dir}/`)).sort()) {
        const bytes = await read(path);
        const text = bytes.toString("utf8");
        if (!Buffer.from(text, "utf8").equals(bytes)) throw new Error(`${path} is not UTF-8 text`);
        files[path.slice(`${prefix}${dir}/`.length)] = text;
      }
      const frontmatter = parseFrontmatter(files["SKILL.md"], `${prefix}${dir}`);
      if (frontmatter.name !== dir) throw new Error(`${prefix}${dir}: name ${frontmatter.name} does not match its directory`);
      if (skills.some((s) => s.name === dir)) throw new Error(`skill name ${dir} appears in two plugins`);
      skills.push({ plugin, name: dir, frontmatter, files });
    }
  }

  return [
    "// GENERATED by scripts/generate-skills.mjs from didit-protocol/skills. Do not edit by hand:",
    "// change the skill in that repository, move SKILLS_COMMIT, and run `npm run skills:generate`.",
    "// `npm run skills:check` (CI) fails when this file differs from what the pinned commit generates.",
    "",
    "export interface SkillSource {",
    "  /** The plugin of didit-protocol/skills the skill comes from. */",
    "  plugin: string;",
    "  name: string;",
    "  /** SKILL.md's YAML frontmatter, every field, unchanged. */",
    "  frontmatter: Record<string, string>;",
    "  /** Path inside the skill directory → exact file text. */",
    "  files: Record<string, string>;",
    "}",
    "",
    `export const SKILLS_SOURCE = { repository: ${JSON.stringify(SKILLS_REPOSITORY)}, commit: ${JSON.stringify(SKILLS_COMMIT)} };`,
    "",
    `export const SKILL_SOURCES: SkillSource[] = ${JSON.stringify(skills, null, 2)};`,
    "",
  ].join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const output = await generate(argValue("--source"));
  if (process.argv.includes("--check")) {
    const current = readFileSync(OUT, "utf8");
    if (current !== output) {
      console.error("src/skills-content.ts differs from didit-protocol/skills at the pinned commit. Run `npm run skills:generate`.");
      process.exit(1);
    }
    console.log(`src/skills-content.ts matches ${SKILLS_REPOSITORY}@${SKILLS_COMMIT.slice(0, 7)}`);
  } else {
    writeFileSync(OUT, output);
    console.log(`wrote src/skills-content.ts from ${SKILLS_REPOSITORY}@${SKILLS_COMMIT.slice(0, 7)}`);
  }
}
