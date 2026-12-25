import { DIDIT_AUTH_BASE_URL, apiRequest, requestContext, type ScopeChoice } from "./config";
import { everyPage } from "./paging";
import { DiditError, pathSegment } from "./security";
import { listOrganizations, listApplications } from "./tools/auth";

// Cross-org/app context layer. The Didit management API is resource-path-scoped
// (/organization/{org}/application/{app}/...) with no cross-app endpoint, so answering
// "across all my apps" means fanning out over every (org, app) the caller can access.
// This module discovers + caches that map and runs fan-out branches in the right scope,
// so the aggregate search tools (and auto-default resolution) reuse the existing per-app
// list functions verbatim.

export interface AppRef {
  appId: string;
  appName: string;
  /** "live" | "sandbox" — the application's mode, as the auth API reports it. Carried through
   *  because "am I about to bill this customer?" is unanswerable without it: sandbox sessions are
   *  never billed and mock every provider, and a copilot that cannot see this told a customer she
   *  was testing in sandbox while it drove her live application. Absent when the API omits it. */
  mode?: string;
}
export interface OrgRef {
  orgId: string;
  orgName: string;
  apps: AppRef[];
  /** Application discovery failed for this org — its apps are UNKNOWN, not empty. */
  appsError?: boolean;
  /** Applications available through the signed-in
   *  member's own row in the member list. An application there carries a `mode` when the row gives one
   *  (service-didit-auth v3.197 and later); an entry written as a bare id has none. */
  appsSource?: "membership";
}

interface CacheEntry {
  map: OrgRef[];
  expires: number;
}

// Keyed by the caller's access token; the MCP process is long-lived so module state
// persists across the per-request Server instances. Short TTL keeps it fresh.
const orgAppCache = new Map<string, CacheEntry>();
const TTL_MS = 60_000;

function extractResults(payload: any): any[] {
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload.results)) return payload.results;
  if (payload && Array.isArray(payload.organizations)) return payload.organizations;
  if (payload && Array.isArray(payload.applications)) return payload.applications;
  return [];
}

const idOf = (o: any): string | undefined =>
  o?.uuid ?? o?.id ?? o?.organization_id ?? o?.application_id;
const nameOf = (o: any): string => o?.name ?? o?.display_name ?? idOf(o) ?? "";
const modeOf = (o: any): { mode?: string } =>
  typeof o?.mode === "string" && o.mode ? { mode: o.mode } : {};

const toAppRef = (a: any): AppRef | null => {
  const appId = idOf(a);
  return appId ? { appId, appName: nameOf(a), ...modeOf(a) } : null;
};
const toAppRefs = (payload: any): AppRef[] =>
  extractResults(payload).map(toAppRef).filter((a): a is AppRef => a !== null);

/**
 * The applications on the signed-in member's own row, or undefined when any of them is unreadable.
 *
 * The read shape of `accessible_applications` is expanded objects (`OrganizationApplicationSerializer`,
 * `{ uuid, name }`); the write shape is a list of bare UUIDs (`OrganizationMemberUpdateSerializer`).
 * Both are accepted, so a row that answers in either shape gives the person their applications.
 *
 * One entry that is neither an object carrying an id nor a non-empty string makes the whole list
 * UNKNOWN. Dropping it would answer a shorter list, or an empty one, and "your organization has no
 * applications" is the answer this fallback exists to stop giving: unreadable is not none.
 */
