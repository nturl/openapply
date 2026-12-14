import { getDb } from "./db.js";
import { voiceGuide } from "./voice-guide.js";
import { LESSONS_RULE, lessonsBlock } from "./lessons.js";

export { voiceGuide };

/**
 * How the user writes, learned from what they do in the dashboard: an outreach message they edited or sent, a form
 * answer they wrote or rewrote. Each sample keeps the user's text and, when they changed a draft, the draft they
 * changed, so Ask can see what the user fixes in a draft as well as how they sound.
 *
 * Only the dashboard records samples (its HTTP routes are the user's own hands). Agents editing through the MCP
 * tools are not the user's voice and never record one.
 */
export type VoiceKind = "outreach" | "answer";
export interface VoiceSample {
  kind: VoiceKind;
  /** What the text was for: "LinkedIn to Ravin at Credal", or the form question. */
  about: string;
  /** The draft the user changed (an AI draft or an earlier version), when there was one. */
  before?: string;
  /** The user's own text. */
  after: string;
  /** "edited" when the user changed a draft, "sent" when they sent a message as it stood, "written" for their own. */
  how: "edited" | "sent" | "written";
  at: string;
}

const MAX_TEXT = 4000;
const KEEP = 200;
let ready = false;
function table() {
  const d = getDb();
  if (!ready) {
    d.exec(`CREATE TABLE IF NOT EXISTS voice_samples (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL, ref TEXT NOT NULL, about TEXT NOT NULL,
      before TEXT, after TEXT NOT NULL, how TEXT NOT NULL, at TEXT NOT NULL,
      UNIQUE(kind, ref))`);
    ready = true;
  }
  return d;
}

const clean = (s: string | undefined | null) => (typeof s === "string" ? s.trim().slice(0, MAX_TEXT) : "");

/**
 * Remember one piece of the user's writing. One sample per message or question (`ref`): a later edit replaces the
 * text but keeps the first draft it started from, so the sample shows the whole change. A "sent" never overwrites an
 * edit of the same message. Returns false when there is nothing of the user's in it.
 */
export function recordVoice(s: { kind: VoiceKind; ref: string; about: string; before?: string | null; after: string; how: VoiceSample["how"] }): boolean {
  const after = clean(s.after), before = clean(s.before);
  if (!after || (s.how === "edited" && before === after)) return false;
  const d = table();
  const cur = d.prepare("SELECT before, how FROM voice_samples WHERE kind = ? AND ref = ?").get(s.kind, s.ref) as { before: string | null; how: string } | undefined;
  if (cur && s.how === "sent" && cur.how !== "sent") {
    d.prepare("UPDATE voice_samples SET after = ?, at = ? WHERE kind = ? AND ref = ?").run(after, new Date().toISOString(), s.kind, s.ref);
    return true;
  }
  const keepBefore = cur?.before ?? (before || null);
  const how = cur && cur.how === "edited" ? "edited" : s.how;
  d.prepare(`INSERT INTO voice_samples (kind, ref, about, before, after, how, at) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(kind, ref) DO UPDATE SET about = excluded.about, before = ?, after = excluded.after, how = ?, at = excluded.at`)
    .run(s.kind, s.ref, clean(s.about).slice(0, 300), keepBefore, after, how, new Date().toISOString(), keepBefore, how);
  // keep the newest KEEP samples
  d.prepare("DELETE FROM voice_samples WHERE id NOT IN (SELECT id FROM voice_samples ORDER BY at DESC, id DESC LIMIT ?)").run(KEEP);
  return true;
}

/** The newest samples, those of `prefer` first (edits before plain sends), at most `n`. */
export function recentVoice(prefer?: VoiceKind, n = 8): VoiceSample[] {
  const rows = table().prepare("SELECT kind, about, before, after, how, at FROM voice_samples ORDER BY at DESC, id DESC LIMIT 60").all() as any[];
  const rank = (r: any) => (prefer && r.kind !== prefer ? 2 : 0) + (r.how === "sent" ? 1 : 0);
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => rank(a.r) - rank(b.r) || a.i - b.i)
    .slice(0, n)
    .map(({ r }) => ({ kind: r.kind, about: r.about, after: r.after, how: r.how, at: r.at, ...(r.before ? { before: r.before } : {}) }));
}

/** How many samples there are, for the Ask panel's note. */
export function voiceCount(): number {
  return (table().prepare("SELECT count(*) AS n FROM voice_samples").get() as { n: number }).n;
}

/**
 * What the user said about one message: a good one to write more like, or one that is not quite right (with the
 * reason, when they gave one). It keeps the text it was said about, so the example outlives a later edit or the row.
 * One verdict per message; saying it again replaces it.
 */
export type Verdict = "good" | "not_quite";
export interface VoiceFeedback { kind: VoiceKind; ref: string; about: string; text: string; verdict: Verdict; reason?: string; at: string }

