#!/usr/bin/env node
import express from "express";
import { downloadSessionPdf, SESSION_PDF_DOWNLOAD_PATH } from "./session-pdf-download";
import { downloadSessionSignatureFile, SESSION_SIGNATURE_DOWNLOAD_PATH } from "./signature-download";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  mcpAuthMetadataRouter,
  getOAuthProtectedResourceMetadataUrl,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import type { OAuthMetadata } from "@modelcontextprotocol/sdk/shared/auth.js";
import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";

import { createServer } from "./index";
import { refuseLocalFileReads } from "./security";
import { compressResponses } from "./compress";
import { apiKeyScopeOf } from "./api-key-connection";
import { AuthServiceUnavailableError, sendAuthUnavailable } from "./auth/auth-unavailable";
import { noteRefusalReason, noteRequestCredentials, watchHostedRequest } from "./auth/refusal-log";
import { answerFormatFor, isBrowserNavigation, namesMcpMediaType } from "./accept";
import { defaultToolsets, selectionFromRequest } from "./toolsets";
import { modernGate, isModernRequest, handleModernRpc } from "./mcp-modern";
import { skillsWanted } from "./skills";
import { mountDomainChallenge, mountProfileEndpoints, mountWidgetFonts, profileEndpointPaths, type CatalogProfile } from "./chatgpt-app";
import { mountInvestigatorAgentEndpoint } from "./investigator-agent";
import { DiditTokenVerifier } from "./auth/verifier";
import { IntrospectionTokenVerifier } from "./auth/introspection-verifier";
import { CachingTokenVerifier } from "./auth/cached-verifier";
import type { LiveAccess } from "./permissions";
import { MAX_EVENT_BODY_BYTES, handleBackendEvent, signingKey } from "./backend-events";
import { getOrgAppMap } from "./orgapp";
import type { DiditWakeshift, WakeshiftHooks } from "./wakeshift";
import { type ConnectionAuth, createWakeshiftAccess, describeOrganizations, organizationAllowed, wakeshiftOrganizations } from "./wakeshift-organizations";
import {
  MCP_PORT,
  MCP_RESOURCE_URI,
  MCP_SCOPES_SUPPORTED,
  MCP_TOKEN_VERIFY_MODE,
  MCP_INTROSPECTION_CACHE_TTL_MS,
  DIDIT_AUTH_ISSUER,
  DIDIT_OIDC_DISCOVERY_URL,
  DIDIT_OIDC_AUTHORIZE_URL,
  DIDIT_OIDC_TOKEN_URL,
  DIDIT_OIDC_REGISTRATION_URL,
  DIDIT_JWKS_URL,
  SERVER_VERSION,
  setServerVersion,
  MCP_PUBLIC_DISCOVERY,
  MCP_PAYMENTS_PATH,
  SERVER_FEATURES,
  SMALL_JSON_BODY,
  requestContext,
} from "./config";
import { connectPage } from "./connect-page";
import { holdIdleConnections } from "./connection-timeouts";
import { LATE_RELEASE_LOOKUP, resolveReleaseVersion } from "./release-version";

/**
 * Resolve the upstream Authorization Server (service-didit-auth) metadata that we
 * advertise to MCP clients. Prefer the live discovery document so the real
 * endpoints are authoritative; fall back to config-derived values if it is
 * unreachable at boot.
 */
async function resolveAuthorizationServerMetadata(): Promise<OAuthMetadata> {
  const fallback: OAuthMetadata = {
    // The authorization server's issuer may be path-scoped (e.g. .../auth), so prefer the
    // explicit DIDIT_AUTH_ISSUER; only fall back to the authorize URL's origin if unset.
    issuer: DIDIT_AUTH_ISSUER || new URL(DIDIT_OIDC_AUTHORIZE_URL).origin,
    authorization_endpoint: DIDIT_OIDC_AUTHORIZE_URL,
    token_endpoint: DIDIT_OIDC_TOKEN_URL,
    registration_endpoint: DIDIT_OIDC_REGISTRATION_URL,
    jwks_uri: DIDIT_JWKS_URL,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: MCP_SCOPES_SUPPORTED,
  };

  try {
    const res = await fetch(DIDIT_OIDC_DISCOVERY_URL, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`discovery ${res.status}`);
    const doc = (await res.json()) as Partial<OAuthMetadata>;
    if (doc.authorization_endpoint && doc.token_endpoint) {
      return { ...fallback, ...doc } as OAuthMetadata;
    }
    console.error(`[didit-mcp] discovery doc missing endpoints, using fallback`);
  } catch (err) {
    console.error(`[didit-mcp] could not fetch ${DIDIT_OIDC_DISCOVERY_URL}: ${String(err)} — using fallback`);
  }
  return fallback;
}

