import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { home, writeFileAtomic } from "./paths.js";

/**
 * Adoption of a public GitHub repository you maintain: stars, forks, visitors and clones, kept in one local file.
 * Everything comes from GitHub's own API for a repository you can push to (through the `gh` CLI and its login), so
 * nothing is installed on, or sent from, anyone else's machine. GitHub keeps traffic for 14 days only; each snapshot
 * merges the days it can still see into adoption.json, which keeps them for good.
 */

const DAY = 86400e3;

export interface AdoptionDay { views: number; visitors: number; clones: number; cloners: number }
export interface AdoptionPerson { login: string; at: string }
export interface AdoptionStore {
  repo: string;
  updatedAt: string;
  stars: number;
  forks: number;
  watchers: number;
  /** Open issues and pull requests, as GitHub counts them together. */
  openIssues: number;
  /** GitHub's own totals for its 14-day window at the last snapshot (visitors and cloners are unique across the window, so they are not the sum of the days). */
  window: AdoptionDay;
  /** Per UTC day, every day any snapshot has seen. */
  days: Record<string, AdoptionDay>;
  stargazers: AdoptionPerson[];
  forkers: AdoptionPerson[];
  referrers: Array<{ referrer: string; views: number; visitors: number }>;
  /** Star and fork totals, one row per UTC day a snapshot ran. */
  history: Array<{ day: string; stars: number; forks: number }>;
}

/** One GET against the GitHub API, parsed. `accept` picks a media type (the star timestamps need one). */
export type GitHubGet = (path: string, accept?: string) => any;

export const adoptionPath = () => join(home(), "adoption.json");

export function ghGet(path: string, accept?: string): any {
  try {
    const out = execFileSync("gh", ["api", path, ...(accept ? ["-H", `Accept: ${accept}`] : [])],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, maxBuffer: 32 * 1024 * 1024 });
    return JSON.parse(out);
  } catch (e: any) {
    if (e?.code === "ENOENT") throw new Error("The adoption snapshot needs the GitHub CLI (gh), signed in to an account that can push to the repository.");
    throw new Error(`gh api ${path} failed: ${String(e?.stderr || e?.message || e).trim().split("\n")[0]}`);
  }
}

export function readAdoption(file: string = adoptionPath()): AdoptionStore | undefined {
  try {
    const s = JSON.parse(readFileSync(file, "utf8"));
    return s && typeof s.repo === "string" && typeof s.updatedAt === "string" && s.days && typeof s.days === "object" ? s as AdoptionStore : undefined;
  } catch { return undefined; }
}

const num = (v: unknown) => Number.isFinite(Number(v)) ? Number(v) : 0;