function membershipAppRefs(entries: any[]): AppRef[] | undefined {
  const refs: AppRef[] = [];
  for (const entry of entries) {
    if (typeof entry === "string") {
      const appId = entry.trim();
      if (!appId) return undefined;
      // A bare id carries no name and no mode. The id is the only label the row gave, the same
      // fallback toAppRef uses for an object whose name the API omitted.
      refs.push({ appId, appName: appId });
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const ref = toAppRef(entry);
    if (!ref) return undefined;
    refs.push(ref);
  }
  return refs;
}

/** The signed-in member's identifier (their e-mail/SSO id), to find their own row in a member list. */
async function memberIdentifier(): Promise<string | undefined> {
  const me = await apiRequest("/users/me/", { baseUrl: DIDIT_AUTH_BASE_URL });
  return typeof me?.identifier === "string" && me.identifier ? me.identifier : undefined;
}

interface Membership {
  products?: { role?: { slug?: string; is_system?: boolean } | null }[];
  accessible_applications?: unknown[];
}

/** Find the caller's own row, stopping after the page that contains it. */
async function ownMembership(orgId: string, identifier: string): Promise<Membership | undefined> {
  // Called directly rather than through tools/members.listMembers: that module imports ORG_APP_PROPS
  // from here, and importing it back would be a cycle.
  const path = `/organizations/${pathSegment(orgId, "organization_id")}/members/`;
  const wanted = identifier.toLowerCase();
  const ownRow = (rows: any[]): Membership | undefined =>
    rows.find((m) => typeof m?.identifier === "string" && m.identifier.toLowerCase() === wanted);
  const whole = await everyPage(async (page) => {
    const answer = await apiRequest(path, { baseUrl: DIDIT_AUTH_BASE_URL, params: page });
    // A bare array is a list the API did not page; everyPage returns it whole, so nothing to trim.
    if (Array.isArray(answer)) return answer;
    const found = ownRow(extractResults(answer));
    // Stop at the page that has the row: everyPage ends a paged read on a page with no `next`.
    return found ? { ...answer, results: [found], next: null } : answer;
  });
  return whole.complete ? ownRow(whole.rows) : undefined;
}

/**
 * What the caller's own member row says about the applications route, which refuses every role but
 * Owner and Admin, and whose refusals count toward the auth service's repeated-denial throttle.
 * "privileged" and "limited" are known; "unknown" means the role could not be read (identity or a
 * member page failed, paging stopped early, or the row is missing or carries no roles).
 */
interface Access {
  kind: "privileged" | "limited" | "unknown";
  member?: Membership;
}

async function accessIn(orgId: string, identifier: string | undefined): Promise<Access> {
  if (!identifier) return { kind: "unknown" };
  let member: Membership | undefined;
  try {
    member = await ownMembership(orgId, identifier);
  } catch {
    // Any failure, a 403 included, leaves the role unknown. A refused member list does not prove a
    // limited role: an Owner or Admin whose token lacks the management scope (a verification-only
    // grant) or is not accepted on console routes is refused there too, yet the applications route
    // answers them.
    return { kind: "unknown" };
  }
  if (!Array.isArray(member?.products) || member.products.length === 0) return { kind: "unknown", member };
  // Owner and Admin span every product. The top-level role is a display name,
  // which a custom role may share with a system role.
  const privileged = member.products.some(
    (product) => product?.role?.is_system === true && (product.role.slug === "owner" || product.role.slug === "admin"),
  );
  return { kind: privileged ? "privileged" : "limited", member };
}

/** The ids of the caller's organizations: one read that asks nothing about their members or applications, and is not cached. */
export async function organizationIds(): Promise<string[]> {
  return extractResults(await listOrganizations()).map(idOf).filter((id): id is string => Boolean(id));
}

async function buildOrgAppMap(): Promise<OrgRef[]> {
  const orgs = extractResults(await listOrganizations());
  const identifier = orgs.length ? await memberIdentifier().catch(() => undefined) : undefined;
  const refs = await Promise.all(
    orgs.map(async (o): Promise<OrgRef | null> => {
      const orgId = idOf(o);
      if (!orgId) return null;
      const org = { orgId, orgName: nameOf(o) };
      const access = await accessIn(orgId, identifier);
      // A confirmed limited role is never asked: the route refuses it by design. An Owner or Admin,
      // or a caller whose role could not be read, gets one request, so a failed membership lookup
      // does not hide an Owner's applications.
      if (access.kind !== "limited") {
        try {
          return { ...org, apps: toAppRefs(await listApplications(orgId)) };
        } catch {
          // The role may have changed since the membership was read, or it was never known.
        }
      }
      const member = access.member;
      const apps = Array.isArray(member?.accessible_applications)
        ? membershipAppRefs(member.accessible_applications)
        : undefined;
      return apps ? { ...org, apps, appsSource: "membership" } : { ...org, apps: [], appsError: true };
    }),
  );
  return refs.filter((r): r is OrgRef => r !== null);
}

/** The caller's organizations with their applications nested, cached per token (60s TTL). */
export async function getOrgAppMap(forceRefresh = false): Promise<OrgRef[]> {
  // An API key connection is its one application (api-key-connection.ts). The auth service
  // already named it when it accepted the key, and the membership routes a person's map is
  // built from do not answer to a key, so nothing is fetched and nothing is cached.
  const key = requestContext.getStore()?.apiKeyScope;
  if (key) {
    return [
      {
        orgId: key.organizationId,
        orgName: key.organizationName ?? key.organizationId,
        apps: [{ appId: key.applicationId, appName: key.applicationName ?? key.applicationId, ...(key.mode ? { mode: key.mode } : {}) }],
      },
    ];
  }
  const token = requestContext.getStore()?.accessToken ?? "__stdio__";
  const now = Date.now();
  const cached = orgAppCache.get(token);
  if (!forceRefresh && cached && cached.expires > now) return cached.map;
  const map = await buildOrgAppMap();
  orgAppCache.set(token, { map, expires: now + TTL_MS });
  return map;
}

/** Every application of these organizations, as the choices an error lists (config.ts scopeChoiceLines). */
export const scopeChoicesOf = (orgs: readonly OrgRef[]): ScopeChoice[] =>
  orgs.flatMap((o) =>
    o.apps.map((a) => ({
      organizationId: o.orgId,
      organizationName: o.orgName,
      applicationId: a.appId,
      applicationName: a.appName,
      ...(a.mode ? { mode: a.mode } : {}),
    })),
  );

/** Run `fn` with the request context scoped to a specific (org, app) so the existing
 *  per-app tools resolve orgAppPath() and the X-Didit-Organization-Id header correctly. */
export async function runForScope<R>(
  orgId: string,
  appId: string | undefined,
  fn: () => Promise<R>,
): Promise<R> {
  const ctx = requestContext.getStore();
  return requestContext.run(
    { accessToken: ctx?.accessToken, apiKey: ctx?.apiKey, apiKeyScope: ctx?.apiKeyScope, organizationId: orgId, applicationId: appId,
      // Carried over: the scope changes, the caller and the tool being dispatched do not.
      toolName: ctx?.toolName, actorVia: ctx?.actorVia },
    fn,
  );
}

/** Bounded-parallel map — caps concurrent fan-out so we don't hammer the API. */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    for (let i = next++; i < items.length; i = next++) {
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, () => worker()),
  );
  return results;
}

