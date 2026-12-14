import { createHash } from "node:crypto";
import { addEvent, getApplication, getDb, getJob } from "./db.js";
import { loadProfile } from "./profile.js";
import { namedInProse, proseNamesRule, voiceCheck } from "./truth.js";
import { VOICE_GUIDE_RULE, voiceGuide } from "./voice-guide.js";
import { loadLessons } from "./lessons.js";
import { clearFeedback, feedbackExamples, listFeedback, recordFeedback, type Verdict, type VoiceFeedback } from "./voice.js";
import type { PersonFlag } from "./scoreboard.js";
import type { ApplicationStatus, Job, Outreach } from "./types.js";

type Row = Record<string, any>;
const now = () => new Date().toISOString();
const DAY = 86400e3;

function rowToOutreach(r: Row): Outreach {
  return {
    id: r.id, company: r.company, jobId: r.job_id ?? undefined, person: r.person,
    role: r.role ?? undefined, channel: r.channel, contact: r.contact ?? undefined,
    message: r.message ?? undefined, sentAt: r.sent_at, status: r.status, followUps: r.follow_ups,
    lastTouchAt: r.last_touch_at, notes: r.notes ?? undefined,
    ...(r.nudge ? { nudge: r.nudge } : {}),
    ...(r.nudges_sent ? { nudgesSent: parseNudges(r.nudges_sent) } : {}),
  };
}

function parseNudges(v: string): Outreach["nudgesSent"] {
  try { const a = JSON.parse(v); return Array.isArray(a) ? a : undefined; } catch { return undefined; }
}

/**
 * The nudge sequence after a first message, as days from the last touch: nudge 1 four days after the note, nudge 2 a
 * week after nudge 1, the final nudge ten days after that (about three weeks in), then no_reply a week after the final.
 */
export const NUDGE_GAPS = [4, 7, 10];
export const CLOSE_AFTER_DAYS = 7;
/** Where a sent row is in the sequence: the next nudge (step of `of`) and when it is due, or when it closes as no_reply. */
export type NextNudge = { step: number; of: number; dueAt: string } | { step: "close"; dueAt: string };

/** Sent and waiting on an answer: the first message went out (sent), or they accepted the connection and have not replied (accepted). Both follow the nudge sequence. */
export const AWAITING: Outreach["status"][] = ["sent", "accepted"];
export const awaiting = (o: Pick<Outreach, "status">) => AWAITING.includes(o.status);

/** The next step for a sent or accepted row; undefined for any other status. */
export function nextNudge(o: Pick<Outreach, "status" | "followUps" | "lastTouchAt">, gaps: number[] = NUDGE_GAPS, closeAfter = CLOSE_AFTER_DAYS): NextNudge | undefined {
  if (!awaiting(o)) return undefined;
  const at = (days: number) => new Date(Date.parse(o.lastTouchAt) + days * DAY).toISOString();
  // an acceptance wants an answer now: the first nudge to someone who just accepted is due on the day they accepted
  // (accepting restarts the clock, see updateOutreach), then the rest of the sequence runs from there
  if (o.status === "accepted" && o.followUps === 0) return { step: 1, of: gaps.length, dueAt: o.lastTouchAt };
  return o.followUps < gaps.length ? { step: o.followUps + 1, of: gaps.length, dueAt: at(gaps[o.followUps]) } : { step: "close", dueAt: at(closeAfter) };
}

export function getOutreach(id: number): Outreach | undefined {
  const r = getDb().prepare("SELECT * FROM outreach WHERE id = ?").get(id) as Row | undefined;
  return r ? rowToOutreach(r) : undefined;
}

export interface LogOutreachInput {
  company: string; jobId?: string; person: string; role?: string; channel: string;
  contact?: string; message?: string; sentAt?: string; notes?: string;
}

function insertOutreach(input: LogOutreachInput, status: Outreach["status"]): Outreach {
  const at = input.sentAt ?? now();
  const res = getDb().prepare(`INSERT INTO outreach (company, job_id, person, role, channel, contact, message,
      sent_at, status, follow_ups, last_touch_at, notes) VALUES (?,?,?,?,?,?,?,?,?, 0, ?, ?)`)
    .run(input.company, input.jobId ?? null, input.person, input.role ?? null, input.channel,
      input.contact ?? null, input.message ?? null, at, status, at, input.notes ?? null);
  const who = `${input.person}${input.role ? ` (${input.role})` : ""} at ${input.company}`;
  if (input.jobId) addEvent(input.jobId, "outreach", status === "draft" ? `draft ready: ${input.channel} to ${who}` : `${input.channel} to ${who}`);
  return getOutreach(Number(res.lastInsertRowid))!;
}

/** Record a touch the user (or agent, with approval) actually made. */
export function logOutreach(input: LogOutreachInput): Outreach {
  return insertOutreach(input, "sent");
}

/**
 * Warm means someone vouched or the user met them: an introduction, a referral, or a person met at an event or in
 * person. It is read from the channel, so a cold note (LinkedIn, email, X) to a stranger at the company is never
 * warm, however soon after the application it went out.
 */
const WARM_CHANNEL = /\b(?:intro(?:duction)?s?|referral|referred|warm|event|in[- ]person)\b/i;
export const isWarm = (o: Pick<Outreach, "channel">) => WARM_CHANNEL.test(o.channel);

