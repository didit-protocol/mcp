import { APPLICATION_IDS_PROP, getOrgAppMap, mapWithConcurrency, namedApplications, ORG_APP_PROPS, runForScope, scopeChoicesOf, OrgRef, AppRef } from "../orgapp";
import { leftOutFields, liveReadableScopes } from "../live-access";
import type { RegisteredTool } from "./registry";
import { CASE_FILTER_PROPS, LAST_N_DAYS_PROP, SESSION_FILTER_PROPS, SESSION_SEARCH_DESCRIPTION, SESSION_STATUSES } from "./shared-schema";
import { applyRelativeWindow, wholeDays } from "../dates";
import { apiRequest, orgPath, requestContext, scopeChoiceLines } from "../config";
import { assertSessionKindFilters, bothSessionKinds, listSessionsOfKind, SESSION_LIST_PATHS } from "./sessions";
import { listTransactions } from "./transactions";
import { caseListParams, listCases } from "./cases";
import { listUsers } from "./users";
import { listBusinesses } from "./businesses";
import { listEveryWorkflow, getWorkflow, isPublishedVersion, labelWorkflowVersion, WORKFLOW_IDS_NOTE } from "./settings";
import { DiditError, pathSegment } from "../security";
import { pageParams } from "../paging";
import { COMPACT_PROP, INCLUDE_MEDIA_PROP } from "../response-shaping";

// Cross-org/app aggregate search in ONE tool call. Where the backend exposes an org-level
// endpoint (sessions/transactions/cases), we query it once per org — each row already
// carries application/organization attribution — and fall back to per-app fan-out per org
// if that endpoint isn't available. Vendor directories (no org endpoint) use per-app
// fan-out across every (org, app) the caller can access. Collapses the model's N+1 walk
// (list orgs → list apps → list-per-app → merge) into one call, the way Linear's
// list_issues / Sentry's search_events span a whole workspace.

const FANOUT_CONCURRENCY = 8;
const MAX_LIMIT = 200;

type ListFn = (params?: Record<string, any>) => Promise<any>;

function rowsOf(payload: any): any[] {
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload.results)) return payload.results;
  return [];
}

function createdAtMs(row: any): number {
  const v = row?.created_at ?? row?.created ?? row?.timestamp ?? row?.date;
  const t = v ? Date.parse(v) : NaN;
  return Number.isNaN(t) ? 0 : t;
}

/**
 * The orders in which the session lists of several applications, or of both kinds, merge: each list is asked for
 * its first N rows in that order, so the first N of the whole are among them.
 */
export const SESSION_ORDERS = new Set(["created_at", "-created_at", "updated_at", "-updated_at"]);

/** The rows of several lists in the order asked for, newest first when none is. Refused when a row does not show the time to order by. */
export function inOrder(rows: any[], ordering: string | undefined): any[] {
  if (!ordering) return [...rows].sort((a, b) => createdAtMs(b) - createdAtMs(a));
  const field = ordering.replace("-", "");
  if (rows.some((row) => Number.isNaN(Date.parse(row[field])))) {
    throw new DiditError({ code: "bad_request", message: `ordering works in one application and one kind here: these rows do not show ${field}. Name one application_id, and session_kind user or business.`, field: "ordering" });
  }
  const direction = ordering.startsWith("-") ? -1 : 1;

  return [...rows].sort((a, b) => direction * (Date.parse(a[field]) - Date.parse(b[field])));
}

/**
 * A fan-out branch is only skipped when that SCOPE cannot answer: the caller's role has
 * no access to the resource on that application (403), the application/route does not
 * exist there (404/405/501), or the backend failed for that application (5xx). Anything
 * else — a revoked or expired token (401), a filter the backend rejected (400/422), rate
 * limiting or a network failure — is a real error and must reach the caller. Swallowing
 * those reported "no sessions" for a revoked token and an empty result for a filter the
 * backend refused. A search whose every scope failed (not merely some) surfaces the
 * failure too; see everyLeafFailed below.
 */
export function isScopeGap(error: unknown): boolean {
  if (!(error instanceof DiditError)) return false;
  const status = error.shape.status ?? 0;
  return status === 403 || status === 404 || status === 405 || status >= 500;
}

export function isDenied(error: unknown): boolean {
  return error instanceof DiditError && (error.shape.status === 403 || error.shape.code === "forbidden");
}

/**
 * Every reachable scope refused: an empty success would claim nothing exists. A refusal that is not
 * about the role (a plan, credits) is the API's own answer and is passed on as it is: called a role
 * problem, it sent the agent into retries that no role change can fix. That holds only when all refused
 * for that one reason: the scopes answer in any order, so the first refusal alone would name another
 * reason from one call to the next.
 */