/** The server's address without a path: `https://mcp.didit.me`. It answers as `/mcp` does (see `endpoints`). */
const BARE_ADDRESS = "/";

/**
 * The only JSON-RPC methods MCP_PUBLIC_DISCOVERY exposes without a Bearer: protocol
 * negotiation and its acknowledgement. Deliberately NOT `tools/list` - the catalog is the
 * thing the OAuth gate protects, and a public catalog is exactly what the 2026-09 app review
 * work removed from this server.
 */
const PUBLIC_DISCOVERY_METHODS = new Set(["initialize", "notifications/initialized", "server/discover"]);

/**
 * Wakeshift (wakeshift.ts): on only with both WAKESHIFT_KEY and DIDIT_EVENTS_SECRET set.
 * Then the Didit backend reports changes to POST /internal/events/*, signed with the secret,
 * and /mcp and /mcp/payments (any toolsets, read-only or not) offer the watch tools. Otherwise
 * nothing is mounted or loaded, and @wakeshift/sdk is never required. See docs/backend-events.md.
 *
 * The SDK is a development dependency, on purpose: it belongs to one service's optional feature,
 * so neither the published package nor an image built without development dependencies carries
 * it, and whoever turns the feature on installs it knowingly. Turned on without it, the server
 * stops at startup and says which package is missing.
 *
 * WAKESHIFT_ORGANIZATIONS (wakeshift-organizations.ts) limits all of it to a list of
 * organizations: a connection of any other organization is served exactly as with Wakeshift off,
 * and a backend notification about any other organization is acknowledged and never emitted.
 */
const WAKESHIFT_SDK = "@wakeshift/sdk";

/**
 * How wakeshift.ts is loaded: on demand, so a server with Wakeshift off never loads the SDK (an
 * ES module, required from CommonJS). An object so a test can stand in for an install that does
 * not have the SDK, which is every install made without development dependencies.
 */
export const wakeshiftModule = {
  load: (): typeof import("./wakeshift") => require("./wakeshift"),
};

/** What one connection is handed: the hooks, when wakes are offered to it (wakeshift-organizations.ts). */
type WakeshiftFor = (authInfo: ConnectionAuth) => Promise<WakeshiftHooks | undefined>;

/**
 * The organizations a signed-in person belongs to, read with the person's own token. It is the map
 * every scoped tool call already reads (orgapp.ts, remembered there per token), so for a person
 * who goes on to use the server this costs nothing more.
 */
const membershipsOf = (token: string): Promise<string[]> =>
  requestContext.run({ accessToken: token }, async () => (await getOrgAppMap()).map((organization) => organization.orgId));