export const WARM_KINDS = ["intro", "referral", "event"] as const;
/** What came of a warm intro: still waiting, they replied, it reached a conversation, or it went nowhere. */
export const WARM_OUTCOMES = { waiting: "sent", replied: "replied", conversation: "meeting", no_reply: "no_reply" } as const;
export interface LogWarmInput {
  company: string;
  /** The person at the company (or, when nobody there is known yet, the person who made the intro). */
  person: string;
  /** Who made the introduction or referral, when it was not the person themselves. */
  via?: string;
  /** intro (default), referral, or event (met in person). */
  kind?: (typeof WARM_KINDS)[number];
  /** When it happened: a date (YYYY-MM-DD) or a time. Defaults to now. Past intros take their real date. */
  date?: string;
  outcome?: keyof typeof WARM_OUTCOMES;
  jobId?: string; role?: string; contact?: string; notes?: string;
}

/**
 * Log a warm intro, past or new, in one step. A past one takes its real date and outcome, so it lands in the right
 * week and never starts a nudge sequence it does not need (only "waiting" does).
 */
export function logWarm(input: LogWarmInput): Outreach {
  const company = String(input.company ?? "").trim();
  const person = String(input.person ?? "").trim();
  if (!company || !person) throw new Error("A warm intro needs the company and the person");
  const kind = input.kind ?? "intro";
  if (!WARM_KINDS.includes(kind)) throw new Error(`Unknown kind ${JSON.stringify(kind)}: use one of ${WARM_KINDS.join(", ")}.`);
  const outcome = input.outcome ?? "waiting";
  if (!(outcome in WARM_OUTCOMES)) throw new Error(`Unknown outcome ${JSON.stringify(outcome)}: use one of ${Object.keys(WARM_OUTCOMES).join(", ")}.`);
  let at: string | undefined;
  if (input.date) {
    const d = String(input.date).trim();
    // a plain date is noon UTC that day, so it stays on that calendar day in any US or European time zone
    const ms = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(d) ? `${d}T12:00:00Z` : d);
    if (Number.isNaN(ms)) throw new Error(`Cannot read the date ${JSON.stringify(input.date)}: use YYYY-MM-DD.`);
    if (ms > Date.now() + DAY) throw new Error(`The date ${d} is in the future: log an intro once it has happened.`);
    at = new Date(ms).toISOString();
  }
  if (input.jobId && !getJob(input.jobId)) throw new Error(`Unknown job: ${input.jobId}`);
  const via = String(input.via ?? "").trim();
  const notes = [via && `Introduced by ${via}.`, String(input.notes ?? "").trim()].filter(Boolean).join(" ") || undefined;
  return insertOutreach({ company, person, channel: kind, jobId: input.jobId, role: input.role, contact: input.contact, sentAt: at, notes }, WARM_OUTCOMES[outcome]);
}

/** LinkedIn's connection-request note limit (300 with Premium; free accounts get 200). A LinkedIn draft is that note: the longer ask waits until they accept. */
export const LINKEDIN_NOTE_MAX = 300;
/** Where a LinkedIn note should land, and the most it should run to so it never crowds LinkedIn's hard limit. */
export const LINKEDIN_NOTE_TARGET = 200;
export const LINKEDIN_NOTE_SOFT = 270;
/** The cap an Ask AI redraft must fit for this channel (breathing room under the hard limit), or undefined when none. */
export const draftLimit = (channel: string): number | undefined => /linkedin/i.test(channel) ? LINKEDIN_NOTE_SOFT : undefined;
/** Under this a connection note is almost always "I'm applying for X, would love to connect": nothing personal in it. */
export const LINKEDIN_NOTE_THIN = 160;

/** The rules every draft's text meets, when written and when edited. Returns the voice notes (never blocking). */
function checkDraftMessage(message: string | undefined, channel: string, company: string): string[] {
  if (typeof message !== "string" || !message.trim()) throw new Error("A draft needs the message text");
  const len = message.trim().length;
  if (/linkedin/i.test(channel) && len > LINKEDIN_NOTE_MAX) {
    throw new Error(`A LinkedIn draft is a connection note: ${LINKEDIN_NOTE_MAX} characters max, this one is ${len}. Keep the one line about them and the one line about you, cut the rest; save the ask for after they accept.`);
  }
  const notes = voiceCheck(message, company, "outreach");
  for (const x of namedInProse(message, loadProfile()?.avoidNamesInProse)) notes.push(`The message names ${x.name}: say "${x.sayInstead}" instead`);
  if (/linkedin/i.test(channel) && len < LINKEDIN_NOTE_THIN) {
    notes.push(`Thin note: ${len} of ${LINKEDIN_NOTE_MAX} characters. Use the room: name one specific thing about this person's work or team, then ask one question about it or say one true thing you did that connects to it.`);
  }
  return notes;
}

/**
 * The rules a drafted nudge meets. A nudge on LinkedIn is a message to someone who accepted (or an InMail), not a
 * connection note, so a short one is fine; it still aims for the note's length and is flagged past the soft cap.
 */
function checkNudge(text: string, channel: string, company: string, status: Outreach["status"]): string[] {
  if (!text.trim()) throw new Error("A nudge needs its text");
  const len = text.trim().length;
  const notes = voiceCheck(text, company, "outreach");
  if (/linkedin/i.test(channel) && status === "sent" && THANKS_FOR_CONNECTING.test(text)) {
    notes.push("Thanks them for connecting, but the request is not marked accepted. Mark it Accepted if they did; if it is still pending, this goes as an InMail or email, so drop that line.");
  }
  for (const x of namedInProse(text, loadProfile()?.avoidNamesInProse)) notes.push(`The nudge names ${x.name}: say "${x.sayInstead}" instead`);
  if (/linkedin/i.test(channel) && len > LINKEDIN_NOTE_SOFT) notes.push(`Long for LinkedIn: ${len} characters. Aim for about ${LINKEDIN_NOTE_TARGET}, at most ${LINKEDIN_NOTE_SOFT}.`);
  return notes;
}

