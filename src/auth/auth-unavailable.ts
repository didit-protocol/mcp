import type { Response } from "express";
import { ServerError } from "@modelcontextprotocol/sdk/server/auth/errors.js";

/** Keep ServerError semantics for organizationAccess. Only hosted bearer checks map this to 503. */
export class AuthServiceUnavailableError extends ServerError {}

/** Seconds a client is asked to wait before it retries. */
const AUTH_UNAVAILABLE_RETRY_AFTER_SECONDS = 5;

/**
 * 503 with `Retry-After`: the request can be sent again as it is. No `WWW-Authenticate`, because a
 * challenge tells a connector to sign in again and the credential was never judged. No upstream text.
 */
export function sendAuthUnavailable(res: Response): void {
  res.set("Retry-After", String(AUTH_UNAVAILABLE_RETRY_AFTER_SECONDS));
  res.status(503).json({
    jsonrpc: "2.0",
    error: {
      code: -32000,
      message: `Didit sign-in verification is temporarily unavailable. Retry in ${AUTH_UNAVAILABLE_RETRY_AFTER_SECONDS} seconds with the same credential.`,
    },
    id: null,
  });
}