export function allDeniedError(denials: DiditError[]): DiditError {
  const shapes = denials.map((denial) => denial.shape);
  const [first] = shapes;
  const same = shapes.every((shape) => shape.role_refusal === first.role_refusal && shape.backend_code === first.backend_code);
  if (same && first.role_refusal === false) return denials[0];
  const reasons = [...new Set(shapes.map((shape) => shape.message))].sort();
  if (shapes.some((shape) => shape.role_refusal === false)) {
    return new DiditError({
      code: "forbidden",
      message:
        `None of the ${denials.length} application(s) the search reached could be read, for different reasons, ` +
        `so no result can be shown (the backend said: ${reasons.join(" / ")}).`,
      hint: "Search one application with application_id to see its own reason. This is not an empty result.",
      status: 403,
      role_refusal: false,
    });
  }
  const missing = [...new Set(shapes.flatMap((shape) => shape.missing_permissions ?? []))].sort();
  return new DiditError({
    // The API's role_refusal and missing_permissions decide what index.ts may add about a role delay.
    role_refusal: first.role_refusal,
    ...(missing.length ? { missing_permissions: missing } : {}),
    ...(same && first.backend_code ? { backend_code: first.backend_code } : {}),
    code: "forbidden",
    message:
      `Your role cannot read this resource in any of the ${denials.length} application(s) the search reached, ` +
      `so no result can be shown (the backend said: ${reasons.join(" / ")}).`,
    hint: "Ask an organization owner or admin to grant the read/list permission for this resource, then retry. This is not an empty result.",
    status: 403,
  });
}

interface SearchArgs {
  organization_id?: string;
  application_id?: string;
  application_ids?: string[];
  limit?: number;
  [filter: string]: any;
}

const searchLimit = (limit: number | undefined): number => Math.max(1, Math.min(limit ?? 20, MAX_LIMIT));

/** Whether a call wrote this argument: a blank, or the offset of the first page, narrows nothing. */
const isWritten = ([name, value]: [string, unknown]): boolean =>
  value !== undefined && value !== null && value !== "" && !(name === "offset" && Number(value) === 0);

/** What says where to read, which of two lists, how many rows and how to show them: no filter. */
const NO_FILTER = new Set(["limit", "session_kind", "application_ids", "include_media", "include_details", "compact"]);

/** Whether a search or list call carries a filter, whatever its name: a name can be typed as a status. */
export const hasFilter = (args: Record<string, unknown> | undefined): boolean =>
  Object.entries(args ?? {}).some((argument) => !NO_FILTER.has(argument[0]) && isWritten(argument));

const notSent = (message: string, field = "application_id"): DiditError =>
  new DiditError({ code: "application_required", field, message: `Nothing was searched: ${message}` });

/** The refusal of a filter that could mean several organizations, with what the caller can open now. */
async function severalOrganizations(orgs: OrgRef[], ordered: boolean): Promise<DiditError> {
  const { readable, leftOutOrganizations, leftOutApplications } = await liveReadableScopes(orgs);
  const choices = scopeChoicesOf(readable);
  const leftOut = leftOutFields(leftOutOrganizations, leftOutApplications).left_out_note;

  return notSent(
    "a search with a filter reads one organization, and this call could mean several. " +
      "Retry the SAME call with the application_id of the one meant" +
      (ordered ? ". " : ", or with only its organization_id to search all its applications. ") +
      "If nothing in the conversation says which, ask the person.\n" +
      (choices.length > 0 ? scopeChoiceLines(choices, readable.some((o) => o.appsError)) : "didit_context_get lists the organizations.") +
      (leftOut ? `\n${leftOut}` : "") +
      // A sign-in for one organization lists that one without a filter too.
      (requestContext.getStore()?.organizationId ? "" : "\nWithout any filter, the newest rows of every organization are listed."),
  );
}

/** The caller's organizations as they are now. Without them no organization can be chosen. */
async function organizationsNow(): Promise<OrgRef[]> {
  try {
    return await getOrgAppMap(true);
  } catch (error) {
    // A sign-in that is gone, a refusal and a throttle say what to do themselves.
    if (error instanceof DiditError && (error.shape.status ?? 500) < 500) throw error;
    throw notSent("your organizations could not be read just now. Retry in a moment, or name both organization_id and application_id.");
  }
}

/**
 * The ONE organization a call with a filter goes to, decided once, before anything is sent, on what the
 * auth service answers now. Every organization that receives a filter can keep it in its own logs, and
 * a filter often names a person. So anything unclear is refused, with what to name, and never answered
 * with an empty result.
 *
 * - Applications named: the organization that has all of them.
 * - Only an organization named: that one, when the caller belongs to it.
 * - Nothing named: the caller's organization, when they have exactly one.
 */
export async function organizationForFilter(args: SearchArgs): Promise<OrgRef> {
  const named = namedApplications(args.application_id, args.application_ids);
  const all = await organizationsNow();
  if (all.length === 0) throw notSent("this sign-in belongs to no organization.", "organization_id");

  const wanted = args.organization_id?.trim().toLowerCase();
  const orgs = wanted ? all.filter((o) => o.orgId.toLowerCase() === wanted) : all;
  if (orgs.length === 0) {
    throw notSent("organization_id is not one of your organizations. didit_context_get lists them; for another one, name its application_id too.", "organization_id");
  }

  if (!named) {
    if (orgs.length > 1) throw await severalOrganizations(orgs, Boolean(args.ordering));

    return orgs[0];
  }
  const holders = orgs
    .map((o) => ({ ...o, apps: o.apps.filter((a) => named.has(a.appId.toLowerCase())) }))
    .filter((o) => o.apps.length > 0);
  const found = new Set(holders.flatMap((o) => o.apps.map((a) => a.appId.toLowerCase())));
  if (found.size < named.size) {
    throw notSent(
      "an application this call names was not found in your organizations" +
        (orgs.some((o) => o.appsError) ? ", and the applications of at least one could not be read" : "") +
        ". Check the id with didit_context_get, or name one application_id together with its organization_id.",
    );
  }
  if (holders.length > 1) throw await severalOrganizations(holders, Boolean(args.ordering));

  return holders[0];
}