const THANKS_FOR_CONNECTING = /\b(?:thanks|thank you)\b[^.!?\n]{0,20}\b(?:connecting|connection|accepting)\b/i;

/** Queue a message for the user to send. It waits in the dashboard until they mark it sent. */
export function draftOutreach(input: Omit<LogOutreachInput, "sentAt">): Outreach & { warnings: string[] } {
  const warnings = checkDraftMessage(input.message, input.channel, input.company);
  return { ...insertOutreach(input, "draft"), warnings };
}

/** The statuses a caller can move a row to. A draft is only ever made by draft_outreach, never by reopening a row. */
const SET_STATUSES: Outreach["status"][] = ["sent", "accepted", "replied", "meeting", "no_reply", "closed"];

/**
 * Change an outreach row. `message` rewrites the text of an unsent draft only (the voice check runs again and its
 * notes come back as `warnings`); a sent message is the record of what went out and is never rewritten. `contact` (profile URL,
 * email or handle) can be set at any status; an empty string clears it.
 */
export function updateOutreach(id: number, patch: { status?: Outreach["status"]; notes?: string; followedUp?: boolean; message?: string; contact?: string; nudge?: string }): Outreach & { warnings?: string[] } {
  const cur = getOutreach(id);
  if (!cur) throw new Error(`No outreach with id ${id}`);
  if (patch.status !== undefined && patch.status !== cur.status) {
    if (patch.status === "draft") {
      throw new Error(`Cannot edit outreach ${id} to ${cur.person} back to a draft: it is ${cur.status}, and a sent message is the record of what went out. Draft a new message instead.`);
    }
    if (!SET_STATUSES.includes(patch.status)) throw new Error(`Unknown status ${JSON.stringify(patch.status)} for outreach ${id}: use one of ${SET_STATUSES.join(", ")}.`);
    // accepted is the step between sent and a reply: only a sent request can be accepted
    if (patch.status === "accepted" && cur.status !== "sent") {
      throw new Error(cur.status === "draft"
        ? `Cannot mark outreach ${id} to ${cur.person} accepted: it was never sent. Mark it sent first.`
        : `Cannot mark outreach ${id} to ${cur.person} accepted: it is already ${cur.status}, past that step.`);
    }
  }
  if (patch.followedUp && cur.status === "draft") {
    throw new Error(`Cannot follow up on an unsent draft: outreach ${id} to ${cur.person} was never sent. Mark it sent first; a follow-up only counts after the first message went out.`);
  }
  let warnings: string[] | undefined;
  if (patch.message !== undefined) {
    if (cur.status !== "draft") {
      throw new Error(cur.status === "closed"
        ? `Cannot edit outreach ${id} to ${cur.person}: it is closed, and only a draft's text can change. Draft a new message instead.`
        : `Cannot edit outreach ${id} to ${cur.person}: it was already sent (${cur.status}), and its message is the record of what went out. Only a draft's text can change; log a follow-up instead.`);
    }
    warnings = checkDraftMessage(patch.message, cur.channel, cur.company);
    if (patch.message !== cur.message) {
      // status = 'draft' in the write too: the MCP server and the dashboard are separate processes on one database.
      const res = getDb().prepare("UPDATE outreach SET message = ? WHERE id = ? AND status = 'draft'").run(patch.message, id);
      if (res.changes === 0) throw new Error(`Cannot edit outreach ${id} to ${cur.person}: it stopped being a draft while this edit was in flight. Only a draft's text can change.`);
      if (cur.jobId) addEvent(cur.jobId, "outreach", `draft edited: ${cur.channel} to ${cur.person} at ${cur.company}${warnings.length ? ` (${warnings.length} voice note${warnings.length > 1 ? "s" : ""})` : ""}`);
    }
  }
  if (patch.nudge !== undefined) {
    if (!awaiting(cur)) {
      throw new Error(`Cannot draft a nudge for outreach ${id} to ${cur.person}: it is ${cur.status}. Nudges follow a sent message that has no reply yet.`);
    }
    if (String(patch.nudge).trim()) warnings = [...(warnings ?? []), ...checkNudge(String(patch.nudge), cur.channel, cur.company, patch.status ?? cur.status)];
  }
  const status = patch.status ?? cur.status;
  const sending = cur.status === "draft" && status === "sent";
  const followUps = cur.followUps + (patch.followedUp ? 1 : 0);
  const accepting = cur.status === "sent" && status === "accepted";
  // sending, a follow-up or an acceptance restarts the nudge clock
  const touch = patch.followedUp || sending || accepting ? now() : cur.lastTouchAt;
  // contact (a profile URL, email or handle) can be added or corrected at any status: it says where to reach the person, not what was sent.
  const contact = patch.contact !== undefined ? (String(patch.contact).trim() || null) : cur.contact ?? null;
  // the drafted nudge: a follow-up sends it (it moves to nudges_sent, the record of what went out); "" clears it
  const drafted = patch.nudge !== undefined ? (String(patch.nudge).trim() || null) : cur.nudge ?? null;
  const sentLog = cur.nudgesSent ?? [];
  const log = patch.followedUp ? [...sentLog, { n: followUps, at: touch, ...(drafted ? { text: drafted } : {}) }] : sentLog;
  const nudge = patch.followedUp ? null : drafted;
  getDb().prepare("UPDATE outreach SET status = ?, notes = ?, follow_ups = ?, last_touch_at = ?, sent_at = ?, contact = ?, nudge = ?, nudges_sent = ? WHERE id = ?")
    .run(status, patch.notes ?? cur.notes ?? null, followUps, touch, sending ? touch : cur.sentAt, contact, nudge, log.length ? JSON.stringify(log) : null, id);
  if (cur.jobId) {
    if (sending) addEvent(cur.jobId, "outreach", `${cur.channel} to ${cur.person} at ${cur.company}`);
    if (patch.status && patch.status !== cur.status && (status === "accepted" || status === "replied" || status === "meeting")) {
      addEvent(cur.jobId, "outreach", `${cur.person} at ${cur.company}: ${status}`);
    }
    if (patch.followedUp) addEvent(cur.jobId, "outreach", `follow-up ${followUps} to ${cur.person}`);
  }
  const out = getOutreach(id)!;
  return warnings ? { ...out, warnings } : out;
}

