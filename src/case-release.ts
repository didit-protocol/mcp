// Which organizations the API says Cases is not open for yet, learned from its answers to the case
// calls people make. Nothing here sends a request: a request made only to find out would mark the
// person as active in the organization, and would stand in its audit log as a case read nobody made.
//
// It imports nothing, so config.ts can report every answer to it.

/** How the API refuses Cases itself before its release, whatever the plan (its `applications/services/case_entitlement.py`). */
const NOT_OPEN_YET = /^Case management is not available for this organization yet/i;
/** Every plan or release refusal carries this code; any other wording of it means Cases itself is released. */
const PLAN_REFUSAL = "plan_upgrade_required";
/** A release shows at the latest after this time, or with the first case call that is answered. */
const REMEMBERED_MS = 60 * 60_000;
const MAX_REMEMBERED = 5_000;

const CASE_PATH = /^\/organization\/([^/]+)\/(application\/[^/]+\/)?cases\//;

/** Per organization, the answer to the latest call: `asked` counts the calls as they are sent. */
const remembered = new Map<string, { closed: boolean; until: number; asked: number }>();
let calls = 0;

function dropExpired(): void {
  const now = Date.now();
  for (const [organization, { until }] of remembered) if (until <= now) remembered.delete(organization);
}

/** For tests. */
export function forgetCaseAnswers(): void {
  remembered.clear();
}

/** Call before a request to the verification API is sent; report its answer to what this returns (nothing for any other path). */
export function caseCall(path: string): ((status: number, body: any) => void) | undefined {
  const [, named, ofOneApplication] = CASE_PATH.exec(path) ?? [];
  if (!named) return undefined;
  const organization = named.toLowerCase();
  const asked = ++calls;

  return (status, body) => {
    const refusedByPlan = status === 403 && body?.code === PLAN_REFUSAL;
    // A conflict (a second case about the same person) is found only after the release check. It carries no code.
    const answered = (status >= 200 && status <= 299) || status === 409;
    // A role, a lost sign-in or a failure says nothing about the release.
    if (!refusedByPlan && !answered) return;
    // Nor does an empty organization-wide list: a member who can open no application gets one before the release too.
    if (answered && !ofOneApplication && !body?.results?.length) return;
    dropExpired();
    // The calls are answered in any order: an older one never replaces what a newer one was told.
    if ((remembered.get(organization)?.asked ?? 0) > asked) return;
    if (remembered.size >= MAX_REMEMBERED) remembered.clear();
    remembered.set(organization, { closed: refusedByPlan && NOT_OPEN_YET.test(String(body.detail)), until: Date.now() + REMEMBERED_MS, asked });
  };
}

/** The organizations whose latest answer said Cases is not open yet. */
export function organizationsWithoutCases(): ReadonlySet<string> {
  dropExpired();

  return new Set([...remembered].filter(([, { closed }]) => closed).map(([organization]) => organization));
}
