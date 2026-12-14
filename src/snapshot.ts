import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import { closeMissing, getDb, HISTORY_JOB, kvSet, LAST_FULL_SYNC_KEY, upsertJobs } from "./db.js";
import type { Ats, NormalizedJob } from "./types.js";

/**
 * A shared job index: one person (or a scheduled CI job) runs the full sync and exports the open roles as gzipped
 * NDJSON; everyone else imports that file instead of crawling 8,700+ boards themselves. Line 1 is a header, every
 * other line one posting as the sources normalize it (descriptions are the stored snippets; the full text is still
 * fetched on demand). Importing closes the roles a board no longer lists, as a live sync would.
 */
export const SNAPSHOT_VERSION = 1;
export interface SnapshotHeader { kind: "openapply-index"; version: number; createdAt: string; jobs: number }
export interface ImportReport { jobs: number; newJobs: number; closed: number; boards: number; createdAt: string; ms: number }

type Row = Record<string, any>;
const BATCH = 2000;

function rowToNormalized(r: Row): NormalizedJob {
  return {
    id: r.id, ats: r.ats as Ats, boardSlug: r.board_slug, company: r.company, title: r.title, location: r.location,
    remote: !!r.remote, description: r.description, descriptionComplete: !!r.desc_full, url: r.url, applyUrl: r.apply_url,
    department: r.department ?? undefined, employmentType: r.employment_type ?? undefined,
    salaryMin: r.salary_min ?? undefined, salaryMax: r.salary_max ?? undefined, salaryCurrency: r.salary_currency ?? undefined,
    postedAt: r.posted_at ?? undefined,
  };
}

/** Write every open, indexed role (never applications, history placeholders, or anything about the user) to `file`. */
export async function exportSnapshot(file: string): Promise<SnapshotHeader> {
  const d = getDb();
  const count = (d.prepare(`SELECT count(*) AS n FROM jobs WHERE open = 1 AND NOT (${HISTORY_JOB})`).get() as Row).n as number;
  const header: SnapshotHeader = { kind: "openapply-index", version: SNAPSHOT_VERSION, createdAt: new Date().toISOString(), jobs: count };
  const rows = d.prepare(`SELECT * FROM jobs WHERE open = 1 AND NOT (${HISTORY_JOB}) ORDER BY rowid`).iterate() as Iterable<Row>;
  async function* lines() {
    yield JSON.stringify(header) + "\n";
    for (const r of rows) yield JSON.stringify(rowToNormalized(r)) + "\n";
  }
  await pipeline(Readable.from(lines()), createGzip(), createWriteStream(file, { mode: 0o644 }));
  return header;
}

async function open(source: string): Promise<Readable> {
  if (/^https:\/\//i.test(source)) {
    const res = await fetch(source, { redirect: "follow", signal: AbortSignal.timeout(10 * 60_000) });
    if (!res.ok || !res.body) throw new Error(`Could not download the index: HTTP ${res.status} from ${source}`);
    return Readable.fromWeb(res.body as any);
  }
  if (/^[a-z]+:\/\//i.test(source)) throw new Error("Only https:// URLs or local files can be imported");
  if (!existsSync(source)) throw new Error(`No such file: ${source}`);
  return createReadStream(source);
}

const valid = (j: any): j is NormalizedJob => j && typeof j.id === "string" && typeof j.ats === "string" && j.ats !== "other"
  && typeof j.boardSlug === "string" && typeof j.title === "string" && typeof j.company === "string" && typeof j.url === "string";

/** Load a snapshot from a local .ndjson.gz file or an https URL into the local index. */
export async function importSnapshot(source: string, opts: { onProgress?: (jobs: number) => void } = {}): Promise<ImportReport> {
  const t0 = Date.now();
  const input = (await open(source)).pipe(createGunzip());
  const rl = createInterface({ input, crlfDelay: Infinity });
  let header: SnapshotHeader | undefined;
  const seen = new Map<string, string[]>();
  let batch: NormalizedJob[] = [];
  const r: ImportReport = { jobs: 0, newJobs: 0, closed: 0, boards: 0, createdAt: "", ms: 0 };
  const flush = () => { if (batch.length) { r.newJobs += upsertJobs(batch); batch = []; opts.onProgress?.(r.jobs); } };
  for await (const line of rl) {
    if (!line.trim()) continue;
    const v = JSON.parse(line);
    if (!header) {
      if (v?.kind !== "openapply-index") throw new Error("Not an OpenApply index file");
      if (v.version > SNAPSHOT_VERSION) throw new Error(`Index file version ${v.version} is newer than this OpenApply understands; update OpenApply`);
      header = v as SnapshotHeader;
      continue;
    }
    if (!valid(v)) continue;
    const key = `${v.ats}\u0000${v.boardSlug}`;
    (seen.get(key) ?? seen.set(key, []).get(key)!).push(v.id);
    batch.push(v);
    r.jobs++;
    if (batch.length >= BATCH) flush();
  }
  flush();
  if (!header) throw new Error("The index file is empty");
  for (const [key, ids] of seen) {
    const [ats, slug] = key.split("\u0000");
    r.closed += closeMissing(ats, slug, ids);
  }
  r.boards = seen.size;
  r.createdAt = header.createdAt;
  // The index is as fresh as the snapshot, not as the import: autosync reads this to decide when to refresh.
  if (r.jobs > 0) kvSet(LAST_FULL_SYNC_KEY, header.createdAt);
  r.ms = Date.now() - t0;
  return r;
}