/** An outreach row with the status (and submit time) of the application it is about, when it is linked to one. */
/** saysApplying: an unsent draft that says "I'm applying" while its application already went in. */
/**
 * notAccepted: a LinkedIn request still pending when its next nudge is due. The sequence then suggests trying someone
 * else at the company (backups, from the row's notes) alongside the nudge.
 */
export type OutreachRow = Outreach & { applicationStatus?: ApplicationStatus; applicationSubmittedAt?: string; onHold?: true; saysApplying?: true; next?: NextNudge; notAccepted?: true; backups?: Backup[] };

/** Someone else at the company to reach, as written in a row's notes ("Backup: Name, Title (linkedin.com/in/x)"). */
export type Backup = { name: string; title?: string; url?: string };

/** "Backup: ", "Backups: ", "Backup if no reply in a week: ", "backup is recruiting: ", "Backup at Acme: ", "Cold alt: ". */
const BACKUP_LEAD = /\b(?:backups?[^:\n.]{0,40}|cold alt):\s*/gi;
const LINKEDIN_IN = /(?:https?:\/\/)?(?:www\.)?linkedin\.com\/in\/[\w%-]+/i;
/** A person's name as notes write one: capitalized words, maybe an initial ("Sam K."). "a recruiter (no name found)" is not one. */
const NAME = /^[A-Z][\p{L}'’-]+(?:\s+[\p{L}'’.-]+){0,3}$/u;

/** Split at `sep` where no parenthesis is open (with afterParen, only right after a closing one). */
function splitTop(s: string, sep: RegExp, afterParen = false): string[] {
  const out: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0) { const m = s.slice(i).match(sep); if (m?.index === 0 && (!afterParen || s[i - 1] === ")")) { out.push(s.slice(start, i)); start = i + m[0].length; i = start - 1; } }
  }
  out.push(s.slice(start));
  return out.map(x => x.trim()).filter(Boolean);
}

/** The text after a backup lead, up to the end of its sentence: a period outside parentheses that is not an initial ("C."), or a line break. */
function backupClause(s: string): string {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (c === "\n") return s.slice(0, i);
    else if (c === "." && depth === 0 && /^(\s|$)/.test(s.slice(i + 1, i + 2)) && !/(^|\s)[A-Z]$/.test(s.slice(Math.max(0, i - 2), i))) return s.slice(0, i);
  }
  return s;
}

/**
 * The backup contacts named in a row's notes, in order, each once: "Backup: Name, Title (linkedin.com/in/x)" or
 * "Backups: Name (Title, linkedin.com/in/x), Name (...)" or several split by ";". Never invents anyone: only what the notes say.
 */
export function backupsFromNotes(notes: string | undefined): Backup[] {
  const out: Backup[] = [];
  const text = notes ?? "";
  for (const lead of text.matchAll(BACKUP_LEAD)) {
    const items = splitTop(backupClause(text.slice(lead.index! + lead[0].length)), /^;\s*/).flatMap(x => splitTop(x, /^,\s*/, true));
    for (const item of items) {
      const paren = item.match(/\(([^)]*)\)/)?.[1] ?? "";
      const [name, ...rest] = splitTop(item.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " "), /^,\s*/);
      if (!name || !NAME.test(name) || out.some(b => b.name === name)) continue;
      const link = item.match(LINKEDIN_IN)?.[0];
      const inParen = paren.split(",").map(x => x.trim()).filter(x => x && !LINKEDIN_IN.test(x) && !/no linkedin|not found|source:/i.test(x));
      const title = rest.length ? rest.join(", ") : inParen.join(", ");
      out.push({ name, ...(title ? { title } : {}), ...(link ? { url: /^https?:/i.test(link) ? link : `https://www.${link.replace(/^www\./i, "")}` } : {}) });
    }
  }
  return out;
}

/** A LinkedIn request still pending (not accepted) whose next nudge is due: time to try someone else as well. */
const pendingTooLong = (o: Outreach, next: NextNudge | undefined, nowIso = new Date().toISOString()) =>
  o.status === "sent" && /linkedin/i.test(o.channel) && !!next && next.step !== "close" && next.dueAt <= nowIso;