/** Several applications for a read that spans them (the *_search tools and the analytics). */
export const APPLICATION_IDS_PROP = {
  application_ids: {
    type: "array",
    items: { type: "string" },
    description: "Only these applications.",
  },
} as const;

const ids = (values: readonly unknown[]): string[] =>
  values.map((value) => String(value ?? "").trim().toLowerCase()).filter(Boolean);

/**
 * The applications a spanning read is narrowed to, lowercase; undefined when the call names none (a
 * blank argument is one the model filled in, as everywhere: blank-args.ts). Both named and
 * disagreeing is refused before anything is read: neither may widen the other.
 */
export function namedApplications(applicationId: unknown, applicationIds: unknown): Set<string> | undefined {
  const one = ids([applicationId]);
  const listed = ids(Array.isArray(applicationIds) ? applicationIds : []);

  if (one.length > 0 && listed.length > 0 && !listed.includes(one[0])) {
    throw new DiditError({
      code: "bad_request",
      message: "application_id is not one of application_ids, so nothing was read.",
      hint: "Name the application in application_id alone, or add it to application_ids.",
      status: 400,
    });
  }
  const named = one.length > 0 ? one : listed;

  return named.length > 0 ? new Set(named) : undefined;
}

// Org/app selectors shared by the console (management) tools, which target
// /organization/{org}/application/{app}/... endpoints. Spread into each such tool's
// `properties`. Resolved (arg → token context → env default) by orgAppPath in config.ts;
// discover ids via didit_org_list / didit_org_list_applications.
export const ORG_APP_PROPS = {
  organization_id: {
    type: "string",
    description: "Organization UUID (from didit_org_list). Optional if your token has a single/default org.",
  },
  application_id: {
    type: "string",
    description: "Application UUID (from didit_context_get). Optional when you own exactly one application - it is resolved automatically, even if you belong to several organizations.",
  },
} as const;