async function aggregateSearch(
  listFn: ListFn,
  args: SearchArgs,
  orgResourcePath?: string,
  mergeOrders: ReadonlySet<string> = new Set(),
  sure = { rows: Infinity },
): Promise<any> {
  const { organization_id, application_id, application_ids, limit: rawLimit, ...rawFilters } = args;
  const written = applyRelativeWindow(rawFilters); // last_n_days → date_from/date_to
  const limit = searchLimit(rawLimit);
  const ordered = Boolean(written.ordering); // read before the default order is filled in below
  // The API can answer fewer rows than asked for and have more (a staff page stops at 25): merged in an order,
  // the rows are only sure up to the shortest such list. Both kinds of a session search share `sure`.
  const readRows = (page: any): any[] => {
    const rows = rowsOf(page);
    if (ordered && page?.next) sure.rows = Math.min(sure.rows, rows.length);

    return rows;
  };

  const named = namedApplications(application_id, application_ids);

  // Fully-scoped → a single per-app call, no fan-out.
  if (organization_id && application_id) {
    const page = await runForScope(organization_id, application_id, () =>
      listFn({ ...written, limit }),
    );
    return { results: readRows(page).slice(0, limit), aggregated: false, scanned_apps: 1, skipped_apps: 0 };
  }

  // A call that names an APPLICATION acts in that application only: cut the map to the organization
  // that lists it (when no organization is named) and to that application BEFORE asking the live
  // membership. One question, not one per organization; another organization's auth failure cannot
  // fail the call; and liveReadableScopes judges, and can report in left_out_applications, only a
  // scope the call actually reads (an internal issue review).
  const meantIn = (map: OrgRef[]): OrgRef[] =>
    map
      .filter((o) => {
        if (organization_id && o.orgId !== organization_id) return false;
        return !named || o.apps.some((a) => named.has(a.appId.toLowerCase()));
      })
      .map((o) => (named ? { ...o, apps: o.apps.filter((a) => named.has(a.appId.toLowerCase())) } : o));
  // The dispatcher decided where a filter goes (organizationForFilter): both kinds of a session search
  // read that same answer. Without a decision, several organizations are sent the row limit and nothing else.
  const decided = requestContext.getStore()?.filterOrganization;
  const scopedMap = decided ? [decided] : meantIn(await getOrgAppMap());
  const filtered = Object.entries(written).some(isWritten);
  if (scopedMap.length > 1 && filtered) throw await severalOrganizations(scopedMap, Boolean(written.ordering));
  const filters = scopedMap.length > 1 ? {} : written;
  // Every organization AND application this fan-out is about to read, minus the ones the caller's
  // live membership no longer allows: the map is cached for 60 s, so a removal from an
  // organization, or an application taken off the membership, would otherwise keep returning its
  // rows for up to a minute. One question per organization, in parallel, and no row is fetched
  // from an organization or an application left out.
  const { readable, leftOutOrganizations, leftOutApplications, droppedApps } = await liveReadableScopes(scopedMap);
  // The map is already cut to the application the call named, so no other application's rows can be
  // returned in place of the one asked for (an internal issue review).
  const orgs = readable;
  // A filter with nowhere to go, or without an application it names, is not an empty result.
  if (filtered) {
    const leftOut = leftOutFields(leftOutOrganizations, leftOutApplications).left_out_note;
    if (leftOut && (named || !orgs.some((o) => o.apps.length > 0))) throw notSent(String(leftOut));
    if (!orgs.some((o) => o.apps.length > 0 || o.appsError)) throw notSent("the organization has no application you can open.");
  }
  const asked: string | undefined = filters.ordering;
  const scopes = orgs.flatMap((o) => o.apps.map((a) => ({ orgId: o.orgId, appId: a.appId })));
  // Any other order holds within one application: only the database knows its rules. So does an offset
  // with an order: each of several lists would skip its own rows.
  if (asked && (scopes.length < 2 || !mergeOrders.has(asked) || filters.offset)) {
    if (scopes.length !== 1) {
      const what = mergeOrders.has(asked) && filters.offset ? "ordering with an offset" : "ordering";
      throw new DiditError({ code: "bad_request", message: `${what} works in one application: name only one with application_id.`, field: "ordering" });
    }
    const page = await runForScope(scopes[0].orgId, scopes[0].appId, () => listFn({ ...filters, limit }));

    return { results: readRows(page).slice(0, limit), aggregated: false, scanned_apps: 1, skipped_apps: 0, ...leftOutFields(leftOutOrganizations, leftOutApplications) };
  }

  // Asked for by name: on its own the organization's list goes by `session_number`, which every application counts from 1.
  if (mergeOrders.size > 0) filters.ordering ??= "-created_at";

  // Leaf calls that actually ran, and how many of them a role refused (403). Every scope
  // refused must not read as "no results" — see allDeniedError.
  let leafAttempts = 0;
  let failedLeaves = 0;
  let skipped = 0;
  const denials: DiditError[] = [];
  let firstFailure: DiditError | undefined;
  const noteGap = (error: unknown): void => {
    if (!isScopeGap(error)) throw error;
    skipped++;
    if (isDenied(error)) {
      denials.push(error as DiditError);
    } else if (((error as DiditError).shape.status ?? 0) >= 500) {
      // A 404/405 is that route being absent from this application: empty, not a failure.
      failedLeaves++;
      firstFailure ??= error as DiditError;
    }
  };
  /** No row came back and no scope answered: a permission refusal or a failure, never "empty". */
  const everyLeafFailed = (): DiditError | undefined => {
    if (leafAttempts === 0 || denials.length + failedLeaves !== leafAttempts) return undefined;
    if (denials.length === leafAttempts) return allDeniedError(denials);
    return firstFailure;
  };

  // Per-app fan-out for one org (fallback path / vendor path), tagging rows with org + app.
  const fanOutOrg = async (o: OrgRef): Promise<any[]> => {
    const appBatches = await mapWithConcurrency(o.apps, FANOUT_CONCURRENCY, async (a) => {
      leafAttempts++;
      try {
        const page = await runForScope(o.orgId, a.appId, () => listFn({ ...filters, limit }));
        return readRows(page).map((r) => ({
          ...r,
          organization_id: o.orgId,
          organization_name: o.orgName,
          application_id: a.appId,
          application_name: a.appName,
        }));
      } catch (error) {
        noteGap(error);
        return [] as any[];
      }
    });
    return appBatches.flat();
  };

  // Prefer the org-level endpoint: one query per org, rows already carry app/org attribution.
  // Not for an API key connection: the organization-wide routes only answer to a person, and its
  // one application is exactly what the per-app fan-out below reads.
  if (orgResourcePath && !named && !requestContext.getStore()?.apiKey) {
    let fellBack = 0;
    const batches = await mapWithConcurrency(orgs, FANOUT_CONCURRENCY, async (o) => {
      // A scope that lost an application must take the per-app path: the organization-wide endpoint
      // answers for EVERY application of the organization, one the membership no longer opens
      // included, and the result says nothing was read there. Fan out over the applications it may
      // still open instead (an internal issue review).
      if (droppedApps.get(o.orgId.toLowerCase())?.size) return fanOutOrg(o);
      try {
        const page = await runForScope(o.orgId, undefined, () =>
          apiRequest(orgPath(orgResourcePath, { organizationId: o.orgId }), {
            params: { ...filters, limit },
          }),
        );
        // A scope that lost an application takes the per-app path above instead, so the
        // organization-wide endpoint is only read where every application it answers for is open,
        // and no row of a lost application is fetched.
        return readRows(page).map((r) => ({
          organization_id: o.orgId,
          organization_name: o.orgName,
          ...r,
        }));
      } catch (error) {
        // A revoked token or a bad filter is fatal, and so is a failure with no application known to fall back to.
        if (!isScopeGap(error) || (filtered && o.appsError)) throw error;
        fellBack++;
        return fanOutOrg(o);
      }
    });
    const merged = inOrder(batches.flat(), asked).slice(0, Math.min(limit, sure.rows));
    const fatal = merged.length ? undefined : everyLeafFailed();
    if (fatal) throw fatal;
    return {
      results: merged,
      returned: merged.length,
      aggregated: true,
      scanned_orgs: orgs.length,
      via: fellBack ? `org-endpoint (per-app fallback for ${fellBack} org(s))` : "org-endpoint",
      // An application whose own list could not be read either: its rows are missing.
      ...(skipped > 0 ? { skipped_apps: skipped } : {}),
      ...leftOutFields(leftOutOrganizations, leftOutApplications),
    };
  }

  // No org endpoint (vendor directories) → per-app fan-out across every (org, app) pair.
  const pairs = orgs.flatMap((o) => o.apps.map((a) => ({ o, a })));
  if (filtered && pairs.length === 0) {
    throw notSent("the applications of the organization could not be read. Retry in a moment, or name both organization_id and application_id.");
  }
  const batches = await mapWithConcurrency(pairs, FANOUT_CONCURRENCY, async ({ o, a }) => {
    leafAttempts++;
    try {
      const page = await runForScope(o.orgId, a.appId, () => listFn({ ...filters, limit }));
      return readRows(page).map((r) => ({
        ...r,
        organization_id: o.orgId,
        organization_name: o.orgName,
        application_id: a.appId,
        application_name: a.appName,
      }));
    } catch (error) {
      noteGap(error);
      return [] as any[];
    }
  });
  const merged = inOrder(batches.flat(), asked).slice(0, Math.min(limit, sure.rows));
  const fatal = merged.length ? undefined : everyLeafFailed();
  if (fatal) throw fatal;
  return {
    results: merged,
    returned: merged.length,
    aggregated: true,
    scanned_apps: pairs.length,
    skipped_apps: skipped,
    ...leftOutFields(leftOutOrganizations, leftOutApplications),
  };
}