/** Wording that is only true before the application goes in. */
const APPLYING = /\b(?:i'm|i’m|i am)\s+applying\b|\b(?:about|planning) to apply\b/i;
const APPLYING_NOTE = "Says 'applying': you already applied";

/** A row whose notes say HOLD (in capitals): a parked draft, never named as the next send. */
export const onHold = (o: Outreach) => /\bHOLD\b/.test(o.notes ?? "");

/** Attach each linked application's status and submit time, looking each job up once, and mark rows on HOLD. */
function withAppStatus(rows: Outreach[]): OutreachRow[] {
  const seen = new Map<string, ReturnType<typeof getApplication>>();
  return rows.map(r => {
    const next = nextNudge(r);
    const backups = r.status === "sent" && /linkedin/i.test(r.channel) ? backupsFromNotes(r.notes) : [];
    const o: OutreachRow = { ...r, ...(onHold(r) ? { onHold: true as const } : {}), ...(next ? { next } : {}),
      ...(pendingTooLong(r, next) ? { notAccepted: true as const } : {}), ...(backups.length ? { backups } : {}) };
    if (!o.jobId) return o;
    if (!seen.has(o.jobId)) seen.set(o.jobId, getApplication(o.jobId));
    const a = seen.get(o.jobId);
    if (!a?.status) return o;
    const stale = o.status === "draft" && POST_SUBMIT.includes(a.status) && APPLYING.test(o.message ?? "") ? { saysApplying: true as const } : {};
    return a.submittedAt ? { ...o, applicationStatus: a.status, applicationSubmittedAt: a.submittedAt, ...stale } : { ...o, applicationStatus: a.status, ...stale };
  });
}

export function listOutreach(filter: { company?: string; status?: Outreach["status"]; jobId?: string } = {}): OutreachRow[] {
  const where: string[] = [];
  const args: any[] = [];
  if (filter.company) { where.push("lower(company) = lower(?)"); args.push(filter.company); }
  if (filter.status) { where.push("status = ?"); args.push(filter.status); }
  if (filter.jobId) { where.push("job_id = ?"); args.push(filter.jobId); }
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  return withAppStatus((getDb().prepare(`SELECT * FROM outreach ${w} ORDER BY last_touch_at DESC, id DESC`).all(...args) as Row[])
    .map(rowToOutreach));
}

/** A draft with the hours left in its application's person window, when the scoreboard flags it as open (due). */
export type ReadyRow = OutreachRow & { windowHoursLeft?: number };

/**
 * Mark each unsent draft whose application is inside the 48-hour person window with the hours left. The window
 * rule is the scoreboard's (computeScoreboard personFlags, state "due"); a flag covers its company's applications
 * and the draft it names.
 */
export function withPersonWindows<T extends OutreachRow>(rows: T[], flags: PersonFlag[]): Array<T & { windowHoursLeft?: number }> {
  const open = flags.filter(f => f.state === "due" && f.hoursLeft !== undefined);
  return rows.map(r => {
    if (r.status !== "draft") return r;
    const f = open.find(f => f.draft?.id === r.id || (!!r.jobId && f.jobIds.includes(r.jobId)));
    return f ? { ...r, windowHoursLeft: f.hoursLeft } : r;
  });
}

/** Ready to send order: drafts inside an open person window first, soonest to close first; then oldest application first, unlinked last. */
export function readyToSendOrder(x: ReadyRow, y: ReadyRow): number {
  return (x.windowHoursLeft ?? Infinity) - (y.windowHoursLeft ?? Infinity) || 0
    || (x.applicationSubmittedAt || "\uffff").localeCompare(y.applicationSubmittedAt || "\uffff");
}

export type DueKind = "send_or_close" | "propose_close" | "propose_no_reply" | "follow_up";
export type DueFollowUp = OutreachRow & { kind: DueKind; daysSinceTouch: number; suggestion: string; waitingOn?: "submit"; dueAt?: string };

/** Application states before it goes in: a note saying "just applied" would not be true yet. */
const PRE_SUBMIT: ApplicationStatus[] = ["saved", "drafted", "filled", "approved", "needs_human"];
/** Application states after it went in: a draft written before then may say something no longer true. */
const POST_SUBMIT: ApplicationStatus[] = ["submitted", "interview", "offer", "ghosted"];
/** Application states that make outreach about the role moot. */
const DEAD: ApplicationStatus[] = ["rejected", "withdrawn"];
const KIND_ORDER: DueKind[] = ["send_or_close", "propose_close", "propose_no_reply", "follow_up"];

/**
 * What needs a decision in outreach, most urgent first:
 * - send_or_close: drafts left unsent for draftDays or more (held while their application is not submitted yet);
 * - propose_close: drafts or sent rows whose application was rejected or withdrawn (any age, never closed here);
 * - follow_up: 'sent' or 'accepted' rows whose next nudge is due on the sequence (NUDGE_GAPS: day 4, a week later, ten days later),
 *   or quiet for `days` or more when a flat gap is given. Sent rows a week past their final nudge are closed as no_reply
 *   (with `readOnly`, they are left alone and listed as propose_no_reply for the user to decide).
 */
export function dueFollowUps(opts: { days?: number; draftDays?: number; maxFollowUps?: number; readOnly?: boolean; gaps?: number[]; closeAfterDays?: number } = {}): DueFollowUp[] {
  const draftDays = opts.draftDays ?? 2;
  const base = opts.days !== undefined ? [opts.days] : opts.gaps?.length ? opts.gaps : NUDGE_GAPS;
  const max = opts.maxFollowUps ?? (opts.days !== undefined ? 3 : base.length);
  const gaps = Array.from({ length: max }, (_, i) => base[Math.min(i, base.length - 1)]);
  const closeAfter = opts.closeAfterDays ?? (opts.days !== undefined ? opts.days : CLOSE_AFTER_DAYS);
  const nowIso = new Date().toISOString();
  const cutoff = (d: number) => new Date(Date.now() - d * DAY).toISOString();
  const open = withAppStatus((getDb().prepare("SELECT * FROM outreach WHERE status IN ('draft', 'sent', 'accepted') ORDER BY last_touch_at, id")
    .all() as Row[]).map(rowToOutreach));
  const due: DueFollowUp[] = [];
  for (const o of open) {
    const daysSinceTouch = Math.floor((Date.now() - Date.parse(o.lastTouchAt)) / DAY);
    if (o.applicationStatus && DEAD.includes(o.applicationStatus)) {
      due.push({ ...o, kind: "propose_close", daysSinceTouch, suggestion: closeSuggestion(o) });
    } else if (o.status === "draft") {
      if (o.lastTouchAt > cutoff(draftDays)) continue;
      const waiting = !!o.applicationStatus && PRE_SUBMIT.includes(o.applicationStatus);
      due.push({ ...o, kind: "send_or_close", daysSinceTouch, suggestion: draftSuggestion(o, daysSinceTouch),
        ...(waiting ? { waitingOn: "submit" as const } : {}) });
    } else {
      const next = nextNudge(o, gaps, closeAfter)!;
      if (next.dueAt > nowIso) continue;
      if (next.step === "close") {
        if (opts.readOnly) due.push({ ...o, next, dueAt: next.dueAt, kind: "propose_no_reply", daysSinceTouch, suggestion: noReplySuggestion(o) });
        else updateOutreach(o.id, { status: "no_reply" });
        continue;
      }
      const stuck = pendingTooLong(o, next, nowIso);
      due.push({ ...o, next, dueAt: next.dueAt, kind: "follow_up", daysSinceTouch, ...(stuck ? { notAccepted: true as const } : {}),
        suggestion: (stuck ? tryElseSuggestion(o, daysSinceTouch) : "") + followUpSuggestion(o, next.of) });
    }
  }
  return due.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind)); // stable: oldest first within a kind
}

