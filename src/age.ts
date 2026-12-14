import type { Job } from "./types.js";

/** Past this many days a posting is stale: Matches score it lower, Search sorts it lower, and every view notes it. */
export const STALE_DAYS = 60;

/** days is fractional; undefined when the row has neither date. */
export type PostingAge = { days?: number; stale: boolean; note?: string };

/**
 * The one posting-age rule. Age runs from the posted date, else the date OpenApply first saw the role. A role off its
 * board at the last sync is stale whatever its age; imported history rows (ats "other") were never on a board and never are.
 */
export function postingAge(j: Partial<Pick<Job, "postedAt" | "firstSeen" | "open" | "ats">>, now = Date.now()): PostingAge {
  const from = j.postedAt ?? j.firstSeen;
  const t = from ? Date.parse(from) : NaN;
  const days = Number.isNaN(t) ? undefined : Math.max(0, (now - t) / 86400e3);
  const at = days === undefined ? {} : { days };
  if (j.ats === "other") return { ...at, stale: false };
  if (j.open === false) return { ...at, stale: true, note: "No longer on the board" };
  if (days === undefined || days <= STALE_DAYS) return { ...at, stale: false };
  const months = Math.floor(days / 30);
  return { days, stale: true, note: `${j.postedAt ? "Posted" : "First seen"} ${months} month${months === 1 ? "" : "s"} ago, may be closed` };
}
