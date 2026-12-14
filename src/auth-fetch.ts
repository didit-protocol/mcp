import { X509Certificate } from "node:crypto";
import { Agent, fetch as undiciFetch } from "undici";
import { AUTH_MTLS_CERT, AUTH_MTLS_KEY } from "./config";

/**
 * Fetch for the hosted server's calls to service-didit-auth (token introspection and the
 * DIDIT_AUTH_BASE_URL API) and persistent keep-alive pooling for outbound Didit API calls.
 * A deployment that ships a client certificate (config.ts `AUTH_MTLS_CERT`, X.509 PEM, and
 * `AUTH_MTLS_KEY`, its private key PEM) presents it on every auth call (mTLS). A region
 * that does not set them, and the local stdio server, reuse a persistent HTTP keep-alive pool
 * (60s idle timeout) while still honouring any `globalThis.fetch` stub installed by tests.
 */

/** Persistent keep-alive pool defaults for outbound Didit API / auth calls. */
const KEEP_ALIVE_AGENT_OPTIONS = {
  keepAliveTimeout: 60_000,
  keepAliveMaxTimeout: 120_000,
  keepAliveTimeoutThreshold: 1_000,
  connections: 64,
  pipelining: 1,
} as const;

const NATIVE_FETCH =
  typeof globalThis.fetch === "function" &&
  globalThis.fetch.name === "fetch" &&
  Function.prototype.toString.call(globalThis.fetch).includes("internal/deps/undici")
    ? globalThis.fetch
    : undefined;

let sharedFetch: typeof fetch | undefined;
let sharedKeepAliveAgent: Agent | undefined;

/** A PEM from the environment; a .env file may keep its line breaks escaped. */
function pemFromEnv(value: string): string | undefined {
  return value.trim().replace(/\\n/g, "\n") || undefined;
}

/** Shared outbound HTTP keep-alive dispatcher for non-mTLS calls. */
function keepAliveDispatcher(): Agent {
  sharedKeepAliveAgent ??= new Agent(KEEP_ALIVE_AGENT_OPTIONS);
  return sharedKeepAliveAgent;
}

/** Outbound fetch with a persistent keep-alive connection pool. Falls back to `globalThis.fetch`
 *  whenever a test or caller has replaced it. */
export const keepAliveFetch: typeof fetch = (input, init) => {
  if (NATIVE_FETCH === undefined || globalThis.fetch !== NATIVE_FETCH) {
    return globalThis.fetch(input, init);
  }
  return undiciFetch(
    input as Parameters<typeof undiciFetch>[0],
    { ...(init as Parameters<typeof undiciFetch>[1]), dispatcher: keepAliveDispatcher() },
  ) as unknown as Promise<Response>;
};

/** The mTLS dispatcher, only when both the X.509 certificate and its private key (PEM) are set. A
 * certificate that is not X.509 throws instead of calling without it. */
export function authDispatcher(certPem = AUTH_MTLS_CERT, keyPem = AUTH_MTLS_KEY): Agent | undefined {
  const cert = pemFromEnv(certPem);
  const key = pemFromEnv(keyPem);

  if (!cert || !key) return undefined;

  return new Agent({
    ...KEEP_ALIVE_AGENT_OPTIONS,
    connect: { cert: new X509Certificate(cert).toString(), key },
  });
}

/** Undici's own fetch through the dispatcher (the global fetch runs on Node's bundled undici, whose
 * dispatcher interface may differ); the keep-alive fetch without one. */
export function fetchThrough(dispatcher: Agent | undefined): typeof fetch {
  if (!dispatcher) return (input, init) => keepAliveFetch(input, init);

  return ((input: Parameters<typeof undiciFetch>[0], init?: Parameters<typeof undiciFetch>[1]) =>
    undiciFetch(input, { ...init, dispatcher })) as unknown as typeof fetch;
}

/** This deployment's auth fetch, built from the environment on first use. */
export const authFetch: typeof fetch = (input, init) => {
  sharedFetch ??= fetchThrough(authDispatcher());

  return sharedFetch(input, init);
};
