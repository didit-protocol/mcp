import { organizationsWithoutCases } from "./case-release";
import { requestContext } from "./config";
import { organizationIds } from "./orgapp";

// Cases opens one organization at a time (staff releases it; the plan then decides). Until it is
// released the API refuses every case call on every plan, so the case tools could only fail. Once
// the API has said so for every organization of the caller, they are left out of the tool list, and
// they come back by themselves (case-release.ts): nothing is configured here.
//
// Only that certain "not yet" hides them. A plan that is too low keeps them listed (that refusal
// says which plan has Cases), and so does any doubt. A call is never refused here: the API decides.

/** The tool list never waits longer than this for the person's organizations. */
const TIME_LIMIT_MS = 2_000;

/** Work without Cases: the catalog also lists the report templates, which the regulatory reports need. */
const WORKS_WITHOUT_CASES = new Set(["didit_case_catalog_list"]);

/** Not the whole "cases" toolset: its regulatory reports do not need Cases. */
const needsCases = ({ name }: { name: string }): boolean => name.startsWith("didit_case_") && !WORKS_WITHOUT_CASES.has(name);

async function casesClosedEverywhere(): Promise<boolean> {
  // The person's organizations are read by id alone: that marks no activity in any of them, and which
  // applications they hold decides where a later call acts (orgapp.ts), so it is not looked up here.
  const key = requestContext.getStore()?.apiKeyScope;
  const organizations = key ? [key.organizationId] : await organizationIds();

  // Read after the wait: a case call answered meanwhile may have shown the release.
  const closed = organizationsWithoutCases();

  return organizations.length > 0 && organizations.every((id) => closed.has(id.toLowerCase()));
}

/** The names among `tools` that cannot work yet for the caller of the current request context. */
export async function heldTools(tools: readonly { name: string }[]): Promise<ReadonlySet<string>> {
  const held = tools.filter(needsCases).map(({ name }) => name);
  if (held.length === 0 || organizationsWithoutCases().size === 0) return new Set();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), TIME_LIMIT_MS);
  });
  const everywhere = await Promise.race([casesClosedEverywhere().catch(() => false), late]);
  clearTimeout(timer);

  return new Set(everywhere ? held : []);
}
