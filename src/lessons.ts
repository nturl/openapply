/**
 * Outreach lessons: what the user's own edits taught, as short rules every outreach drafter and the voice panel read.
 *
 * Two parts:
 *   ~/.openapply/lessons.md   the kept lessons, one "- " bullet each. Plain Markdown: the user can open it, edit a
 *                             line or delete one, and the next draft reads the file as it stands.
 *   lesson_proposals (db)     lessons a model proposed from an edit or a "Not quite" reason. They wait here until the
 *                             user keeps or drops each one. Nothing reaches lessons.md without that click.
 *
 * No model call lives here (voice-panel.ts proposes), so voice.ts can read the file without an import cycle.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getDb } from "./db.js";
import { home } from "./paths.js";

const MAX_LESSON = 240;
const MAX_FILE = 12_000;
const HEADER = "# Outreach lessons\n\nLearned from your edits to drafts. Every outreach drafter and the voice panel read this file. Edit or delete any line.\n\n";

export function lessonsFile(): string { return process.env.OPENAPPLY_LESSONS || join(home(), "lessons.md"); }

/** The kept lessons, in file order. */
export function loadLessons(): string[] {
  const file = lessonsFile();
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").slice(0, MAX_FILE).split("\n")
    .map(l => /^\s*[-*]\s+(.+)$/.exec(l)?.[1].trim()).filter((l): l is string => !!l);
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "").replace(/\s+/g, " ").trim();
const cleanLesson = (s: string) => s.replace(/\s+/g, " ").replace(/^[-*\s]+/, "").trim().slice(0, MAX_LESSON);

/** Add one lesson to the end of lessons.md (made with a short header if new). False when it is already there. */
export function addLesson(text: string): boolean {
  const lesson = cleanLesson(text);
  if (!lesson) return false;
  if (loadLessons().some(l => norm(l) === norm(lesson))) return false;
  const file = lessonsFile();
  mkdirSync(dirname(file), { recursive: true });
  const cur = existsSync(file) ? readFileSync(file, "utf8") : HEADER;
  writeFileSync(file, `${cur.replace(/\s*$/, "\n")}- ${lesson}\n`);
  return true;
}

/** The lessons as one context block for a drafter or a judge, or "" when there are none. */
export function lessonsBlock(): string {
  const list = loadLessons();
  return list.length ? `<outreach_lessons>\n${list.map(l => `- ${l}`).join("\n")}\n</outreach_lessons>\n` : "";
}

export const LESSONS_RULE = "outreach_lessons are rules the user approved after editing drafts like this one. Each is a hard rule: a draft that breaks one gets sent back.";

export interface LessonProposal {
  id: number; lesson: string; why?: string;
  /** What it was learned from: "edit to Ann at Acme". */
  source: string;
  before?: string; after?: string;
  status: "pending" | "kept" | "dropped"; at: string;
}

let ready = false;
function table() {
  const d = getDb();
  if (!ready) {
    d.exec(`CREATE TABLE IF NOT EXISTS lesson_proposals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lesson TEXT NOT NULL, why TEXT, source TEXT NOT NULL, source_key TEXT NOT NULL,
      before TEXT, after TEXT, status TEXT NOT NULL DEFAULT 'pending', at TEXT NOT NULL)`);
    d.exec("CREATE INDEX IF NOT EXISTS lesson_proposals_key ON lesson_proposals(source_key)");
    ready = true;
  }
  return d;
}
const row = (r: any): LessonProposal => ({
  id: r.id, lesson: r.lesson, source: r.source, status: r.status, at: r.at,
  ...(r.why ? { why: r.why } : {}), ...(r.before ? { before: r.before } : {}), ...(r.after ? { after: r.after } : {}),
});

/** One key per change a lesson can come from, so the same edit (or reason) is never sent to the model twice. */
export function changeKey(before: string | undefined, after: string | undefined, reason?: string): string {
  return createHash("sha1").update(`${before ?? ""}\u0000${after ?? ""}\u0000${reason ?? ""}`).digest("hex").slice(0, 16);
}

/** Whether lessons were already proposed from this change. */
export function proposedFrom(key: string): boolean {
  return !!table().prepare("SELECT 1 FROM lesson_proposals WHERE source_key = ? LIMIT 1").get(key);
}

/**
 * Save proposals for the user to keep or drop. A lesson already kept, or already waiting, is skipped. With no lesson
 * left, a "dropped" marker row is written so the change is not proposed from again.
 */
export function saveProposals(list: Array<{ lesson: string; why?: string }>, from: { source: string; key: string; before?: string; after?: string }): LessonProposal[] {
  const d = table();
  const have = new Set([...loadLessons(), ...listProposals().map(p => p.lesson)].map(norm));
  const at = new Date().toISOString();
  const out: LessonProposal[] = [];
  for (const p of list) {
    const lesson = cleanLesson(p.lesson);
    if (!lesson || have.has(norm(lesson))) continue;
    have.add(norm(lesson));
    const r = d.prepare("INSERT INTO lesson_proposals (lesson, why, source, source_key, before, after, status, at) VALUES (?,?,?,?,?,?, 'pending', ?)")
      .run(lesson, p.why?.trim().slice(0, 300) || null, from.source.slice(0, 200), from.key, from.before ?? null, from.after ?? null, at);
    out.push(row(d.prepare("SELECT * FROM lesson_proposals WHERE id = ?").get(Number(r.lastInsertRowid))));
  }
  if (!out.length) d.prepare("INSERT INTO lesson_proposals (lesson, source, source_key, status, at) VALUES ('', ?, ?, 'dropped', ?)").run(from.source.slice(0, 200), from.key, at);
  return out;
}

/** Proposals waiting for the user, newest first. */
export function listProposals(): LessonProposal[] {
  return (table().prepare("SELECT * FROM lesson_proposals WHERE status = 'pending' ORDER BY at DESC, id DESC").all() as any[]).map(row);
}

/**
 * The user's call on one proposal. keep: true writes it to lessons.md (as `text` when they reworded it); false drops
 * it. Only the user decides: the dashboard's Keep / Drop, or an agent passing on what the user said.
 */
export function decideProposal(id: number, keep: boolean, text?: string): { id: number; status: "kept" | "dropped"; lesson: string; lessons: string[] } {
  const d = table();
  const cur = d.prepare("SELECT * FROM lesson_proposals WHERE id = ?").get(id) as any;
  if (!cur || !cur.lesson) throw new Error(`No lesson proposal with id ${id}`);
  if (cur.status !== "pending") throw new Error(`Lesson ${id} was already ${cur.status}`);
  const lesson = cleanLesson(text?.trim() ? text : cur.lesson);
  if (keep) addLesson(lesson);
  const status = keep ? "kept" : "dropped";
  d.prepare("UPDATE lesson_proposals SET status = ?, lesson = ? WHERE id = ?").run(status, lesson, id);
  return { id, status, lesson, lessons: loadLessons() };
}

/** Write the whole lessons list (the dashboard's editor). Empty lines drop out. */
export function saveLessons(list: string[]): string[] {
  const file = lessonsFile();
  mkdirSync(dirname(file), { recursive: true });
  const seen = new Set<string>();
  const lines = list.map(cleanLesson).filter(l => l && !seen.has(norm(l)) && seen.add(norm(l)));
  writeFileSync(file, HEADER + lines.map(l => `- ${l}\n`).join(""));
  return loadLessons();
}