function draftSuggestion(o: OutreachRow, age: number): string {
  const what = `The draft to ${o.person} at ${o.company} has waited ${age} day${age === 1 ? "" : "s"} unsent`;
  if (o.applicationStatus && PRE_SUBMIT.includes(o.applicationStatus)) {
    return `${what}. Hold it: the application is ${o.applicationStatus}, not submitted yet. Send it once the application goes in, or close the draft.`;
  }
  if (o.applicationStatus && POST_SUBMIT.includes(o.applicationStatus)) {
    const said = o.saysApplying ? ` ${APPLYING_NOTE}: change that line before sending.` : "";
    return `${what}, and the application is ${o.applicationStatus}: send now. Re-read it first so any timing ("just applied") is still true, or close it.${said}`;
  }
  return `${what}. Send it now or close it; an unsent note does no work.`;
}

function closeSuggestion(o: OutreachRow): string {
  const what = o.status === "draft" ? `the unsent draft to ${o.person}` : `outreach to ${o.person}`;
  return `The ${o.company} application was ${o.applicationStatus}. Close ${what}, or keep it open on purpose if the relationship is worth more than this role.`;
}

function noReplySuggestion(o: Outreach): string {
  return `${o.person} at ${o.company} has not replied after ${o.followUps} follow-ups. Propose closing it as no_reply; close it with update_outreach only if the user agrees.`;
}

function tryElseSuggestion(o: OutreachRow, days: number): string {
  const b = o.backups ?? [];
  const who = b.length ? `Backup${b.length > 1 ? "s" : ""} from your notes: ${b.map(x => x.title ? `${x.name} (${x.title})` : x.name).join("; ")}.`
    : `No backup named in the notes: find one (a recruiter, the hiring manager or a teammate on the role).`;
  return `Not accepted after ${days} days: try someone else at ${o.company} as well. ${who} Draft a connection note to them. `;
}

function followUpSuggestion(o: Outreach, of = NUDGE_GAPS.length): string {
  const n = o.followUps + 1;
  const who = `${o.person} at ${o.company}`;
  const drafted = o.nudge ? " A nudge is drafted: re-read it, send it yourself, then log the follow-up." : "";
  const accepted = o.status === "accepted";
  const linkedin = !/linkedin/i.test(o.channel) ? ""
    : accepted ? " They accepted the connection but have not replied: send it as a LinkedIn message."
    : " The request is still pending: send it as an InMail or by email, or wait a few more days. If they accepted, mark it Accepted.";
  if (n === 1) return accepted
    ? `Reply to ${who} now: they just accepted. Thank them for connecting and ask one specific question about the role or their work. No request for a call. Do not repeat the connection note.${linkedin}${drafted}`
    : `Nudge 1 to ${who}: one new detail (something they shipped or posted, or a line on what you would bring) and one specific question they can answer in a reply. No request for a call. Do not just "bump".${linkedin}${drafted}`;
  if (accepted && n < of) return `Nudge ${n} to ${who}: they accepted but have not answered. Share something concrete you built or learned since, then one specific question they can answer in a reply (a different one from last time).${linkedin}${drafted}`;
  if (n < of) return `Nudge ${n} to ${who}: share something concrete you built or learned since the first note, then one specific question they can answer in a reply (a different one from last time). Or try a different channel.${drafted}`;
  return `Final nudge to ${who}: two lines, leave the door open, no guilt. It is closed as no_reply a week later if quiet.${drafted}`;
}

