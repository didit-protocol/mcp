// Relative-date convenience. Tools accept `last_n_days` so callers can say "last 15 days"
// without computing ISO dates. Returns a new params object with date_from/date_to filled
// (explicit date_from/date_to always win) and last_n_days stripped.
export function applyRelativeWindow(args: Record<string, any>): Record<string, any> {
  const { last_n_days, ...rest } = args;
  if (last_n_days === undefined || last_n_days === null) return rest;
  const n = Number(last_n_days);
  if (!Number.isFinite(n) || n <= 0) return rest;
  const now = new Date();
  const toIso = (d: Date) => d.toISOString().slice(0, 10); // YYYY-MM-DD
  const from = new Date(now.getTime() - n * 86_400_000);
  return {
    ...rest,
    date_from: rest.date_from ?? toIso(from),
    date_to: rest.date_to ?? toIso(now),
  };
}

const DATE_TIME = /^(\d{4}-\d{2}-\d{2})[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i;

/**
 * The session lists filter by whole days in UTC and refuse a date-time, which is how a model often
 * writes a day. A date-time is read as the UTC day it falls in, and `date_note` says so. Anything else,
 * a day the calendar does not have included, is left as it is for the API to read or refuse.
 */
export function wholeDays(args: Record<string, any>): { args: Record<string, any>; date_note?: string } {
  const out = { ...args };
  const read: string[] = [];
  for (const field of ["date_from", "date_to"]) {
    const text = typeof args[field] === "string" ? args[field].trim().replace(" ", "T") : "";
    const [, day, offset] = DATE_TIME.exec(text) ?? [];
    // JavaScript reads February 29 of any year, as March 1 when there is none.
    if (!day || Number.isNaN(Date.parse(day)) || !new Date(day).toISOString().startsWith(day)) continue;
    // With no offset the time is UTC, not this server's own zone.
    const time = new Date(offset ? text : `${text}Z`);
    if (Number.isNaN(time.getTime())) continue;
    out[field] = time.toISOString().split("T")[0];
    read.push(`${field} ${args[field]} was read as ${out[field]}`);
  }
  if (read.length === 0) return { args: out };

  return { args: out, date_note: `Dates here are whole days in UTC: ${read.join(" and ")}. Check created_at for the exact time.` };
}
