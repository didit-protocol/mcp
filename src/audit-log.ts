// One structured line per tools/call, so the log pipeline (stderr → the log store) can answer
// "who ran which tool, against which org, with what outcome" — the MCP server's own
// audit record, complementary to the backend's HTTP audit log (which sees the request
// but not the tool name). Argument VALUES are never logged (PII): only their keys and
// a canonical digest, which is enough to correlate a call with the exact payload.
import { createHash } from "node:crypto";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";

import { apiKeyScopeOf } from "./api-key-connection";

export interface ToolCallMeta {
  tool: string;
  args: Record<string, unknown>;
  authInfo?: AuthInfo;
  hosted: boolean;
  /** Shadow-mode verdict of the permission pre-check (permissions.ts), when it would have denied. */
  permissionCheck?: "would_deny";
  /** The discovery tool the call came through (tools/discovery.ts); `tool` is the tool it ran. */
  via?: string;
}

export interface ToolResultLike {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
}

/** Deterministic JSON: object keys sorted recursively, so key order never changes the digest. */
export function canonicalJson(value: unknown, seen?: WeakSet<object>): string {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "string" || type === "number" || type === "boolean") return JSON.stringify(value) ?? "null";
  if (type !== "object") return "null";

  const obj = value as object;
  if (seen?.has(obj)) return '"[circular]"';
  const nextSeen = seen ?? new WeakSet<object>();
  nextSeen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const len = obj.length;
      if (len === 0) return "[]";
      let out = "[" + canonicalJson(obj[0], nextSeen);
      for (let i = 1; i < len; i++) out += "," + canonicalJson(obj[i], nextSeen);
      return out + "]";
    }

    const record = obj as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length === 0) return "{}";
    if (keys.length > 1) keys.sort();
    let json = "{";
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const v = record[key];
      if (v === undefined) continue;
      if (json.length > 1) json += ",";
      json += JSON.stringify(key) + ":" + canonicalJson(v, nextSeen);
    }
    return json + "}";
  } finally {
    nextSeen.delete(obj);
  }
}

export function argsDigest(args: unknown): string {
  return createHash("sha256").update(canonicalJson(args)).digest("hex").slice(0, 16);
}

/** Our own error format is `Error [code]: …` (see the dispatch catch); recover the code. */
function errorCodeOf(result: ToolResultLike): string | undefined {
  const text = result.content?.find((c) => c.type === "text")?.text ?? "";

  return /^Error \[([a-z_]+)\]/.exec(text)?.[1] ?? "tool_error";
}

/**
 * The field an error names (`Field: workflow_id` in our error text): a schema name, never a value.
 * Without it the log said only `bad_request`, and what callers got wrong could not be read from it.
 */
function errorFieldOf(result: ToolResultLike): string | undefined {
  const text = result.content?.find((c) => c.type === "text")?.text ?? "";

  return /^Field: ([A-Za-z0-9_.[\]-]{1,64})$/m.exec(text)?.[1];
}

function extra(authInfo: AuthInfo | undefined, key: string): string | undefined {
  const value = (authInfo?.extra as Record<string, unknown> | undefined)?.[key];

  return typeof value === "string" ? value : undefined;
}

/**
 * An API key connection (api-key-connection.ts): which key made the call, so it is traceable.
 * A named key by its id; the application's primary key, which has no id, as such. Never the key.
 */
function apiKeyFields(authInfo: AuthInfo | undefined): { credential?: "api_key"; api_key_id?: string; api_key_primary?: true } {
  const key = apiKeyScopeOf(authInfo);
  if (!key) return {};

  return { credential: "api_key", ...(key.keyId ? { api_key_id: key.keyId } : {}), ...(key.primary ? { api_key_primary: true } : {}) };
}

function record(meta: ToolCallMeta, startedAt: number, outcome: "ok" | "error", errorCode?: string, errorField?: string) {
  return {
    time: new Date().toISOString(),
    event: "mcp.tool_call",
    tool: meta.tool,
    outcome,
    ...(errorCode ? { error_code: errorCode } : {}),
    ...(errorField ? { error_field: errorField } : {}),
    duration_ms: Date.now() - startedAt,
    transport: meta.hosted ? "hosted" : "stdio",
    sub: extra(meta.authInfo, "sub"),
    organization_id: extra(meta.authInfo, "organization_id"),
    client_id: meta.authInfo?.clientId,
    ...apiKeyFields(meta.authInfo),
    args_digest: argsDigest(meta.args),
    arg_keys: Object.keys(meta.args).sort(),
    ...(typeof meta.args.confirm === "boolean" ? { confirm: meta.args.confirm } : {}),
    ...(meta.permissionCheck ? { permission_check: meta.permissionCheck } : {}),
    ...(meta.via ? { via: meta.via } : {}),
  };
}

/**
 * stderr on purpose: over stdio, stdout is the JSON-RPC channel. Never throws.
 *
 * The record travels as a JSON string in `message`, with only `level` beside it. The log
 * pipeline stores the `message` of a JSON line as the log line and drops a JSON line that
 * has none, so a bare record never reached the log store. Of the other top-level keys it
 * keeps `level` and discards the ones it does not know, and a top-level `time` in this
 * format makes it log a parse error for every line.
 */
function emit(meta: ToolCallMeta, startedAt: number, outcome: "ok" | "error", errorCode?: string, errorField?: string): void {
  try {
    console.error(JSON.stringify({ level: "info", message: JSON.stringify(record(meta, startedAt, outcome, errorCode, errorField)) }));
  } catch (error) {
    console.error(`[didit-mcp] audit log failed for ${meta.tool}: ${(error as Error).message}`);
  }
}

/** Run one tool dispatch and log its outcome, whether it returned, errored, or threw. */
export async function auditToolCall<T extends ToolResultLike>(meta: ToolCallMeta, run: () => Promise<T>): Promise<T> {
  const startedAt = Date.now();

  try {
    const result = await run();

    emit(meta, startedAt, result.isError ? "error" : "ok", result.isError ? errorCodeOf(result) : undefined, result.isError ? errorFieldOf(result) : undefined);

    return result;
  } catch (error) {
    emit(meta, startedAt, "error", "exception");
    throw error;
  }
}
