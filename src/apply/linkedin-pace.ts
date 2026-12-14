import { getDb } from "../db.js";

/** Job ids of LinkedIn postings added with addLinkedInJob: `other:linkedin:<LinkedIn job id>`. */
export const LINKEDIN_PREFIX = "other:linkedin:";
export const isLinkedInJobId = (jobId: string) => jobId.startsWith(LINKEDIN_PREFIX);

const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);
/** Different LinkedIn jobs filled per rolling 24 hours. */
export const linkedInDailyCap = () => num(process.env.OPENAPPLY_LINKEDIN_DAILY, 10);
/** Minutes between fills of two different LinkedIn jobs. Re-filling the same job (after answering a question) is exempt. */
export const linkedInGapMinutes = () => num(process.env.OPENAPPLY_LINKEDIN_GAP_MIN, 4);

/**
 * LinkedIn restricts accounts that move like a bot. OpenApply fills one LinkedIn job at a time, a few minutes apart,
 * and at most a handful a day: no bulk runs. Throws with the wait when a fill would break that pace.
 */
export function assertLinkedInPace(jobId: string, now = Date.now()): void {
  const since = new Date(now - 24 * 3600_000).toISOString();
  const rows = getDb().prepare(
    "SELECT job_id, MAX(at) AS last FROM events WHERE kind = 'filled' AND job_id LIKE ? AND at >= ? GROUP BY job_id",
  ).all(`${LINKEDIN_PREFIX}%`, since) as Array<{ job_id: string; last: string }>;
  const others = rows.filter(r => r.job_id !== jobId);
  const cap = linkedInDailyCap();
  if (!rows.some(r => r.job_id === jobId) && others.length >= cap) {
    throw new Error(`LinkedIn pace: ${others.length} LinkedIn jobs filled in the last 24 hours (limit ${cap}). Try again tomorrow; LinkedIn restricts accounts that apply in bulk.`);
  }
  const gapMs = linkedInGapMinutes() * 60_000;
  const latest = others.map(r => Date.parse(r.last)).sort((a, b) => b - a)[0];
  if (gapMs > 0 && latest && now - latest < gapMs) {
    const wait = Math.ceil((gapMs - (now - latest)) / 60_000);
    throw new Error(`LinkedIn pace: another LinkedIn job was filled ${Math.floor((now - latest) / 60_000)} min ago. Wait about ${wait} more min before the next one.`);
  }
}