/** User verifications unless `session_kind` says otherwise; `all` merges both kinds. */
export async function searchSessions(given: SearchArgs): Promise<any> {
  const { args, date_note } = wholeDays(given);
  const answer = await searchSessionKinds(args);

  return date_note ? { ...answer, date_note } : answer;
}

async function searchSessionKinds({ session_kind, ...args }: SearchArgs): Promise<any> {
  assertSessionKindFilters(session_kind, args);
  const sure = { rows: Infinity };
  const search = (kind: "user" | "business") =>
    aggregateSearch((params) => listSessionsOfKind(kind, params), args, SESSION_LIST_PATHS[kind], SESSION_ORDERS, sure);
  if (session_kind !== "all") return search(session_kind ?? "user");
  const { pages, left_out_note } = await bothSessionKinds(search);
  const results = inOrder(pages.flatMap((page) => page.results), args.ordering).slice(0, Math.min(searchLimit(args.limit), sure.rows));
  const notes = [...pages.map((page) => page.left_out_note), left_out_note].filter(Boolean).join(" ");
  // Each kind reads the applications on its own: what either one could not read is missing from the answer.
  const counted = (field: string) => (pages.some((page) => page[field] !== undefined) ? { [field]: Math.max(...pages.map((page) => page[field] ?? 0)) } : {});
  const skipped = pages.reduce((total, page) => total + (page.skipped_apps ?? 0), 0);
  const leftOut = (field: string) => {
    const names = [...new Map(pages.flatMap((page) => page[field] ?? []).map((name: unknown) => [JSON.stringify(name), name])).values()];

    return names.length ? { [field]: names } : {};
  };

  return {
    ...pages[0],
    results,
    returned: results.length,
    ...counted("scanned_apps"),
    ...(pages.some((page) => page.skipped_apps !== undefined) ? { skipped_apps: skipped } : {}),
    ...leftOut("left_out_applications"),
    ...leftOut("left_out_organizations"),
    ...(notes ? { left_out_note: notes } : {}),
  };
}