let fbReady = false;
function fbTable() {
  const d = getDb();
  if (!fbReady) {
    d.exec(`CREATE TABLE IF NOT EXISTS voice_feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL, ref TEXT NOT NULL, about TEXT NOT NULL,
      text TEXT NOT NULL, verdict TEXT NOT NULL, reason TEXT, at TEXT NOT NULL,
      UNIQUE(kind, ref))`);
    fbReady = true;
  }
  return d;
}
const fbRow = (r: any): VoiceFeedback => ({ kind: r.kind, ref: r.ref, about: r.about, text: r.text, verdict: r.verdict, at: r.at, ...(r.reason ? { reason: r.reason } : {}) });

/** Save the user's verdict on one message. Returns undefined when there is no text to judge. */
export function recordFeedback(f: { kind: VoiceKind; ref: string; about: string; text: string; verdict: Verdict; reason?: string | null }): VoiceFeedback | undefined {
  const text = clean(f.text);
  if (!text) return undefined;
  const reason = clean(f.reason).slice(0, 300) || null, at = new Date().toISOString();
  fbTable().prepare(`INSERT INTO voice_feedback (kind, ref, about, text, verdict, reason, at) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(kind, ref) DO UPDATE SET about = excluded.about, text = excluded.text, verdict = excluded.verdict, reason = excluded.reason, at = excluded.at`)
    .run(f.kind, f.ref, clean(f.about).slice(0, 300), text, f.verdict, reason, at);
  return fbRow({ ...f, text, reason, at });
}

/** Take a verdict back. */
export function clearFeedback(kind: VoiceKind, ref: string): void {
  fbTable().prepare("DELETE FROM voice_feedback WHERE kind = ? AND ref = ?").run(kind, ref);
}

/** Every verdict of one kind, newest first. */
export function listFeedback(kind: VoiceKind): VoiceFeedback[] {
  return (fbTable().prepare("SELECT kind, ref, about, text, verdict, reason, at FROM voice_feedback WHERE kind = ? ORDER BY at DESC, id DESC").all(kind) as any[]).map(fbRow);
}

/** The examples a drafter gets: the newest messages the user marked good, and the newest they turned down. */
export function feedbackExamples(kind: VoiceKind, good = 6, notQuite = 4): { good: VoiceFeedback[]; notQuite: VoiceFeedback[] } {
  let all: VoiceFeedback[] = [];
  try { all = listFeedback(kind); } catch { /* no database yet */ }
  return { good: all.filter(f => f.verdict === "good").slice(0, good), notQuite: all.filter(f => f.verdict === "not_quite").slice(0, notQuite) };
}

/**
 * The voice guide, the samples and the user's verdicts on messages as Ask context blocks, or "" when there are none.
 * Verdicts are outreach messages, so they are left out for form answers (and when `samples` are passed in).
 */
export function voiceBlock(prefer?: VoiceKind, n = 8, samples?: VoiceSample[]): string {
  const guide = voiceGuide();
  let out = guide ? `<voice_guide>\n${guide}\n</voice_guide>\n` : "";
  let list: VoiceSample[] = samples ?? [];
  if (!samples) { try { list = recentVoice(prefer, n); } catch { list = []; } }
  if (list.length) {
    const body = list.map(s => ({
      for: s.about, how: s.how,
      ...(s.before ? { draft_before: s.before } : {}),
      user_text: s.after,
    }));
    out += `<user_writing>\n${JSON.stringify(body, null, 1)}\n</user_writing>\n`;
  }
  if (!samples && prefer !== "answer") {
    const { good, notQuite } = feedbackExamples("outreach");
    if (good.length) out += `<user_marked_good>\n${JSON.stringify(good.map(f => ({ for: f.about, text: f.text })), null, 1)}\n</user_marked_good>\n`;
    if (notQuite.length) out += `<user_marked_not_quite>\n${JSON.stringify(notQuite.map(f => ({ for: f.about, text: f.text, ...(f.reason ? { reason: f.reason } : {}) })), null, 1)}\n</user_marked_not_quite>\n`;
  }
  if (!samples && prefer !== "answer") {
    try { out += lessonsBlock(); } catch { /* unreadable lessons file */ }
  }
  return out;
}

export const VOICE_RULE = "voice_guide, when given, describes how the user writes: follow it over your own habits. user_writing holds text the user wrote, edited or sent themselves, newest first. Write the way it does: its length, openings, sign-off, punctuation and word choice. Where a draft_before sits next to user_text, the difference is what the user fixes in drafts like yours: make those fixes before they have to. Take only style from these samples, never facts: each was about something else. The guide's Never section is a hard rule. With or without a guide: no em dashes, never \"honestly\" or \"the honest answer\", and none of the phrases a model reaches for (I hope this finds you well, passionate, thrilled, leverage, delve, hit the ground running, drive impact). Where you want one of those, put the fact underneath: a number, a name, or a thing the user built. A draft that breaks this is flagged and sent back. user_marked_good holds messages the user said read well: they are the target, so match their length, shape and kind of ask. user_marked_not_quite holds messages the user turned down, with the reason when they gave one: do not write like them, and fix what the reason names. Like the samples, both give style only, never facts. " + LESSONS_RULE;