export interface OutreachBrief {
  company: string;
  job?: { id: string; title: string; url: string; location: string };
  people_to_find: string[];
  channels: string[];
  rules: string[];
  /** ~/.openapply/voice.md, when the user keeps one: how they write, in their own rules. */
  voiceGuide?: string;
  /** ~/.openapply/lessons.md: rules the user kept from their own edits (lessons.ts). */
  lessons?: string[];
  /** Messages the user marked good in the dashboard: the target to write toward. */
  goodMessages?: string[];
  /** Messages the user marked "not quite", with the reason when they gave one: what to steer away from. */
  notQuiteMessages?: Array<{ message: string; reason?: string }>;
  /** The name to sign with: the user's preferred name, else their first name. */
  signOff?: string;
  history: Outreach[];
  existingContacts: Array<{ person: string; role?: string; channel: string; contact?: string; status: string }>;
}

/** Guidance for a human, personal approach. Never invents people or contact details. */
export function outreachBrief(company: string, jobId?: string): OutreachBrief {
  const job: Job | undefined = jobId ? getJob(jobId) : undefined;
  const profile = loadProfile();
  const history = listOutreach({ company });
  const title = job ? ` (${job.title})` : "";

  const people_to_find = [
    `The recruiter or talent partner running this search at ${company}${title}: they own the pipeline and can route you.`,
    `The hiring manager for this role: the person whose problem it solves. They decide, and they answer people who understand their problem.`,
    `An individual contributor on the team you would join: they can tell you what the work is really like and refer you internally.`,
    `A founder or executive, if ${company} has under about 50 people: at that size they usually make hiring calls directly.`,
    `Anyone in your network who already works there or knows someone who does: a warm intro beats every cold route.`,
    "OpenApply does not look people up or scrape LinkedIn. Find names yourself (company page, posts, team page) and tell the agent who and how to reach them.",
  ];
  const channels = [
    "1. In person or at an event (meetups, demo days, conferences): warmest, most memorable.",
    "2. Intro or referral from a mutual connection: ask them to forward a two-line blurb you wrote.",
    "3. Text or DM (X, LinkedIn message) to someone you have a real reason to contact.",
    "4. Email: coldest, but fine when the note is short and specific. Use an address you were given or found yourself.",
  ];
  const rules = [
    "Under 120 words. Short and specific beats polished.",
    `LinkedIn: send a connection request with a note of ${LINKEDIN_NOTE_MAX} characters or fewer (greeting and sign-off count). Make it personal: one specific thing about this person (what they built, wrote or run, from their profile or the team page) or why you are writing them now, then one plain question about their own work that only they could answer, or one true thing you did that connects to it (not both, and no stack of proof points: the note is a hello, not a pitch), then "Would love to connect". "I'm applying for X" alone reads like everyone else's note. Proof goes in a follow-up after they accept.`,
    `Lead with something specific about ${company}'s product or the problem this hire solves, not with yourself.`,
    "One line of relevant evidence: something you built or shipped that maps to their problem.",
    "Name a past employer only if the reader will recognize it; otherwise say the work and the result. A short note has no resume next to it to explain the name.",
    "One concrete ask: a specific question about their own work that they can answer in a reply, or feedback on a small project you built for them. Do not ask a stranger for a call or \"15 minutes\": a call comes up once they have answered.",
    "No AI clichés (\"I hope this finds you well\", \"I'm passionate about\", \"synergy\"). Write it in your own words.",
    "Follow up about once a week, up to 3 times. Each follow-up adds something new (a link, a draft, a thought), never just a bump.",
    "Aim at 2 of 4 parameters (role, stage, geography, industry) and ignore the rest; a targeted list beats a wide one.",
    "Warm intros and referrals beat inbound applications. Apply too, but do not rely on it.",
  ];
  const samples = (profile?.voiceSamples ?? []).filter(s => s.trim());
  if (samples.length) {
    rules.push("Write in the user's voice. Samples of how they write:\n" +
      samples.slice(0, 3).map(s => `- ${s.trim().replace(/\s+/g, " ").slice(0, 300)}`).join("\n"));
  } else {
    rules.push("No voice samples saved yet: ask the user for two or three things they wrote (emails, posts) and save them to the profile before drafting.");
  }
  const guide = voiceGuide();
  if (guide) rules.push(VOICE_GUIDE_RULE);
  let lessons: string[] = [];
  try { lessons = loadLessons(); } catch { /* unreadable lessons file */ }
  if (lessons.length) rules.push("lessons are rules the user approved after editing drafts: follow every one. A draft that breaks one is graded down by the voice panel.");
  const fb = feedbackExamples("outreach");
  if (fb.good.length || fb.notQuite.length) rules.push("goodMessages are messages the user said read well: match their length, shape and kind of ask. notQuiteMessages are ones the user turned down: do not write like them, and fix what the reason names. Take style from both, never facts.");
  const signOff = profile?.preferredName?.trim() || profile?.firstName?.trim() || undefined;
  if (signOff) rules.push(`Sign an email "${signOff}", the name the user goes by (not their legal first name if they gave a preferred one). A LinkedIn note, a DM or a text takes no sign-off: the channel already shows their name.`);
  const namesRule = proseNamesRule(profile?.avoidNamesInProse);
  if (namesRule) rules.push(namesRule);
  if (profile?.story) rules.push(`Personal context the user supplied (use only what is true): ${profile.story.replace(/\s+/g, " ").slice(0, 300)}`);

  return {
    company,
    job: job && { id: job.id, title: job.title, url: job.url, location: job.location },
    people_to_find, channels, rules, ...(guide ? { voiceGuide: guide } : {}), ...(lessons.length ? { lessons } : {}),
    ...(fb.good.length ? { goodMessages: fb.good.map(f => f.text) } : {}),
    ...(fb.notQuite.length ? { notQuiteMessages: fb.notQuite.map(f => ({ message: f.text, ...(f.reason ? { reason: f.reason } : {}) })) } : {}),
    ...(signOff ? { signOff } : {}), history,
    existingContacts: history.map(h => ({ person: h.person, role: h.role, channel: h.channel, contact: h.contact, status: h.status })),
  };
}