function mountWakeshift(app: express.Express): WakeshiftFor | undefined {
  const secret = process.env.DIDIT_EVENTS_SECRET?.trim();
  const key = process.env.WAKESHIFT_KEY?.trim();
  if (secret && !key) {
    console.error("[didit-mcp] DIDIT_EVENTS_SECRET is set but WAKESHIFT_KEY is not; Wakeshift is off.");
  } else if (key && !secret) {
    console.error("[didit-mcp] WAKESHIFT_KEY is set but DIDIT_EVENTS_SECRET is not; Wakeshift is off (its wakes need backend events).");
  }
  if (!secret || !key) return undefined;

  const signing = signingKey(secret); // throws at startup on a malformed secret
  const organizations = wakeshiftOrganizations();
  let wakeshift: DiditWakeshift;
  try {
    wakeshift = wakeshiftModule.load().createWakeshiftFromEnv();
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException)?.code === "MODULE_NOT_FOUND" && String((err as Error).message).includes(WAKESHIFT_SDK);
    if (!missing) throw err;
    throw new Error(
      `WAKESHIFT_KEY and DIDIT_EVENTS_SECRET are set, but ${WAKESHIFT_SDK} is not installed. It is a development dependency of ` +
        `this server: install the version package.json names next to the server (npm install ${WAKESHIFT_SDK}@<that version>), ` +
        "or unset both variables to run without agent wakes.",
    );
  }
  // The raw body is what's signed, so these routes read it themselves.
  const readBody = express.text({ type: () => true, limit: MAX_EVENT_BODY_BYTES, inflate: false });
  for (const route of wakeshift.routes) {
    app.post(route.path, (req, res) => {
      readBody(req, res, async (err?: any) => {
        if (err) {
          const tooLarge = err?.type === "entity.too.large";
          res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? "body_too_large" : "unreadable_body" });
          return;
        }
        const result = await handleBackendEvent(
          signing,
          {
            id: req.header("webhook-id"),
            timestamp: req.header("webhook-timestamp"),
            signature: req.header("webhook-signature"),
          },
          typeof req.body === "string" ? req.body : "",
          route.schema as any,
          route.emit as (body: unknown) => Promise<unknown>,
          // A notification about an organization wakes are not on for is answered and dropped here,
          // so nothing of it reaches Wakeshift. With a list, one that names no organization is too.
          (organizationId) => organizationAllowed(organizations, organizationId),
        );
        if (result.body) res.status(result.status).json(result.body);
        else res.status(result.status).end();
      });
    });
  }
  console.error(
    `[didit-mcp] Wakeshift on for ${describeOrganizations(organizations)}: backend events at POST /internal/events/*; ` +
      "watch tools offered on /mcp and /mcp/payments.",
  );
  const hooks = wakeshift.hooks;
  const offered = createWakeshiftAccess(organizations, membershipsOf);
  return async (authInfo) => ((await offered(authInfo)) ? hooks : undefined);
}