/** The transaction lists name the window start_date / end_date, take days only, and ignore any other name. */
export async function searchTransactions(args: SearchArgs): Promise<any> {
  const { date_from, date_to, ...filters } = applyRelativeWindow(args);
  const day = (date: unknown) => (typeof date === "string" ? date.slice(0, 10) : undefined);
  // didit_transaction_list spans the applications through here too, with the API's own names.
  const window = { start_date: filters.start_date ?? day(date_from), end_date: filters.end_date ?? day(date_to) };

  return aggregateSearch(listTransactions as ListFn, { ...filters, ...window }, "/transactions/");
}

export async function searchCases(args: SearchArgs): Promise<any> {
  return aggregateSearch(listCases as ListFn, caseListParams(args), "/cases/");
}

/** The vendor lists have no vendor_data filter: their `search` reads it, with the names. */
function vendorSearchArgs({ vendor_data, ...args }: SearchArgs): SearchArgs {
  if (vendor_data === undefined) return args;
  if (args.search !== undefined) {
    throw new DiditError({ code: "bad_request", message: "Pass search or vendor_data, not both.", field: "vendor_data" });
  }

  return { ...args, search: vendor_data };
}

export async function searchVendorUsers(args: SearchArgs): Promise<any> {
  return aggregateSearch(listUsers as ListFn, vendorSearchArgs(args));
}

export async function searchVendorBusinesses(args: SearchArgs): Promise<any> {
  return aggregateSearch(listBusinesses as ListFn, vendorSearchArgs(args));
}

const workflowMatchesId = (w: any, id: string): boolean =>
  w?.uuid === id || w?.workflow_id === id || w?.id === id;

const isWorkflowHit = (wf: any): boolean => Boolean(wf && (wf.uuid || wf.workflow_id));

const VERSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_LABEL_CANDIDATES = 10;
const workflowLabel = (w: any): string => String(w?.workflow_label ?? w?.label ?? "");
/** Letters of every script are kept: a label in Japanese must not read like any other one, or like a blank. */
const slug = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
const candidateLine = (w: any): string => `"${workflowLabel(w)}" → ${w.workflow_id ?? w.uuid}`;

/** Direct per-app probe of the version endpoint (GET /verification-settings/{uuid}/) — finds
 *  version uuids the list endpoint hides (drafts, superseded versions a session may still
 *  reference), tagged with org/app like the list rows. */
async function probeWorkflowDirect(
  pairs: { o: OrgRef; a: AppRef }[],
  workflowId: string,
): Promise<any[]> {
  const hits = await mapWithConcurrency(pairs, FANOUT_CONCURRENCY, async ({ o, a }) => {
    try {
      const wf = await runForScope(o.orgId, a.appId, () => getWorkflow(workflowId));
      return isWorkflowHit(wf)
        ? {
            ...wf,
            organization_id: o.orgId,
            organization_name: o.orgName,
            application_id: a.appId,
            application_name: a.appName,
          }
        : null;
    } catch (error) {
      if (!isScopeGap(error)) throw error; // a revoked token must not read as "not in this app"
      return null; // 404 here just means "not in this app"
    }
  });
  return hits.filter((h) => h !== null);
}

/** The list shows one row per workflow: its live (latest published) version, or its draft when
 *  nothing is published. undefined when that workflow's row was not listed. */
function liveListedVersion(listed: any[], wf: any): any {
  const row = listed.find((r) => Boolean(wf.workflow_id) && r.workflow_id === wf.workflow_id && r.application_id === wf.application_id);

  return row && (isPublishedVersion(row) ? row : null);
}

/** Find workflows (verification-settings) ACROSS every (org, app) in one call. Optionally filter
 *  by `workflow_id` (matches the version uuid OR the stable workflow_id) or `search` (label
 *  substring). Each row is tagged with its org/app — so an agent can locate a workflow by id
 *  without walking dozens of apps. Workflows have no org-level endpoint → per-app fan-out. */