function pages(get: GitHubGet, path: string, accept?: string): any[] {
  const out: any[] = [];
  for (let page = 1; page <= 50; page++) {
    const rows = get(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`, accept);
    if (!Array.isArray(rows)) break;
    out.push(...rows);
    if (rows.length < 100) break;
  }
  return out;
}

/** Ask GitHub for the repository's numbers and merge them over what was stored. Pure but for `get`. */
export function snapshotAdoption(repo: string, prev: AdoptionStore | undefined, get: GitHubGet = ghGet, now: Date = new Date()): AdoptionStore {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`--repo must look like owner/name (got ${JSON.stringify(repo)})`);
  const base = `repos/${repo}`;
  const info = get(base);
  const views = get(`${base}/traffic/views`), clones = get(`${base}/traffic/clones`);
  const kept = prev && prev.repo.toLowerCase() === repo.toLowerCase() ? prev : undefined;
  const days: Record<string, AdoptionDay> = { ...(kept?.days ?? {}) };
  const day = (ts: unknown) => String(ts).slice(0, 10);
  const at = (k: string) => (days[k] ??= { views: 0, visitors: 0, clones: 0, cloners: 0 });
  // The current day is still filling up, so a later snapshot can only raise a day's numbers.
  for (const v of Array.isArray(views?.views) ? views.views : []) {
    const d = at(day(v.timestamp));
    d.views = Math.max(d.views, num(v.count)); d.visitors = Math.max(d.visitors, num(v.uniques));
  }
  for (const c of Array.isArray(clones?.clones) ? clones.clones : []) {
    const d = at(day(c.timestamp));
    d.clones = Math.max(d.clones, num(c.count)); d.cloners = Math.max(d.cloners, num(c.uniques));
  }
  const people = (rows: any[], login: (r: any) => unknown, when: (r: any) => unknown): AdoptionPerson[] => rows
    .map(r => ({ login: String(login(r) ?? ""), at: String(when(r) ?? "") })).filter(p => p.login && !Number.isNaN(Date.parse(p.at)))
    .sort((a, b) => a.at.localeCompare(b.at));
  const stargazers = people(pages(get, `${base}/stargazers`, "application/vnd.github.star+json"), r => r?.user?.login, r => r?.starred_at);
  const forkers = people(pages(get, `${base}/forks?sort=newest`), r => r?.owner?.login, r => r?.created_at);
  const refs = get(`${base}/traffic/popular/referrers`);
  const today = now.toISOString().slice(0, 10);
  const stars = num(info?.stargazers_count), forks = num(info?.forks_count);
  return {
    repo, updatedAt: now.toISOString(), stars, forks, watchers: num(info?.subscribers_count), openIssues: num(info?.open_issues_count),
    window: { views: num(views?.count), visitors: num(views?.uniques), clones: num(clones?.count), cloners: num(clones?.uniques) },
    days: Object.fromEntries(Object.entries(days).sort(([a], [b]) => a.localeCompare(b))),
    stargazers, forkers,
    referrers: (Array.isArray(refs) ? refs : []).map(r => ({ referrer: String(r?.referrer ?? ""), views: num(r?.count), visitors: num(r?.uniques) })).filter(r => r.referrer),
    history: [...(kept?.history ?? []).filter(h => h.day !== today), { day: today, stars, forks }].sort((a, b) => a.day.localeCompare(b.day)),
  };
}

export function saveAdoption(store: AdoptionStore, file: string = adoptionPath()): void {
  writeFileAtomic(file, JSON.stringify(store, null, 2) + "\n");
}

export interface AdoptionSummary {
  repo: string;
  snapshotAt: string;
  stars: number;
  forks: number;
  /** People who starred or forked after `since`. */
  newStars: string[];
  newForks: string[];
  openIssues: number;
  /** GitHub's 14-day window at the snapshot. */
  window: AdoptionDay;
  /** The last full UTC day on record. */
  lastDay?: AdoptionDay & { day: string };
  topReferrer?: { referrer: string; visitors: number };
  /** Days of traffic kept so far, and the first of them. */
  daysKept: number;
  firstDay?: string;
  /** The snapshot is more than 36 hours old: the numbers may be behind. */
  stale: boolean;
}

export function summarizeAdoption(store: AdoptionStore, since: string, now: Date = new Date()): AdoptionSummary {
  const after = (rows: AdoptionPerson[]) => (rows ?? []).filter(p => p.at > since && p.at <= now.toISOString()).map(p => p.login);
  const today = now.toISOString().slice(0, 10);
  const dayKeys = Object.keys(store.days).sort();
  const last = dayKeys.filter(d => d < today).at(-1);
  const top = [...(store.referrers ?? [])].sort((a, b) => b.visitors - a.visitors)[0];
  return {
    repo: store.repo, snapshotAt: store.updatedAt, stars: store.stars, forks: store.forks,
    newStars: after(store.stargazers), newForks: after(store.forkers), openIssues: store.openIssues,
    window: store.window,
    ...(last ? { lastDay: { day: last, ...store.days[last] } } : {}),
    ...(top ? { topReferrer: { referrer: top.referrer, visitors: top.visitors } } : {}),
    daysKept: dayKeys.length, ...(dayKeys[0] ? { firstDay: dayKeys[0] } : {}),
    stale: now.getTime() - Date.parse(store.updatedAt) > 1.5 * DAY,
  };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const list = (names: string[]) => names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
const some = (names: string[], max = 4) => names.length > max ? `${names.slice(0, max).join(", ")} and ${names.length - max} more` : list(names);
const utcDay = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** The summary as one bolded lead and a sentence or two after it: the digest's Adoption line, and the command's own output. */
export function adoptionLine(s: AdoptionSummary): { lead: string; rest: string } {
  const plus = (n: number) => n ? ` (+${n})` : "";
  const rest: string[] = [];
  if (s.newStars.length) rest.push(`New ${s.newStars.length === 1 ? "star" : "stars"} from ${some(s.newStars)}.`);
  if (s.newForks.length) rest.push(`New ${s.newForks.length === 1 ? "fork" : "forks"} by ${some(s.newForks)}.`);
  rest.push(`GitHub's last 14 days: ${plural(s.window.visitors, "visitor")} (${plural(s.window.views, "view")}) and ${plural(s.window.cloners, "unique cloner")} (${plural(s.window.clones, "clone")}; clones include bots and CI).`);
  if (s.lastDay) rest.push(`${utcDay(s.lastDay.day)}: ${plural(s.lastDay.visitors, "visitor")}, ${plural(s.lastDay.cloners, "cloner")}.`);
  if (s.topReferrer) rest.push(`Top referrer: ${s.topReferrer.referrer} (${plural(s.topReferrer.visitors, "visitor")}).`);
  if (s.openIssues) rest.push(`${plural(s.openIssues, "open issue or pull request", "open issues and pull requests")}.`);
  if (s.stale) rest.push(`Snapshot from ${utcDay(s.snapshotAt.slice(0, 10))}: run "openapply adoption" to refresh it.`);
  return { lead: `${plural(s.stars, "star")}${plus(s.newStars.length)} and ${plural(s.forks, "fork")}${plus(s.newForks.length)} on ${s.repo}.`, rest: rest.join(" ") };
}

export function adoptionText(s: AdoptionSummary): string {
  const l = adoptionLine(s);
  return `${l.lead}\n${l.rest}\n${plural(s.daysKept, "day")} of traffic kept${s.firstDay ? ` since ${utcDay(s.firstDay)}` : ""}, in ${adoptionPath()}.\n`;
}
