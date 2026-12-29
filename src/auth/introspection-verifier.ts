import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";

import { apiKeyAuthInfo, looksLikeApiKey } from "../api-key-connection";
import { authFetch } from "../auth-fetch";
import type { OrganizationAccess } from "../permissions";
import { isAcceptedToken, unsupportedCredentialError } from "./accepted-credentials";
import { AuthServiceUnavailableError } from "./auth-unavailable";
import { privilegedRole } from "./privileged-role";
import {
  MCP_OAUTH_INTROSPECT_URL,
  MCP_OAUTH_CLIENT_ID,
  MCP_OAUTH_CLIENT_SECRET,
  MCP_RESOURCE_URI,
  MCP_DEFAULT_ORG,
  AGENT_HEADER,
  AGENT_HEADER_VALUE,
} from "../config";

/** Attempts at the auth service per verification: one retry for a timeout, a network error, a 429 or a 5xx. */
const INTROSPECTION_ATTEMPTS = 2;

/**
 * RFC 7662 token-introspection verifier — the correct path for service-didit-auth,
 * whose OIDC authorization-code flow issues opaque access tokens. Mirrors the contract
 * the verification service already uses (POST {token, requested_org} with the client's
 * Basic auth) so the same auth backend validates MCP and API calls identically.
 *
 * Introspection returns the org-scoped permissions directly, so this also yields the
 * scopes and organization_id the dispatch needs — no second call.
 */
export class IntrospectionTokenVerifier implements OAuthTokenVerifier {
  private readonly basic = "Basic " + Buffer.from(`${MCP_OAUTH_CLIENT_ID}:${MCP_OAUTH_CLIENT_SECRET}`).toString("base64");

  /**
   * The introspection answer, or null when the auth service SAID the token is not valid (a 4xx
   * other than 429).
   *
   * An auth service that does not answer is not an invalid token. Until 2026-11-04 a timeout, a
   * network error or a 5xx became `invalid_token` (401), and the assistant told the user "your
   * Didit session has expired, sign in again" in the middle of a workflow build (local first-try
   * run of the staging demo prompt: "Introspection request failed: TimeoutError"). It is retried
   * once and, if the service still does not answer, reported as `AuthServiceUnavailableError`, which
   * the hosted endpoints answer with a retryable 503, never as a reason to sign in again.
   */
  private async introspect(body: Record<string, string>): Promise<Record<string, unknown> | null> {
    let failure = "";
    for (let attempt = 1; attempt <= INTROSPECTION_ATTEMPTS; attempt++) {
      try {
        const res = await authFetch(MCP_OAUTH_INTROSPECT_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: this.basic, [AGENT_HEADER]: AGENT_HEADER_VALUE },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) return (await res.json()) as Record<string, unknown>;
        // service-didit-auth answers a token it refuses with a 4xx, not only with
        // `active: false`: AuthenticationFailed("Invalid token") / deleted or disabled
        // user is a 401 (authorizations/views/tokens.py). A 429 is the service
        // throttling, not a verdict on the token, so it is retried like a 5xx.
        if (res.status < 500 && res.status !== 429) return null;
        failure = `HTTP ${res.status}`;
      } catch (err) {
        failure = String(err);
      }
    }
    throw new AuthServiceUnavailableError(`Token introspection unavailable: ${failure}`);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    // An application API key instead of a person's token (api-key-connection.ts): the auth
    // service introspects it under `api_key`, and the answer names its application.
    if (looksLikeApiKey(token)) {
      const answer = await this.introspect({ api_key: token });
      if (!answer || answer.active !== true) {
        throw new InvalidTokenError("API key is invalid, revoked or expired");
      }

      return apiKeyAuthInfo(token, answer, new URL(MCP_RESOURCE_URI));
    }

    const body: Record<string, string> = { token };
    if (MCP_DEFAULT_ORG) body.requested_org = MCP_DEFAULT_ORG;

    const data = await this.introspect(body);

