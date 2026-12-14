import { ftsQuery, getDb, getJob, listApplications } from "./db.js";
import { listOutreach } from "./outreach.js";
import { fold } from "./prior.js";
import { loadProfile } from "./profile.js";
import { loadStrategy } from "./strategy.js";
import { loadPack } from "./tailor.js";

/**
 * One search across everything OpenApply keeps: the people in outreach, the strategy's lead companies and their
 * paths, applications (with their notes), saved and per-application answers, the history of each application, and
 * the open roles in the index. It answers "is this person or company anywhere in here?" in one call, and says
 * plainly when the answer is no. Read-only.
 */

export type FindKind = "person" | "company" | "application" | "answer" | "note" | "role";

export interface FindHit {
  kind: FindKind;
  /** Stable key for the hit: outreach id, job id, question text, or company. */
  id: string;
  title: string;
  sub?: string;
  /** Application or outreach status, as stored. */
  status?: string;
  /** Which field matched best (person, company, contact, notes, ...). */
  field: string;
  /** The matched text with a little context, for long fields (notes, messages, answers). */
  snippet?: string;
  score: number;
  jobId?: string;
  outreachId?: number;
  company?: string;
  /** Where the hit was recorded, ISO time, when known. */
  at?: string;
}

export interface FindResult {
  query: string;
  /** The words searched, after folding case and accents (a LinkedIn URL adds its profile slug's words). */
  terms: string[];
  total: number;
  /** Hits per kind before the per-kind cap. */
  counts: Record<FindKind, number>;
  hits: FindHit[];
  /** How many records of each kind were searched, so a miss can say what it covered. */
  searched: { people: number; companies: number; applications: number; answers: number; notes: number; roles: number };
}

export const FIND_ORDER: FindKind[] = ["person", "company", "application", "answer", "note", "role"];

type Field = { name: string; text?: string | null; weight: number; long?: boolean };