export async function createHttpApp(): Promise<express.Express> {
  const app = express();
  // First, so every answer below can go out compressed (compress.ts).
  app.use(...compressResponses());
  // Before the body parsers (each route's own): a body one rejects never reaches the handler, and that
  // refusal is exactly the kind a connector's failure leaves behind (auth/refusal-log.ts). Only these
  // exact paths, so every request is logged once, under the path it was sent to.
  const hostedPaths = new Set(["/mcp", MCP_PAYMENTS_PATH, ...profileEndpointPaths()]);
  // The bare address is also a page: a request there is a connector's unless it is a page view.
  const isConnectorRequest = (req: express.Request): boolean =>
    hostedPaths.has(req.path) ||
    (req.path === BARE_ADDRESS && (req.method !== "GET" || namesMcpMediaType(req.headers.accept)));
  app.use((req, res, next) => {
    if (isConnectorRequest(req)) {
      noteRequestCredentials(req);
      watchHostedRequest(req, res, req.path);
    }
    next();
  });
  // This narrowly scoped capability URL authenticates itself; no MCP Bearer required.
  app.get(SESSION_PDF_DOWNLOAD_PATH, downloadSessionPdf);
  app.get(SESSION_SIGNATURE_DOWNLOAD_PATH, downloadSessionSignatureFile);
  // Signed by the Didit backend, not by an MCP Bearer.
  const wakeshiftFor = mountWakeshift(app);
  // CORS so browser-based MCP clients (MCP Inspector, the Claude web connector, etc.)
  // can reach /mcp and the discovery endpoints cross-origin. MCP authenticates with a
  // Bearer token (no cookies), so reflecting the request origin is safe. The OPTIONS
  // preflight is answered here — before requireBearerAuth — so it isn't rejected as 401.
  app.use((req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", (req.headers.origin as string) || "*");
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Authorization, Content-Type, mcp-protocol-version, mcp-session-id, mcp-method, mcp-name, last-event-id, x-mcp-toolsets, x-mcp-readonly, x-mcp-skills, x-api-key",
    );
    res.setHeader("Access-Control-Expose-Headers", "mcp-session-id, WWW-Authenticate, Retry-After");
    res.setHeader("Access-Control-Max-Age", "86400");
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  mountDomainChallenge(app);
  mountWidgetFonts(app);
  // The Investigator's remote engine: authenticated by a run token the backend verifies, not by OAuth.
  mountInvestigatorAgentEndpoint(app);

  const resourceServerUrl = new URL(MCP_RESOURCE_URI);
  const oauthMetadata = await resolveAuthorizationServerMetadata();
  const protectedResourceMetadata = {
    resource: resourceServerUrl.href,
    authorization_servers: [oauthMetadata.issuer],
    scopes_supported: MCP_SCOPES_SUPPORTED,
    resource_name: "Didit MCP",
  };

  // RFC 9728 Protected Resource Metadata + advertises the upstream AS (RS-only).
  // The MCP SDK serves the canonical path-specific metadata URL when the
  // resource has a path (`/.well-known/oauth-protected-resource/mcp`). Keep the
  // origin-root URL as a compatibility alias because VS Code probes it first.
  if (resourceServerUrl.pathname !== "/") {
    app.get("/.well-known/oauth-protected-resource", (_req, res) => {
      res.json(protectedResourceMetadata);
    });
  }
  app.use(
    mcpAuthMetadataRouter({
      oauthMetadata,
      resourceServerUrl,
      scopesSupported: MCP_SCOPES_SUPPORTED,
      resourceName: "Didit MCP",
    }),
  );

  // The unlisted agent payments endpoint: the full catalog plus didit_org_top_up. Same authorization
  // server, scopes and tokens as /mcp; its own protected resource (RFC 9728) so a client asks for a
  // token for this resource. Never submitted to a directory. Lives here, not in chatgpt-app.ts,
  // so the open-source build serves it too.
  const paymentsResourceUrl = new URL(MCP_PAYMENTS_PATH, resourceServerUrl);
  app.use(
    mcpAuthMetadataRouter({
      oauthMetadata,
      resourceServerUrl: paymentsResourceUrl,
      scopesSupported: MCP_SCOPES_SUPPORTED,
      resourceName: "Didit MCP (agent payments)",
    }),
  );

  // Each reduced catalog profile is another protected resource on the same server (see chatgpt-app.ts).
  const profileEndpoints = mountProfileEndpoints(app, { oauthMetadata, resourceServerUrl, scopesSupported: MCP_SCOPES_SUPPORTED });

  // A person who opens the server's address in a browser gets the page that says how to connect
  // (connect-page.ts; the open-source build has none). The routes below decide who that is.
  const sendConnectPage = connectPage({ mcpUrl: MCP_RESOURCE_URI, chatgpt: profileEndpoints.some((endpoint) => endpoint.profile === "chatgpt") });

  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok", service: "didit-mcp-server", version: SERVER_VERSION, features: SERVER_FEATURES });
  });

  // Emits 401 + WWW-Authenticate (pointing at the protected-resource metadata)
  // for unauthenticated calls, and populates req.auth on success.
  // Default to introspection: the auth service's OIDC flow issues opaque tokens
  // that cannot be validated locally. JWKS is available for JWT-access-token setups.
  // Introspection is a network call per request, so accepted tokens are remembered briefly
  // (auth/cached-verifier.ts); JWKS verification is local and needs no cache.
  // The same introspection client serves the per-call freshness read below: what a
  // token may do is asked again, for the organization the call acts in, on every tool call.
  const introspection = MCP_TOKEN_VERIFY_MODE === "jwks" ? undefined : new IntrospectionTokenVerifier();
  const liveAccess: LiveAccess | undefined = introspection
    ? (token, organizationId) => introspection.organizationAccess(token, organizationId)
    : undefined;
  const verifier = introspection
    ? new CachingTokenVerifier(introspection, MCP_INTROSPECTION_CACHE_TTL_MS)
    : new DiditTokenVerifier();
  console.error(`[didit-mcp] token verification mode: ${MCP_TOKEN_VERIFY_MODE}`);
  // One endpoint per catalog profile. Each is its own OAuth protected resource, so its 401
  // challenge points at its own metadata URL and the client requests a token for the right
  // resource indicator. The dispatch is identical apart from the profile handed to the server.
  // `moneyTools` is the one explicit money gate (index.ts createServer): false everywhere except
  // the unlisted payments endpoint, so the directory-listed /mcp, /mcp/chatgpt and /mcp/claude never move money.
  //
  // The bare address (`https://mcp.didit.me`) is `/mcp` under a second address, not another resource:
  // the same catalog, the same sign-in, the same challenge. It is what a person has in the address bar
  // after opening the server in a browser, so connectors get registered with it, and the discovery
  // documents are served at the origin, so the sign-in then SUCCEEDS. Until this answered, such a
  // connector signed in and was told "no MCP server was found at the provided URL" (13 Nov 2026).
  const endpoints: Array<{ path: string; also?: string; profile: CatalogProfile; resourceUrl: URL; moneyTools: boolean }> = [
    { path: "/mcp", also: BARE_ADDRESS, profile: "full", resourceUrl: resourceServerUrl, moneyTools: false },
    ...profileEndpoints.map((endpoint) => ({ ...endpoint, moneyTools: false })),
    { path: MCP_PAYMENTS_PATH, profile: "full", resourceUrl: paymentsResourceUrl, moneyTools: true },
  ];

  // Stateless mode does not support server-initiated streams or session teardown.
  const methodNotAllowed = (path: string) => (_req: express.Request, res: express.Response) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: `Method not allowed: stateless server only accepts POST ${path}` },
      id: null,
    });
  };

  // No body is read on a route that does not take one, and none is inflated: a compressed one is
  // answered 415. The upload limit is only for a caller who has signed in: base64 file inputs
  // (*_base64 tool params, 15MB decoded cap + ~33% base64 overhead) must fit in the JSON-RPC body.
  const uploadBody = express.json({ limit: process.env.MCP_JSON_BODY_LIMIT || "25mb", inflate: false });
  const smallBody = express.json({ limit: SMALL_JSON_BODY, inflate: false });

  for (const endpoint of endpoints) {
    // The SDK turns all verifier server errors into HTTP 500. Verify once before handing it
    // the result so we can answer transient failures here and keep the SDK's normal challenges.
    const bearerAuthFor: express.RequestHandler = async (req, res, next) => {
      const [type, token] = (req.headers.authorization ?? "").split(" ");
      let verdict: Promise<AuthInfo> | undefined;
      if (type?.toLowerCase() === "bearer" && token) {
        verdict = verifier.verifyAccessToken(token);
        try {
          await verdict;
        } catch (error) {
          noteRefusalReason(req, error);
          if (error instanceof AuthServiceUnavailableError) return sendAuthUnavailable(res);
        }
      }

      return requireBearerAuth({
        verifier: {
          verifyAccessToken: async (presented: string) => {
            // If SDK parsing changes, never reuse another token's result or bypass error handling.
            if (!verdict || presented !== token) throw new InvalidTokenError("Invalid Authorization header format");
            return verdict;
          },
        },
        resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(endpoint.resourceUrl),
      })(req, res, next);
    };

    // Mixed auth (config.ts MCP_PUBLIC_DISCOVERY, off by default): let the protocol-negotiation
    // methods through without a Bearer and require one for everything else. A client cannot know
    // how to authenticate until it has negotiated a protocol version, so hosts that probe with
    // `server/discover` first read an unconditional 401 as "cannot connect" rather than as an
    // OAuth challenge. These three methods disclose only the server name, version, capabilities
    // and supported versions; the tool catalog and every tool call stay behind the bearer check.
    // A batched (array) body has no top-level `method`, so it always takes the authenticated path.
    //
    // Naming the method means reading the body before sign-in, so only a small one is read: a
    // request that declares a larger one is checked for its Bearer first, like any other.
    const maybeBearerAuth: express.RequestHandler = (req, res, next) => {
      // An application API key (api-key-connection.ts) may come in the header the Didit API
      // itself uses. It is verified exactly like one sent as a Bearer; an Authorization header,
      // when both are present, wins.
      const authenticate = () => {
        const apiKey = req.headers["x-api-key"];
        if (!req.headers.authorization && typeof apiKey === "string" && apiKey.trim()) {
          req.headers.authorization = `Bearer ${apiKey.trim()}`;
        }
        return bearerAuthFor(req, res, next);
      };

      if (!MCP_PUBLIC_DISCOVERY) return authenticate();

      const declared = Number(req.headers["content-length"]);
      const signsIn = Boolean(req.headers.authorization || req.headers["x-api-key"]);
      const readFirst = declared <= SMALL_JSON_BODY || (Number.isNaN(declared) && !signsIn);
      if (!readFirst) return authenticate();

      smallBody(req, res, (err?: unknown) => {
        if (err) return next(err);
        const method = (req.body as { method?: unknown } | undefined)?.method;
        if (typeof method === "string" && PUBLIC_DISCOVERY_METHODS.has(method)) return next();
        return authenticate();
      });
    };
    // API keys connect to the full catalog only. A reduced profile is a reviewed app with its own
    // sign-in (the ChatGPT app), and its data boundary is defined for a person's connection.
    const keyOnlyOnFullProfile: express.RequestHandler = (req, res, next) => {
      if (endpoint.profile === "full" || !apiKeyScopeOf(req.auth)) return next();
      res.status(403).json({
        jsonrpc: "2.0",
        error: { code: -32001, message: "This endpoint takes a sign-in with Didit. Connect an API key to /mcp instead." },
        id: null,
      });
    };

    const addresses = endpoint.also === undefined ? [endpoint.path] : [endpoint.path, endpoint.also];

    // Stateless Streamable HTTP: a fresh server + transport per request avoids
    // JSON-RPC id collisions across concurrent clients and needs no ALB affinity.
    // The body is read only here, after sign-in (a parser leaves one already read alone).
    app.post(addresses, maybeBearerAuth, keyOnlyOnFullProfile, uploadBody, async (req, res) => {
      // MCP 2026-07-28 dual-era dispatch: modern requests pin their protocol
      // version on every message and skip the initialize handshake; anything
      // else takes the legacy Streamable HTTP transport below, unchanged.
      const rpc = req.body ?? {};
      const gateError = modernGate(rpc, req.headers);
      // What this connection asked to load (toolsets.ts): `?toolsets=core,transactions&read_only=true`
      // on the server URL, or the X-MCP-Toolsets / X-MCP-Readonly headers. Read from the request on
      // every call, because the server is stateless: there is no session to remember it in.
      const selection = selectionFromRequest(req.query, req.headers, defaultToolsets());
      // `?skills=none` / X-MCP-Skills: none: no Didit skills on this connection (skills.ts).
      const skills = skillsWanted(req.query, req.headers);

      if (gateError) {
        res.status(400).json({ jsonrpc: "2.0", error: gateError, id: rpc.id ?? null });
        return;
      }
      if (isModernRequest(rpc, req.headers)) {
        try {
          const reply = await handleModernRpc(rpc, req.auth, {
            profile: endpoint.profile,
            moneyTools: endpoint.moneyTools,
            selection,
            wakeshift: await wakeshiftFor?.(req.auth),
            liveAccess,
            skills,
          });
          if (reply) res.json(reply);
          else res.status(202).end();
        } catch (err) {
          console.error(`[didit-mcp] modern request error: ${String(err)}`);
          if (!res.headersSent) {
            res.status(500).json({
              jsonrpc: "2.0",
              error: { code: -32603, message: "Internal server error" },
              id: rpc.id ?? null,
            });
          }
        }
        return;
      }

      const server = createServer({
        hosted: true,
        profile: endpoint.profile,
        moneyTools: endpoint.moneyTools,
        selection,
        // What the server says about itself depends on who connected (guidance.ts).
        apiKey: Boolean(apiKeyScopeOf(req.auth)),
        wakeshift: await wakeshiftFor?.(req.auth),
        liveAccess,
        skills,
      });
      // Answer in the shape the caller named (accept.ts): an event stream when it named one,
      // which is the stream every current client gets, JSON when it only accepts JSON — a format the
      // protocol allows — instead of the transport's 406 at the handshake. The transport's own Accept
      // check is a substring test that demands both media types, so such a request is presented as
      // accepting both; one that accepts neither is left alone and keeps the 406.
      const answerFormat = answerFormatFor(req.headers.accept);
      if (answerFormat) req.headers.accept = "application/json, text/event-stream";

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: answerFormat === "json",
      });
      res.on("close", () => {
        transport.close().catch(() => {});
        server.close().catch(() => {});
      });
      try {
        await server.connect(transport);
        // req.auth (set by requireBearerAuth) is forwarded by the transport into
        // each request's RequestHandlerExtra.authInfo, where the dispatch reads it.
        await transport.handleRequest(req, res, req.body);
      } catch (err) {
        console.error(`[didit-mcp] request error: ${String(err)}`);
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: "2.0",
            error: { code: -32603, message: "Internal server error" },
            id: null,
          });
        }
      }
    });

    // A browser that opens the endpoint itself is a person looking for the server, not a client
    // asking for a stream (a client asks for text/event-stream): it gets the page that says how to
    // connect. Everything else gets the protocol's answer, as before.
    //
    // The page is served in place. A redirect to the bare address left that address in the address
    // bar, which is where a person copies the server URL from.
    app.get(endpoint.path, (req, res) => {
      res.vary("Accept");
      if (sendConnectPage && isBrowserNavigation(req.headers.accept)) {
        sendConnectPage(res);
        return;
      }
      methodNotAllowed(endpoint.path)(req, res);
    });
    app.delete(addresses, methodNotAllowed(endpoint.path));

    // The bare address is the page's own address, so the page is the answer to everyone who does not
    // ask for an MCP answer (a crawler and `curl` name no media type). A client that does ask gets
    // the protocol's answer, never HTML: handed the page, it reports a server that cannot be reached.
    if (endpoint.also !== undefined) {
      app.get(endpoint.also, (req, res) => {
        res.vary("Accept");
        if (sendConnectPage && !namesMcpMediaType(req.headers.accept)) {
          sendConnectPage(res);
          return;
        }
        methodNotAllowed(endpoint.path)(req, res);
      });
    }
  }

  // Body-parser failures happen before any MCP route runs, and Express's default handler
  // answers HTML. An MCP client parses only JSON-RPC, so a malformed or oversized body must
  // come back in the protocol's own shape (JSON-RPC Parse error / Invalid Request), exactly
  // like the empty-body case the transport already answers. Anything else falls through.
  app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(err);
    if (err?.type === "entity.parse.failed") {
      res.status(400).json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: Invalid JSON" } });
      return;
    }
    if (err?.type === "entity.too.large") {
      res.status(413).json({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request: request body exceeds the configured size limit" },
      });
      return;
    }
    // Any other body-parser rejection (unsupported charset/encoding) is still the client's
    // request being invalid, so it keeps the protocol's envelope and status too.
    if (typeof err?.type === "string" && /^(entity|charset|encoding)\./.test(err.type) && typeof err.status === "number") {
      res.status(err.status).json({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request: the request body could not be read" },
      });
      return;
    }
    return next(err);
  });

  return app;
}

