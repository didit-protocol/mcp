/**
 * One line for a request to a hosted MCP endpoint that was refused, or that never got an answer.
 *
 * Which requests: the MCP transport endpoints (`/mcp`, `/mcp/chatgpt`, `/mcp/payments`) — everything a
 * connector sends, including a body the JSON parser rejected before any route ran (400/413/415) and a
 * request that arrived and was then dropped, or hung, without an answer. Not covered: the discovery
 * documents, the PDF and signature download links, and the investigator engine; none of those is part
 * of a connector session.
 *
 * Why: the hosted endpoint refuses a connection with 401 (no credential), 401 (a credential the auth
 * service did not accept), 403 (an API key on a profile endpoint), 405 (a reachability probe with GET),
 * 406 (an Accept header the transport cannot answer) or 503 (the auth service did not answer). Until
 * now every one of those was answered silently, so a report like "the Claude connector says it could
 * not verify the server" left nothing behind on this side: an auth service refusing every credential
 * and Anthropic's egress never arriving produced the same, empty log — and so did a request that
 * arrived and was cut off before the answer, which is what a 502 at the connector usually is. The line
 * says which, and how long the request was open, so the next report is one query instead of a
 * reconstruction (the same reason the console logs refused authorizations).
 *
 * Why the reason and the status are in the message text: the log pipeline keeps a line's
 * `message` as the line body and only the fields the logging contract reserves, so a reason that
 * travelled as a field reached the store as `hosted request refused` alone - about 1,500 identical
 * lines an hour, and a filter for `401` inside them matched none. `countableLine` is the fixed shape.
 *
 * What it never says: the credential. Only which header carried one, and the reason — never a token,
 * an API key or a prefix of either. Deliberately not sampled: the arrival time is the evidence, and a
 * sample would drop exactly the request someone is asking about.
 */
import type { Request, Response } from "express";

import { UnsupportedCredentialError } from "./accepted-credentials";
import { AuthServiceUnavailableError } from "./auth-unavailable";

/** Which request header carried the caller's credential, as it arrived (before any rewrite). */
export type CredentialHeader = "none" | "authorization" | "x-api-key" | "both";

/** Bounded, server-defined: never derived from a credential or from a free-form upstream message. */
export type RefusalReason =
  | "missing_credential"
  | "credential_refused"
  // The auth service calls the token active, and this server does not accept the kind of credential it
  // is (accepted-credentials.ts): 401 like an expired token, but a different cause and a different fix.
  | "unsupported_credential"
  | "forbidden"
  | "unsupported_method"
  | "not_acceptable"
  | "bad_request"
  // The auth service did not answer token verification (auth-unavailable.ts): 503, retryable, and
  // countable apart from this server's own faults.
  | "auth_unavailable"
  | "server_error";

/** Why a request got no answer: the connection ended before the response did. */
export type NoAnswerReason = "client_closed";

interface Caller {
  credential: CredentialHeader;
  client: string;
  forwarded?: string;
  /** Why the auth path refused it, when the HTTP status alone cannot say (noteRefusalReason). */
  reason?: RefusalReason;
}

const callers = new WeakMap<Request, Caller>();

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** `python-httpx/0.27.0` → `python-httpx`: the program, not the build, and never a URL or a token. */
export function clientOf(userAgent: unknown): string {
  const first = text(userAgent).split(/\s+/)[0] ?? "";
  const program = first.split("/")[0].replace(/[^A-Za-z0-9._-]/g, "");

  return (program || "unknown").slice(0, 32);
}

/**
 * The address the balancer accepted the connection from: the LAST `X-Forwarded-For` entry.
 *
 * `mcp.didit.me` sits behind the shared `didit-public` ALB, which appends the address it saw to the
 * end of the header. Every earlier entry is whatever the caller chose to declare, so taking the first
 * one would let anyone claim to be Anthropic's egress. A request that reaches the task without the
 * balancer can still write the whole header: the line says what arrived, not a verified identity.
 */
export function forwardedOf(req: Request): string | undefined {
  const hops = text(req.headers["x-forwarded-for"])
    .split(",")
    .map((hop) => hop.trim())
    .filter(Boolean);
  const seen = hops[hops.length - 1];

  return seen && seen.length <= 45 ? seen : undefined;
}

/** Remember what arrived, before the x-api-key door rewrites it into an Authorization header. */
export function noteRequestCredentials(req: Request): void {
  const authorization = Boolean(req.headers.authorization);
  const apiKey = Boolean(text(req.headers["x-api-key"]).trim());
  const credential: CredentialHeader =
    authorization && apiKey ? "both" : authorization ? "authorization" : apiKey ? "x-api-key" : "none";

  callers.set(req, { credential, client: clientOf(req.headers["user-agent"]), forwarded: forwardedOf(req) });
}