export async function searchWorkflows(args: SearchArgs & { offset?: unknown }): Promise<any> {
  const { organization_id, application_id, application_ids, workflow_id, search, limit: rawLimit } = args;
  const limit = Math.max(1, Math.min(rawLimit ?? 50, MAX_LIMIT));
  // didit_workflow_list answers from here when it spans applications, and it takes `offset`.
  const offset = pageParams({ offset: args.offset }).offset ?? 0;
  const map = await getOrgAppMap();
  // As in aggregateSearch: a call that names an application reads that application only — the map
  // is cut to the organization that lists it (when no organization is named) and to the application
  // before asking the live membership, so one question is asked and left_out_applications names only
  // a scope the call reads. When both ids are named, the application filter still applies: the
  // organization's other applications are not this call's to read (an internal issue review).
  const named = namedApplications(application_id, application_ids);
  const scopedMap = map
    .filter((o) => {
      if (organization_id && o.orgId !== organization_id) return false;
      return !named || o.apps.some((a) => named.has(a.appId.toLowerCase()));
    })
    .map((o) => (named ? { ...o, apps: o.apps.filter((a) => named.has(a.appId.toLowerCase())) } : o));
  // Ask the caller's live membership for each organization before reading it, and leave out the
  // organizations and applications it no longer allows.
  const { readable: orgs, leftOutOrganizations, leftOutApplications } = await liveReadableScopes(scopedMap);
  const pairs = orgs.flatMap((o) => o.apps.map((a) => ({ o, a })));
  let skipped = 0;
  let unfinished = 0;
  let leafAttempts = 0;
  const denials: DiditError[] = [];
  const batches = await mapWithConcurrency(pairs, FANOUT_CONCURRENCY, async ({ o, a }) => {
    leafAttempts++;
    try {
      // Every page: the API lists 20 workflows at a time, and a workflow this search does not
      // see cannot be found by its id or its label.
      const all = await runForScope(o.orgId, a.appId, () => listEveryWorkflow());
      if (!all.complete) unfinished++;
      return all.rows.map((r) => ({
        ...r,
        organization_id: o.orgId,
        organization_name: o.orgName,
        application_id: a.appId,
        application_name: a.appName,
      }));
    } catch (error) {
      if (!isScopeGap(error)) throw error;
      if (isDenied(error)) {
        denials.push(error as DiditError);
      }
      skipped++;
      return [] as any[];
    }
  });
  // Every application refused this role: say so instead of reporting "no workflows".
  if (denials.length > 0 && denials.length === leafAttempts) throw allDeniedError(denials);
  const listed = batches.flat();
  let rows = listed.map((r) => labelWorkflowVersion(r, isPublishedVersion(r) ? r : null));
  if (workflow_id) rows = rows.filter((r) => workflowMatchesId(r, String(workflow_id)));
  if (search) {
    const q = String(search).toLowerCase();
    rows = rows.filter((r) => String(r.workflow_label ?? r.label ?? "").toLowerCase().includes(q));
  }
  // The list endpoint doesn't surface every version uuid (drafts, superseded versions), so
  // when an id search misses the listed rows, probe the version endpoint directly per app
  // before reporting no matches. Every organization asked can keep the id in its own logs, so only a uuid
  // is sent: the endpoint finds nothing else, and what the model typed instead can be a person's name.
  if (rows.length === 0 && VERSION_UUID_RE.test(String(workflow_id ?? "").trim())) {
    rows = (await probeWorkflowDirect(pairs, String(workflow_id))).map((wf) => labelWorkflowVersion(wf, liveListedVersion(listed, wf)));
  }
  const results = rows.slice(offset, offset + limit);
  return {
    results,
    ids_note: WORKFLOW_IDS_NOTE,
    returned: results.length,
    total_matched: rows.length,
    ...(offset ? { offset } : {}),
    aggregated: true,
    scanned_apps: pairs.length,
    skipped_apps: skipped,
    ...(unfinished ? { partly_read_apps: unfinished } : {}),
    unlistable_orgs: orgs.filter((o) => o.appsError).length,
    ...leftOutFields(leftOutOrganizations, leftOutApplications),
  };
}

export interface WorkflowScope {
  organizationId: string;
  applicationId: string;
  workflow: any;
  /** Set when `workflow_id` was a label/slug that resolved to exactly one workflow. */
  resolved_from?: string;
}

const scanGaps = (found: any): string[] =>
  [
    typeof found.left_out_note === "string" ? found.left_out_note : "",
    found.skipped_apps ? `${found.skipped_apps} application(s) returned errors and could not be scanned` : "",
    found.partly_read_apps ? `${found.partly_read_apps} application(s) have more workflows than could be read` : "",
    found.unlistable_orgs ? `the applications of ${found.unlistable_orgs} organization(s) could not be listed` : "",
  ].filter(Boolean);

function notFoundError(workflowId: string, found: any): Error {
  const gaps = scanGaps(found);
  return new Error(
    `Workflow ${workflowId} was not found in any of your applications. ` +
      (gaps.length ? `Caveat: ${gaps.join(", and ")} — the workflow may live there. ` : "") +
      `Run didit_workflow_search to list workflows, or verify you're connected to the right environment (staging vs production).`,
  );
}

/** Zero or several label matches: list the candidates (label → id) so the model picks one
 *  explicitly — the alternative, guessing, is how a wrong workflow gets edited. */