async function main(): Promise<void> {
  // A `*_path` tool input names a file on THIS machine: on the hosted server that is Didit's own
  // server, never the caller's, so the hosted process reads none.
  refuseLocalFileReads();
  // Before anything answers: /healthz and the MCP handshake both state the version. One quick read
  // here; when it fails, the reads go on in the background, so a slow task metadata endpoint never
  // holds the health check, and the release is stated from the moment it is known.
  const release = await resolveReleaseVersion(process.env, fetch, { attempts: 1 });
  if (release) setServerVersion(release);
  else if (process.env.ECS_CONTAINER_METADATA_URI_V4 && !process.env.MCP_SERVER_VERSION?.trim()) {
    // The read that keeps going: a task that starts before its metadata endpoint answers names its
    // release minutes later instead of never (LATE_RELEASE_LOOKUP), so every task reports the same
    // release as the one that was deployed.
    void resolveReleaseVersion(process.env, fetch, {
      ...LATE_RELEASE_LOOKUP,
      onGiveUp: (reason) => console.error(`Release version unknown: ${reason}. /healthz states ${SERVER_VERSION}.`),
    }).then((later) => {
      if (!later) return;
      setServerVersion(later);
      console.error(`Didit MCP Server release ${later} (named after start)`);
    });
  }
  const app = await createHttpApp();

  holdIdleConnections(
    app.listen(MCP_PORT, () => {
      console.error(`Didit MCP Server v${SERVER_VERSION} (HTTP/OAuth) on :${MCP_PORT}, resource=${MCP_RESOURCE_URI}`);
    }),
  );
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