/** One row of the user's LinkedIn connections page (linkedin.com/mynetwork/invite-connect/connections/), as read off it. */
export interface Connection { name: string; connectedOn?: string; headline?: string }
export interface ConnectionsReport {
  /** Sent LinkedIn requests now marked accepted. */
  accepted: Array<{ id: number; person: string; company: string; connectedOn?: string }>;
  /** Already accepted, replied or past it: nothing changed. */
  already: Array<{ id: number; person: string; company: string; status: Outreach["status"] }>;
  /** Connections that match no outreach row (old contacts, friends). Only counted. */
  unmatched: number;
  /** A name shared by sent requests at more than one company: left alone for the user to decide. */
  ambiguous: Array<{ name: string; rows: Array<{ id: number; company: string }> }>;
}

/** A name compared loosely: case, accents, punctuation, credentials (", MD") and suffixes (Jr, III) do not count. */
export function nameKey(name: string): string {
  return name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/,.*$/, "").toLowerCase()
    .replace(/\b(?:jr|sr|ii|iii|iv|phd|md|mba)\b\.?/g, " ").replace(/[^a-z\s'-]/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Mark sent LinkedIn requests accepted from the user's connections list. A connection matches a row when the names
 * agree (nameKey); a connection with a headline that names a different company than the row is still a match, since
 * people change jobs, but a name that fits sent rows at two companies is reported as ambiguous and left alone.
 * Forward only: a row already accepted, replied, met, closed or a draft is never changed. Safe to re-run.
 */
export function applyConnections(list: Connection[], opts: { dryRun?: boolean } = {}): ConnectionsReport {
  const rows = (getDb().prepare("SELECT * FROM outreach WHERE channel LIKE '%linkedin%'").all() as Row[]).map(rowToOutreach);
  const report: ConnectionsReport = { accepted: [], already: [], unmatched: 0, ambiguous: [] };
  const seen = new Set<string>();
  for (const c of list) {
    const key = nameKey(String(c?.name ?? ""));
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const mine = rows.filter(o => nameKey(o.person) === key);
    if (!mine.length) { report.unmatched++; continue; }
    const pending = mine.filter(o => o.status === "sent");
    for (const o of mine.filter(o => o.status === "accepted" || o.status === "replied" || o.status === "meeting")) {
      report.already.push({ id: o.id, person: o.person, company: o.company, status: o.status });
    }
    if (!pending.length) continue;
    if (new Set(pending.map(o => o.company.toLowerCase())).size > 1) {
      report.ambiguous.push({ name: c.name, rows: pending.map(o => ({ id: o.id, company: o.company })) });
      continue;
    }
    for (const o of pending) {
      const when = c.connectedOn?.trim();
      if (!opts.dryRun) {
        const line = `${new Date().toISOString().slice(0, 10)}: connected on LinkedIn${when ? ` (${when})` : ""}, no reply yet.`;
        updateOutreach(o.id, { status: "accepted", notes: o.notes ? `${o.notes}\n${line}` : line });
      }
      report.accepted.push({ id: o.id, person: o.person, company: o.company, ...(when ? { connectedOn: when } : {}) });
    }
  }
  return report;
}

/**
 * The user's verdict on a message: "good" (write more like this) or "not_quite" (with why, when they say), or null to
 * take it back. Drafters get the good ones as examples to follow and the others as examples to avoid.
 */
export function rateOutreach(id: number, verdict: Verdict | null, reason?: string, text?: string): { id: number; feedback: VoiceFeedback | null } {
  const o = getOutreach(id);
  if (!o) throw new Error(`No outreach with id ${id}`);
  // a draft that is not the saved message (an Ask AI version the user did not take) is its own example
  const other = text?.trim() && text.trim() !== (o.message ?? "").trim() ? text.trim() : undefined;
  const ref = other ? `${id}:v:${createHash("sha1").update(other).digest("hex").slice(0, 12)}` : String(id);
  if (verdict === null) { clearFeedback("outreach", ref); return { id, feedback: null }; }
  const about = `${o.channel} to ${o.person}${o.role ? ` (${o.role})` : ""} at ${o.company}`;
  const feedback = recordFeedback({ kind: "outreach", ref, about, text: other ?? o.message ?? "", verdict, reason });
  if (!feedback) throw new Error("That row has no message text to rate.");
  return { id, feedback };
}

/** Each row with the user's verdict on its message, when the verdict is about the text as it stands now. */
export function withFeedback<T extends Outreach>(rows: T[]): Array<T & { feedback?: { verdict: Verdict; reason?: string } }> {
  let by = new Map<string, VoiceFeedback>();
  try { by = new Map(listFeedback("outreach").map(f => [f.ref, f])); } catch { /* no database yet */ }
  return rows.map(o => {
    const f = by.get(String(o.id));
    return f && f.text === (o.message ?? "").trim() ? { ...o, feedback: { verdict: f.verdict, ...(f.reason ? { reason: f.reason } : {}) } } : o;
  });
}