function labelMismatch(label: string, rows: any[], exact: any[]): DiditError {
  const partial = rows.filter((r) => slug(workflowLabel(r)).includes(slug(label)));
  const candidates = (exact.length ? exact : partial.length ? partial : rows).slice(0, MAX_LABEL_CANDIDATES);
  return new DiditError({
    code: "bad_request",
    field: "workflow_id",
    message: exact.length
      ? `Several workflows are labelled "${label}" — pass the workflow_id of the one you mean.`
      : `No workflow is labelled "${label}". workflow_id takes a workflow uuid, not a label or a node id.`,
    hint: candidates.length
      ? `Candidates (label → workflow_id): ${candidates.map(candidateLine).join("; ")}. Ask the user if unsure.`
      : "Run didit_workflow_search to list workflows.",
  });
}

/** A non-uuid `workflow_id` is a label or slug the model typed ("adaptive-age-estimation") or a
 *  node id ("feature_ocr"; prod 1-4 Sep: 36 calls). Resolve by EXACT label/slug match inside the
 *  caller's scope; anything else lists the candidates instead of guessing. */
async function resolveWorkflowByLabel(label: string, organizationId?: string, applicationId?: string): Promise<WorkflowScope> {
  const found = await searchWorkflows({ organization_id: organizationId, application_id: applicationId, limit: MAX_LIMIT });
  const rows: any[] = found.results ?? [];
  const wanted = slug(label);
  const exact = wanted ? rows.filter((r) => slug(workflowLabel(r)) === wanted) : [];
  // An incomplete scan cannot prove the label is unknown — keep the not-found caveat instead.
  if (!exact.length && scanGaps(found).length) throw notFoundError(label, found);
  if (exact.length !== 1) throw labelMismatch(label, rows, exact);
  const [workflow] = exact;
  return { organizationId: workflow.organization_id, applicationId: workflow.application_id, workflow, resolved_from: label };
}

/** Tag a tool result with how a label was resolved, so the model sees which workflow it got. */
export function withWorkflowResolution<R>(result: R, scope: WorkflowScope): R {
  if (!scope.resolved_from || !result || typeof result !== "object" || Array.isArray(result)) return result;
  const { workflow: wf, resolved_from } = scope;
  const workflow_resolved = { from: resolved_from, workflow_id: wf.workflow_id ?? wf.uuid, label: workflowLabel(wf) };
  return { ...result, workflow_resolved } as R;
}

/** Resolve the (org, app) + version row that owns a workflow id, for the graph tools. When the
 *  caller already knows the org/app, a single scoped list avoids the cross-app fan-out. */
export async function resolveWorkflowScope(
  workflowId: string,
  organizationId?: string,
  applicationId?: string,
): Promise<WorkflowScope> {
  // A blank matches no workflow, so it must not pick one: the graph tools write to what this answers.
  pathSegment(workflowId, "workflow_id");
  if (organizationId && applicationId) {
    // a) Direct version fetch — resolves a specific version uuid, including DRAFTs that the list
    //    endpoint doesn't surface (e.g. a draft just created by set_graph).
    try {
      const wf = await runForScope(organizationId, applicationId, () => getWorkflow(workflowId));
      if (isWorkflowHit(wf)) {
        return {
          organizationId,
          applicationId,
          workflow: { ...wf, organization_id: organizationId, application_id: applicationId },
        };
      }
    } catch {
      /* not a settings uuid (likely the stable workflow_id) — try the list next */
    }
    // b) Stable workflow_id → its current/listed version.
    try {
      const page = await runForScope(organizationId, applicationId, async () => (await listEveryWorkflow()).rows);
      const row = rowsOf(page).find((w) => workflowMatchesId(w, workflowId));
      if (row) {
        return {
          organizationId,
          applicationId,
          workflow: { ...row, organization_id: organizationId, application_id: applicationId },
        };
      }
    } catch {
      /* fall through to cross-app fan-out */
    }
  }
  const found = await searchWorkflows({ workflow_id: workflowId, limit: 5 } as SearchArgs);
  const rows: any[] = found.results ?? [];
  // Prefer an exact version-uuid match, else the stable workflow_id match (newest/published).
  const exact = rows.find((r) => r.uuid === workflowId) ?? rows[0];
  if (!exact) {
    if (!VERSION_UUID_RE.test(workflowId)) return resolveWorkflowByLabel(workflowId, organizationId, applicationId);
    throw notFoundError(workflowId, found);
  }
  return { organizationId: exact.organization_id, applicationId: exact.application_id, workflow: exact };
}

