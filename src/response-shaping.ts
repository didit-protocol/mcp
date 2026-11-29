import { assertBoolean } from "./security";

// Smaller tool results (Anthropic MCP Directory review, 26 Nov 2026). Three opt-in inputs bring back
// what a default result leaves out:
// - `include_details` on didit_org_get_balance: the price catalog and the usage breakdowns;
// - `include_media` on the session list and search: the presigned portrait, selfie, clip and
//   document links on each row (didit_session_get_decision keeps them for one session);
// - `compact` on the high-volume list and search tools: rows cut to identifiers, status, decision,
//   dates, labels and counts.
// They shape the RESULT only: they are taken out of the arguments before the handler runs, so they
// never reach a Didit API query string or body.

export const INCLUDE_DETAILS_PROP = {
  include_details: { type: "boolean", description: "Add the price catalog and usage breakdowns (default false)" },
} as const;

export const INCLUDE_MEDIA_PROP = {
  include_media: { type: "boolean", description: "Keep presigned image, selfie, clip, video and document links (default false)" },
} as const;

export const COMPACT_PROP = {
  compact: { type: "boolean", description: "Rows with only ids, status, decision, dates, labels and counts (default false)" },
} as const;

export const BALANCE_TOOL = "didit_org_get_balance";
export const MEDIA_TOOLS: ReadonlySet<string> = new Set(["didit_session_list", "didit_session_search"]);
export const COMPACT_TOOLS: ReadonlySet<string> = new Set([
  "didit_session_list",
  "didit_session_search",
  "didit_workflow_list",
  "didit_transaction_list",
  "didit_transaction_search",
  "didit_case_list",
  "didit_case_search",
  "didit_vendor_user_list",
  "didit_vendor_business_list",
  "didit_report_list",
]);

export interface ResponseFlags {
  include_details?: boolean;
  include_media?: boolean;
  compact?: boolean;
}

function flagNamesFor(name: string): (keyof ResponseFlags)[] {
  const names: (keyof ResponseFlags)[] = [];
  if (name === BALANCE_TOOL) names.push("include_details");
  if (MEDIA_TOOLS.has(name)) names.push("include_media");
  if (COMPACT_TOOLS.has(name)) names.push("compact");
  return names;
}

/** Takes the tool's own shaping inputs out of its arguments. Other tools' arguments are returned unchanged. */
export function splitResponseFlags<T extends Record<string, unknown> | undefined>(name: string, args: T): { args: T; flags: ResponseFlags } {
  const names = flagNamesFor(name);
  if (!names.length || !args) return { args, flags: {} };
  const rest: Record<string, unknown> = { ...args };
  const flags: ResponseFlags = {};
  for (const flag of names) {
    if (!(flag in rest)) continue;
    const value = rest[flag];
    delete rest[flag];
    assertBoolean(value, flag);
    if (value === true) flags[flag] = true;
  }
  return { args: rest as T, flags };
}

// ── didit_org_get_balance ─────────────────────────────────────────────

/** Objects kept by default: what answers "what is my balance and can I run this". Every scalar is kept too. */
const BALANCE_KEPT_OBJECTS = new Set(["free_credit", "next_steps", "usage_summary", "agent_top_up"]);

function slimBalance(result: unknown): unknown {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const kept: Record<string, unknown> = {};
  const omitted: string[] = [];
  for (const [key, value] of Object.entries(result)) {
    if (value !== null && typeof value === "object" && !BALANCE_KEPT_OBJECTS.has(key)) omitted.push(key);
    else kept[key] = value;
  }
  if (!omitted.length) return result;
  return { ...kept, details_omitted: omitted, details_note: "Pass include_details:true for the price catalog and usage breakdowns listed in details_omitted." };
}

// ── Session media ─────────────────────────────────────────────────────

/** A presigned link: S3 (`X-Amz-Signature`), CloudFront (`Signature=`, `Expires=`) or Google Cloud Storage. */
const SIGNED_URL = /[?&](X-Amz-Signature|X-Amz-Credential|X-Goog-Signature|Signature|Expires)=/i;
/** A link to an image, a video or a document scan. */
const MEDIA_URL = /^https?:\/\/[^?#]+\.(jpe?g|png|webp|gif|heic|heif|bmp|tiff?|mp4|webm|mov|m4v|avi|pdf)([?#]|$)/i;
/** A field that holds an image, selfie, portrait, clip, video or scan, whatever its value. */
const MEDIA_KEY = /(^|_)(portrait|portraits|selfie|selfies|photo|photos|image|images|video|videos|clip|clips|thumbnail|thumbnails|scan|scans|media)(_|$)/i;

function isMediaUrl(value: unknown): boolean {
  return typeof value === "string" && /^https?:\/\//i.test(value) && (SIGNED_URL.test(value) || MEDIA_URL.test(value));
}

function withoutMedia(value: unknown): unknown {
  if (Array.isArray(value)) return value.filter((item) => !isMediaUrl(item)).map(withoutMedia);
  if (!value || typeof value !== "object") return value;
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (isMediaUrl(item)) continue;
    if (MEDIA_KEY.test(key) && typeof item !== "number" && typeof item !== "boolean") continue;
    output[key] = withoutMedia(item);
  }
  return output;
}

// ── Compact rows ──────────────────────────────────────────────────────

const ID_KEY = /^(id|uuid|vendor_data|session_number|txn_id|reference)$|_(id|uuid)$/;
const STATUS_KEY = /status|decision/;
const DATE_KEY = /(_at|_date|_on)$|^date(_|$)/;
const LABEL_KEY = /(^|_)(label|title|name)$/;
const COUNT_KEY = /(^|_)(count|total)(_|$)|_count$/;

function compactRow(row: unknown): unknown {
  if (!row || typeof row !== "object" || Array.isArray(row)) return row;
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    const scalar = value === null || ["string", "number", "boolean"].includes(typeof value);
    const labels = (key === "tags" || key === "labels") && Array.isArray(value);
    if (labels) {
      output[key] = value.map((tag: any) => (tag && typeof tag === "object" ? tag.name ?? tag.label ?? tag.title ?? tag : tag));
    } else if (scalar && (ID_KEY.test(key) || STATUS_KEY.test(key) || DATE_KEY.test(key) || LABEL_KEY.test(key))) {
      output[key] = value;
    } else if (typeof value === "number" && COUNT_KEY.test(key)) {
      output[key] = value;
    }
  }
  return output;
}

/** Rows are the arrays of objects at the top of the result (`results`, a fan-out's own list) or the result itself. */
function compactPage(result: unknown): unknown {
  if (Array.isArray(result)) return result.map(compactRow);
  if (!result || typeof result !== "object") return result;
  return Object.fromEntries(
    Object.entries(result).map(([key, value]) => [
      key,
      Array.isArray(value) && value.some((item) => item && typeof item === "object" && !Array.isArray(item)) ? value.map(compactRow) : value,
    ]),
  );
}

/** The tool's result as its shaping inputs ask for it. A tool without them gets its result back unchanged. */
export function shapeResult(name: string, result: unknown, flags: ResponseFlags): unknown {
  let shaped = result;
  if (name === BALANCE_TOOL && !flags.include_details) shaped = slimBalance(shaped);
  if (MEDIA_TOOLS.has(name) && !flags.include_media) shaped = withoutMedia(shaped);
  if (COMPACT_TOOLS.has(name) && flags.compact) shaped = compactPage(shaped);
  return shaped;
}