const tokens = (s: string) => fold(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** The words of a LinkedIn profile URL's slug ("aakash-parekh-1a2b3c" gives aakash, parekh) and the slug itself. */
export function linkedinSlug(q: string): { slug: string; words: string[] } | undefined {
  const m = q.match(/linkedin\.com\/(?:in|pub)\/([^/?#\s]+)/i);
  if (!m) return undefined;
  let slug: string;
  try { slug = decodeURIComponent(m[1]); } catch { slug = m[1]; }
  slug = fold(slug);
  // LinkedIn adds a numeric or hex id to common names: drop any part with a digit.
  const words = slug.split(/[-_.]+/).filter(w => w && !/\d/.test(w));
  return { slug, words };
}

const ABBREV: Record<string, string[]> = { fde: ["forward", "deployed"], gtm: ["go", "to", "market"] };

/** The ways a query can match: its own words, and for a LinkedIn URL the profile slug (in a contact) or its name words. */
function alternatives(query: string): Array<{ terms: string[]; fields?: string[] }> {
  const li = linkedinSlug(query);
  if (li) {
    const alts: Array<{ terms: string[]; fields?: string[] }> = [{ terms: [li.slug], fields: ["contact"] }];
    if (li.words.length) alts.push({ terms: li.words });
    return alts;
  }
  const t = tokens(query);
  if (!t.length) return [];
  const alts: Array<{ terms: string[]; fields?: string[] }> = [{ terms: t }];
  // Short forms people type for titles: "fde" also finds "Forward Deployed Engineer".
  if (t.some(w => ABBREV[w])) alts.push({ terms: t.flatMap(w => ABBREV[w] ?? [w]) });
  return alts;
}

/** How well one term sits in one folded text: 3 the whole field, 2 a word start, 1 inside a word (inner fields such as a
 *  contact, where "parekh" sits inside "aakashparekh", and 3+ letters only). Elsewhere a word must start with the term. */
function termScore(term: string, text: string, inner = false, whole = false): number {
  if (!text) return 0;
  if (text === term) return 3;
  let i = text.indexOf(term);
  let best = 0;
  while (i >= 0) {
    const wordStart = i === 0 || !/[\p{L}\p{N}]/u.test(text[i - 1]);
    // In long text (notes, messages, answers) the word must end there too: "quest" is not "questions".
    const wordEnd = !whole || i + term.length >= text.length || !/[\p{L}\p{N}]/u.test(text[i + term.length]);
    if (wordStart && wordEnd) return 2;
    if (inner && term.length >= 3) best = 1;
    i = text.indexOf(term, i + 1);
  }
  return best;
}

function snippet(text: string, term: string, room = 70): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const at = fold(flat).indexOf(term);
  if (at < 0 || flat.length <= room * 2) return flat.length > room * 2 ? flat.slice(0, room * 2) + "…" : flat;
  const from = Math.max(0, at - room), to = Math.min(flat.length, at + term.length + room);
  return `${from > 0 ? "…" : ""}${flat.slice(from, to)}${to < flat.length ? "…" : ""}`;
}

/** Score a record: every term must match some field. Returns the best field (for the first term) and a snippet. */
export function scoreFields(fields: Field[], alts: ReturnType<typeof alternatives>): { score: number; field: string; snippet?: string } | undefined {
  const folded = fields.map(f => ({ ...f, f: fold(f.text ?? "") }));
  let best: { score: number; field: string; snippet?: string } | undefined;
  for (const alt of alts) {
    const pool = alt.fields ? folded.filter(f => alt.fields!.includes(f.name)) : folded;
    let total = 0, first: (typeof folded)[number] | undefined, firstTerm = "";
    let ok = true;
    for (const term of alt.terms) {
      let top = 0, where: (typeof folded)[number] | undefined;
      for (const f of pool) {
        const s = termScore(term, f.f, f.name === "contact", !!f.long) * f.weight;
        if (s > top) { top = s; where = f; }
      }
      if (!top) { ok = false; break; }
      total += top;
      if (!first) { first = where; firstTerm = term; }
    }
    if (!ok || !first) continue;
    // Every term in one field (a full name, a company and title) beats the same words spread across fields.
    if (alt.terms.length > 1 && pool.some(f => alt.terms.every(t => termScore(t, f.f, f.name === "contact", !!f.long) > 0))) total *= 1.5;
    if (!best || total > best.score) best = { score: total, field: first.name, ...(first.long ? { snippet: snippet(first.text ?? "", firstTerm) } : {}) };
  }
  return best;
}

const PER_KIND = 8;

const QUIET_EVENTS = ["imported", "outreach", "pack", "draft", "fill", "filled", "status"];

/** An event's text: outcome events keep JSON with a summary line. */
function readable(detail: string): string {
  if (!detail.startsWith("{")) return detail;
  try { const j = JSON.parse(detail); return typeof j?.summary === "string" ? j.summary : detail; } catch { return detail; }
}

export function findEverywhere(query: string, opts: { perKind?: number } = {}): FindResult {
  const q = String(query ?? "").trim().slice(0, 200);
  const alts = alternatives(q);
  const counts = Object.fromEntries(FIND_ORDER.map(k => [k, 0])) as Record<FindKind, number>;
  const searched = { people: 0, companies: 0, applications: 0, answers: 0, notes: 0, roles: 0 };
  const terms = [...new Set(alts.flatMap(a => a.terms))];
  const all: FindHit[] = [];
  const hit = (h: Omit<FindHit, "score" | "field" | "snippet">, fields: Field[]) => {
    const m = scoreFields(fields, alts);
    if (m) all.push({ ...h, ...m });
  };

  // People: every outreach row, drafts included.
  const people = listOutreach();
  searched.people = people.length;

  // Applications, with their jobs.
  const apps = listApplications();
  searched.applications = apps.length;

  // The strategy's lead companies and bench.
  let strategy: ReturnType<typeof loadStrategy>["config"] | undefined;
  try { strategy = loadStrategy().config; } catch { /* unreadable strategy.json: searched as empty */ }
  const leads = strategy?.companies ?? [];
  const bench = strategy?.bench ?? [];
  searched.companies = leads.length + bench.length;

  // Saved answers in the profile, and each application's own answers.
  const saved = Object.entries(loadProfile()?.savedAnswers ?? {});
  searched.answers = saved.length;

  // The roles index: open roles whose title or company match (descriptions would bury a name in noise).
  const fts = alts.length && !linkedinSlug(q) ? ftsQuery(q) : "";
  let roleIds: string[] = [];
  const d = getDb();
  searched.roles = (d.prepare("SELECT count(*) AS n FROM jobs WHERE open = 1").get() as { n: number }).n;
  if (fts) {
    try {
      roleIds = (d.prepare(`SELECT jobs.id FROM jobs JOIN jobs_fts ON jobs_fts.rowid = jobs.rowid
        WHERE jobs_fts MATCH ? AND jobs.open = 1 ORDER BY bm25(jobs_fts, 10.0, 4.0, 2.0, 1.0) LIMIT 200`)
        .all(`{title company} : (${fts})`) as Array<{ id: string }>).map(r => r.id);
    } catch { roleIds = []; }
  }

  // Each application's history (outcome emails, notes logged with a status, outreach events).
  // Machine lines (drafts, fills, pack saves) and outreach lines (the person is listed under People) are left out.
  const events = (d.prepare(`SELECT id, job_id, at, kind, detail FROM events WHERE detail IS NOT NULL AND detail != ''
      AND kind NOT IN (${QUIET_EVENTS.map(() => "?").join(",")})`).all(...QUIET_EVENTS) as Array<{ id: number; job_id: string; at: string; kind: string; detail: string }>)
    .map(e => ({ ...e, detail: readable(e.detail) }));

  searched.notes = events.length;
  if (!alts.length) {
    return { query: q, terms, total: 0, counts, hits: [], searched };
  }

  for (const o of people) {
    hit({ kind: "person", id: String(o.id), outreachId: o.id, title: o.person, company: o.company, jobId: o.jobId, status: o.status, at: o.lastTouchAt,
      sub: [o.role, o.company].filter(Boolean).join(" at ") + (o.channel ? ` · ${o.channel}` : "") },
    [{ name: "person", text: o.person, weight: 5 }, { name: "company", text: o.company, weight: 4 }, { name: "contact", text: o.contact, weight: 4 },
      { name: "role", text: o.role, weight: 2 }, { name: "notes", text: o.notes, weight: 1.5, long: true }, { name: "message", text: o.message, weight: 1, long: true }]);
  }

  for (const c of leads) {
    hit({ kind: "company", id: c.company, title: c.company, company: c.company, sub: [c.seat, c.path && `path: ${c.path}`].filter(Boolean).join(" · ") },
      [{ name: "company", text: c.company, weight: 5 }, { name: "path", text: c.path, weight: 4, long: true }, { name: "seat", text: c.seat, weight: 2 },
        { name: "path note", text: c.pathNote, weight: 1.5, long: true }, { name: "first move", text: c.firstMove, weight: 1, long: true }]);
  }
  for (const c of bench) {
    hit({ kind: "company", id: c.company, title: c.company, company: c.company, sub: "Bench" },
      [{ name: "company", text: c.company, weight: 5 }, { name: "bench note", text: c.note, weight: 1.5, long: true }]);
  }

  const appIds = new Set<string>();
  for (const a of apps) {
    appIds.add(a.jobId);
    const j = a.job;
    hit({ kind: "application", id: a.jobId, jobId: a.jobId, title: j ? `${j.company} · ${j.title}` : a.jobId, company: j?.company, status: a.status,
      at: a.submittedAt ?? a.updatedAt, sub: [j?.location, a.source === "history" ? "imported" : a.source === "offsite" ? "applied outside OpenApply" : ""].filter(Boolean).join(" · ") },
    [{ name: "company", text: j?.company, weight: 4 }, { name: "title", text: j?.title, weight: 3 }, { name: "notes", text: a.notes, weight: 1.5, long: true },
      { name: "job id", text: a.jobId, weight: 1 }]);
    // The application's own answers.
    const pack = loadPack(a.jobId);
    for (const [question, answer] of Object.entries(pack?.answers ?? {})) {
      searched.answers++;
      hit({ kind: "answer", id: `${a.jobId}\u0000${question}`, jobId: a.jobId, company: j?.company, title: question, sub: j ? `${j.company} · ${j.title}` : a.jobId },
        [{ name: "question", text: question, weight: 2 }, { name: "answer", text: answer, weight: 1, long: true }]);
    }
  }
  for (const [question, answer] of saved) {
    hit({ kind: "answer", id: question, title: question, sub: "Saved answer in your profile" },
      [{ name: "question", text: question, weight: 2 }, { name: "answer", text: answer, weight: 1, long: true }]);
  }

  const jobCache = new Map<string, ReturnType<typeof getJob>>();
  const jobOf = (id: string) => { if (!jobCache.has(id)) jobCache.set(id, getJob(id)); return jobCache.get(id); };
  const appNotes = new Map(apps.map(a => [a.jobId, fold(a.notes ?? "")]));
  for (const e of events) {
    // A note saved with the application is already searched there.
    if (e.kind === "note" && appNotes.get(e.job_id)?.includes(fold(e.detail).trim())) continue;
    const m = scoreFields([{ name: e.kind, text: e.detail, weight: 1, long: true }], alts);
    if (!m) continue;
    const j = jobOf(e.job_id);
    all.push({ kind: "note", id: String(e.id), jobId: e.job_id, company: j?.company, at: e.at, title: j ? `${j.company} · ${j.title}` : e.job_id, sub: e.kind, ...m });
  }

  for (const id of roleIds) {
    if (appIds.has(id)) continue; // already listed under Applications
    const j = getJob(id);
    if (!j) continue;
    hit({ kind: "role", id, jobId: id, title: j.title, company: j.company, at: j.postedAt, sub: [j.company, j.location].filter(Boolean).join(" · ") },
      [{ name: "company", text: j.company, weight: 4 }, { name: "title", text: j.title, weight: 3 }]);
  }

  const cap = opts.perKind ?? PER_KIND;
  const hits: FindHit[] = [];
  for (const kind of FIND_ORDER) {
    const mine = all.filter(h => h.kind === kind).sort((x, y) => y.score - x.score || String(y.at ?? "").localeCompare(String(x.at ?? "")));
    counts[kind] = mine.length;
    hits.push(...mine.slice(0, cap));
  }
  return { query: q, terms, total: all.length, counts, hits, searched };
}