/** The reason a response of this status was a refusal, in the server's own words. */
export function refusalReasonOf(status: number, credential: CredentialHeader): RefusalReason | undefined {
  if (status === 401) return credential === "none" ? "missing_credential" : "credential_refused";
  // Today only the API-key-on-a-profile-endpoint gate answers 403 (http.ts keyOnlyOnFullProfile).
  if (status === 403) return "forbidden";
  if (status === 405) return "unsupported_method";
  // The transport's own Accept check: a client that does not accept both JSON and an event stream.
  if (status === 406) return "not_acceptable";
  if (status === 400 || status === 413 || status === 415) return "bad_request";
  if (status >= 500) return "server_error";

  return undefined;
}

/**
 * Note why the auth path refused this request, when its status cannot say it. The bearer middleware
 * answers a 401 for a token the auth service refuses (expired, revoked) and for a token it calls
 * active but whose kind this server does not accept (accepted-credentials.ts); the line says which,
 * because the fix differs - sign in again, or connect with a credential this server takes.
 */
export function noteRefusalReason(req: Request, error: unknown): void {
  const caller = callers.get(req);

  if (!caller) return;
  if (error instanceof UnsupportedCredentialError) caller.reason = "unsupported_credential";
  else if (error instanceof AuthServiceUnavailableError) caller.reason = "auth_unavailable";
}

/**
 * The body the log store keeps: `<prefix>: <reason> status=<status> credential=<kind>`.
 *
 * The reason, the status and the kind of header are IN the text on purpose. The pipeline stores a
 * line's `message` as the line body and keeps only the fields the logging contract reserves, so a
 * reason that travelled as a field arrived in the store as `hosted request refused` alone: about
 * 1,500 such lines an hour in production, every one of them identical, and a filter for `401`
 * inside them matched none. Nothing free-form reaches the text: the reason is one of
 * the closed lists above, and the credential is the name of the header, never its value.
 */
export function countableLine(
  prefix: "hosted request refused" | "hosted request not answered",
  reason: RefusalReason | NoAnswerReason,
  status: number,
  credential: CredentialHeader,
): string {
  return `${prefix}: ${reason} status=${status} credential=${credential}`;
}

/**
 * Watch one request on a hosted endpoint and log how it ended. Mounted before the body parser, so a
 * body it rejects is logged too; the caller has already noted the credentials (`noteRequestCredentials`).
 *
 * `finish` covers every answered request. `close` without `finish` is the case a 502 leaves behind: the
 * request reached this task and the connection ended before an answer — the client gave up, or the
 * balancer's timeout did — which is otherwise indistinguishable from a request that never arrived.
 */
export function watchHostedRequest(req: Request, res: Response, path: string): void {
  const startedAt = Date.now();
  let logged = false;
  const logStatus = () => {
    if (logged) return;
    logged = true;
    logRefusedHostedRequest(req, path, res.statusCode, Date.now() - startedAt);
  };
  const logNoAnswer = () => {
    if (logged) return;
    logged = true;
    logUnansweredHostedRequest(req, path, res, Date.now() - startedAt);
  };

  res.on("finish", logStatus);
  res.on("close", () => (res.writableFinished ? logStatus() : logNoAnswer()));
}

/** The status each verifier-noted reason is answered with. */
const NOTED_REASON_STATUS: Partial<Record<RefusalReason, number>> = { unsupported_credential: 401, auth_unavailable: 503 };

/**
 * Log one refused hosted request. Silent for anything that was not a refusal: a 404 from an
 * unrelated path and every success stay out of the log.
 */
export function logRefusedHostedRequest(req: Request, path: string, status: number, elapsedMs = 0): void {
  const caller = callers.get(req);

  if (!caller) return;
  // A noted reason is the verifier's own words, kept only for the status that reason is answered
  // with; for any other status the answer decides.
  const noted = caller.reason && NOTED_REASON_STATUS[caller.reason] === status ? caller.reason : undefined;
  const reason = noted ?? refusalReasonOf(status, caller.credential);
  if (!reason) return;
  emit({
    level: "warn",
    message: countableLine("hosted request refused", reason, status, caller.credential),
    path: path.slice(0, 64),
    method: text(req.method).toUpperCase().slice(0, 8),
    status,
    reason,
    credential: caller.credential,
    client: caller.client,
    ms: elapsedMs,
  }, caller);
}

/** Log a request that reached this task and ended without an answer (close before finish). */
export function logUnansweredHostedRequest(req: Request, path: string, res: Response, elapsedMs: number): void {
  const caller = callers.get(req);

  if (!caller) return;
  const reason: NoAnswerReason = "client_closed";
  // 0 when nothing was sent: the caller saw a dropped connection, which is the 502 shape.
  const status = res.headersSent ? res.statusCode : 0;
  emit({
    level: "warn",
    message: countableLine("hosted request not answered", reason, status, caller.credential),
    path: path.slice(0, 64),
    method: text(req.method).toUpperCase().slice(0, 8),
    status,
    reason,
    credential: caller.credential,
    client: caller.client,
    ms: elapsedMs,
  }, caller);
}

/** A warn-level line on stderr, which is where this service's log pipeline reads from. */
function emit(fields: Record<string, unknown>, caller: Caller): void {
  console.warn(JSON.stringify({ ...fields, ...(caller.forwarded ? { forwarded: caller.forwarded } : {}) }));
}