    // RFC 7662: `active` is REQUIRED and authoritative. Treat anything other than an
    // explicit true (including a response that omits the field) as inactive.
    if (!data || data.active !== true) {
      throw new InvalidTokenError("Token is inactive or unknown");
    }
    const exp = typeof data.exp === "number" ? data.exp : undefined;
    if (exp !== undefined && exp * 1000 <= Date.now()) {
      throw new InvalidTokenError("Token has expired");
    }

    // `active` only says the auth service knows this token. Which CREDENTIAL it is
    // decides whether it can ever run a tool here: a "Log in with Didit" grant (token_use "mcp")
    // or a first-party console session are served, an application token minted by
    // `POST /programmatic/login` is not (accepted-credentials.ts). Said here, at the first
    // request and before tools/list, so a token this server does not accept is never answered
    // as if the account had no data.
    if (!isAcceptedToken(data)) {
      throw unsupportedCredentialError();
    }

    const scopes = coerceList(data.org_permissions).concat(coerceList(data.claims), coerceList(data.scope));
    const organizationId =
      (data.organization_id as string | undefined) ||
      (data.requested_org as string | undefined) ||
      MCP_DEFAULT_ORG ||
      undefined;

    return {
      token,
      clientId: (data.client_id as string) || (data.aud as string) || MCP_OAUTH_CLIENT_ID || "unknown",
      scopes: [...new Set(scopes)],
      expiresAt: exp,
      resource: new URL(MCP_RESOURCE_URI),
      extra: {
        organization_id: organizationId,
        sub: data.sub ?? data.user_id,
        identifier: data.identifier,
        // Optional role flag from the token; the backend permission is the authoritative gate.
        // It only controls which tools the connected user can see / call (none in the OSS build).
        is_privileged: data.is_staff === true,
        has_2fa_enabled: data.has_2fa_enabled === true,
        ...privilegedRole(data),
      },
    };
  }

  /**
   * The caller's access to ONE organization, introspected fresh for this call (never cached).
   *
   * `requested_org` is what makes the answer organization-scoped: service-didit-auth resolves
   * the member's CURRENT role there, its permissions and the applications the membership can
   * open, and it re-derives that per introspection (its own response cache is version-keyed and
   * invalidated on every membership, role and application-access change). Without it an MCP
   * token carries no organization at all, so the server could not judge a single permission and
   * forwarded everything.
   *
   * Returns null when the service says the token is no longer active or has expired.
   */
  async organizationAccess(token: string, organizationId: string): Promise<OrganizationAccess | null> {
    const data = await this.introspect({ token, requested_org: organizationId });
    if (!data || data.active !== true) return null;
    const exp = typeof data.exp === "number" ? data.exp : undefined;
    if (exp !== undefined && exp * 1000 <= Date.now()) return null;

    return {
      // `org_role` is null — not absent — when the service names no role for this person in this
      // organization (get_empty_organization_data: removed, suspended, or outside the grant).
      role: "org_role" in data ? (typeof data.org_role === "string" && data.org_role ? data.org_role : null) : undefined,
      // An ARRAY is what the service sends today, but a space-delimited string is the other shape
      // RFC 7662 scope values arrive in, and `verifyAccessToken` above accepts it for the same field.
      // Reading only the array left `permissions` undefined for a string, which made every permission
      // test below skip and forwarded a demotion (an internal issue review). Absent is not "no permissions":
      // anything else stays undefined, so a tool with no role check is still not refused.
      permissions:
        typeof data.org_permissions === "string" || Array.isArray(data.org_permissions)
          ? coerceList(data.org_permissions)
          : undefined,
      accessibleApplications: Array.isArray(data.accessible_applications)
        ? data.accessible_applications.filter((v): v is string => typeof v === "string")
        : undefined,
      ...(data.is_staff === true && typeof data.has_2fa_enabled === "boolean" ? { privilegedTwoFactor: data.has_2fa_enabled } : {}),
      // Where the role comes from, when the service states it: its own word, null next to a null
      // role, and nothing from a release that does not state it yet (permissions.ts `roleSource`).
      ...("org_role_source" in data
        ? { roleSource: typeof data.org_role_source === "string" && data.org_role_source ? data.org_role_source : null }
        : {}),
    };
  }
}

function coerceList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  if (typeof value === "string") return value.split(/\s+/).filter(Boolean);
  return [];
}