// ── The search tools (tools/registry.ts) ──────────────────────────────────
// Each tool declares here what index.ts and permissions.ts used to keep in their name-keyed tables.
// The definitions are listed where these tools always were, so the tool list does not change.
export const SEARCH_TOOLS: readonly RegisteredTool[] = [
  {
    def: {
      name: "didit_session_search",
      description: `Search verification sessions ACROSS ALL your apps and organizations in a single call — the efficient way to answer "my last 5 sessions". Returns newest matches first, each tagged with its organization/application. With several organizations, a filter needs organization_id or application_id.`,
      inputSchema: {
        type: "object" as const,
        properties: {
          status: { type: "string", description: `Filter by session status (${SESSION_STATUSES}). Several statuses separated by commas match any of them, e.g. "Not Started,In Progress".` },
          session_kind: { type: "string", enum: ["user", "business", "all"], description: "KYC (user), KYB (business), or all" },
          workflow_id: { type: "string", description: "Filter by workflow UUID" },
          search: { type: "string", description: SESSION_SEARCH_DESCRIPTION },
          date_from: { type: "string", description: "ISO date lower bound" },
          date_to: { type: "string", description: "ISO date upper bound" },
          ...LAST_N_DAYS_PROP,
          limit: { type: "number", description: "Max results after merging across apps (default 20, max 200)" },
          ...ORG_APP_PROPS,
          ...APPLICATION_IDS_PROP,
          ...SESSION_FILTER_PROPS,
          ...INCLUDE_MEDIA_PROP,
          ...COMPACT_PROP,
        },
      },
    },
    access: "read",
    // GET /organization/{org}/sessions/ → application.py:582; /business-sessions/ takes list:businesses, checked by the API
    permission: ["list:sessions", "read:sessions", "list:businesses", "read:businesses"],
    routingIds: true,
    oneOrganizationPerFilter: true,
    run: (args) => searchSessions(args),
  },
  {
    def: {
      name: "didit_transaction_search",
      description:
        "Search transaction-monitoring (AML) transactions ACROSS ALL your apps and organizations in one call. With several organizations, a filter needs organization_id or application_id. Returns newest first, each tagged with its org/app.",
      inputSchema: {
        type: "object" as const,
        properties: {
          status: { type: "string", description: "Filter by transaction status" },
          search: { type: "string", description: "Free-text search" },
          date_from: { type: "string", description: "ISO date lower bound" },
          date_to: { type: "string", description: "ISO date upper bound" },
          ...LAST_N_DAYS_PROP,
          limit: { type: "number", description: "Max results after merging (default 20, max 200)" },
          ...ORG_APP_PROPS,
          ...APPLICATION_IDS_PROP,
          ...COMPACT_PROP,
        },
      },
    },
    access: "read",
    permission: ["list:transactions", "read:transactions"], // GET /organization/{org}/transactions/ → transactions.py:278
    routingIds: true,
    oneOrganizationPerFilter: true,
    run: (args) => searchTransactions(args),
  },
  {
    def: {
      name: "didit_case_search",
      description:
        "Search case-management cases ACROSS ALL your apps and organizations in one call. With several organizations, a filter needs organization_id or application_id. Returns newest first, each tagged with its org/app.",
      inputSchema: {
        type: "object" as const,
        properties: {
          status: { type: "string", description: "Filter by case status" },
          ...CASE_FILTER_PROPS,
          search: { type: "string", description: "Free-text search" },
          date_from: { type: "string", description: "ISO date lower bound" },
          date_to: { type: "string", description: "ISO date upper bound" },
          ...LAST_N_DAYS_PROP,
          limit: { type: "number", description: "Max results after merging (default 20, max 200)" },
          ...ORG_APP_PROPS,
          ...APPLICATION_IDS_PROP,
          ...COMPACT_PROP,
        },
      },
    },
    access: "read",
    permission: ["list:cases", "read:cases"], // GET /organization/{org}/cases/ → case_management.py:520
    routingIds: true,
    oneOrganizationPerFilter: true,
    run: (args) => searchCases(args),
  },
  {
    def: {
      name: "didit_vendor_user_search",
      description:
        "Find vendor users (your end customers) across an organization's apps in one call — e.g. locate a customer by vendor_data/email/name without knowing which app they're in. With several organizations, a filter needs organization_id or application_id. Each hit is tagged with its org/app.",
      inputSchema: {
        type: "object" as const,
        properties: {
          search: { type: "string", description: "Free-text search (name, email, vendor_data)" },
          vendor_data: { type: "string", description: "Filter by your customer identifier" },
          status: { type: "string", description: "Filter by vendor-user status" },
          date_from: { type: "string", description: "ISO date lower bound" },
          date_to: { type: "string", description: "ISO date upper bound" },
          ...LAST_N_DAYS_PROP,
          limit: { type: "number", description: "Max results after merging (default 20, max 200)" },
          ...ORG_APP_PROPS,
          ...APPLICATION_IDS_PROP,
        },
      },
    },
    access: "read",
    permission: ["list:users", "read:users"], // per-app fan-out over the list endpoint
    routingIds: true,
    oneOrganizationPerFilter: true,
    run: (args) => searchVendorUsers(args),
  },
  {
    def: {
      name: "didit_vendor_business_search",
      description:
        "Find vendor businesses (KYB companies) ACROSS ALL your apps and organizations in one call. With several organizations, a filter needs organization_id or application_id. Each hit is tagged with its org/app.",
      inputSchema: {
        type: "object" as const,
        properties: {
          search: { type: "string", description: "Free-text search (company name, registration number, vendor_data)" },
          vendor_data: { type: "string", description: "Filter by your business identifier" },
          status: { type: "string", description: "Filter by vendor-business status" },
          date_from: { type: "string", description: "ISO date lower bound" },
          date_to: { type: "string", description: "ISO date upper bound" },
          ...LAST_N_DAYS_PROP,
          limit: { type: "number", description: "Max results after merging (default 20, max 200)" },
          ...ORG_APP_PROPS,
          ...APPLICATION_IDS_PROP,
        },
      },
    },
    access: "read",
    permission: ["list:businesses", "read:businesses"], // per-app fan-out over the list endpoint
    routingIds: true,
    oneOrganizationPerFilter: true,
    run: (args) => searchVendorBusinesses(args),
  },
];
