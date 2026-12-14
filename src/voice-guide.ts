/**
 * The user's voice guide (~/.openapply/voice.md) and what is read out of it. No database here, so the text checks
 * (truth.ts) and the briefs can use it.
 *
 * The guide is plain Markdown the drafters are given whole. One part of it is also enforced: under a heading that
 * starts with "Never", every phrase in double quotes is a phrase the user never writes, and voiceCheck flags it in
 * any draft. A bullet that opens with "Outreach:", "Answers:" or "Letters:" applies only there:
 *
 *   ## Never
 *   - "I was wondering if"
 *   - Outreach: "acquired by Hooli", "ex-Initech"
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { home } from "./paths.js";

/** Where a piece of prose is going: a message to a person, a form answer, or the cover letter. */
export type VoiceUse = "outreach" | "answer" | "letter";

const MAX_GUIDE = 8000;
/** ~/.openapply/voice.md: how the user writes, in plain words (theirs, or learned by scripts/voice-eval.ts). */
export function voiceGuide(): string | undefined {
  // OPENAPPLY_VOICE_GUIDE: another guide file, so scripts/voice-eval.ts can try a revision without changing the live one
  const file = process.env.OPENAPPLY_VOICE_GUIDE || join(home(), "voice.md");
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, "utf8").trim();
  return text ? text.slice(0, MAX_GUIDE) : undefined;
}

export interface NeverPhrase { phrase: string; only?: VoiceUse }

const SCOPE: Array<[RegExp, VoiceUse]> = [[/^outreach\b/i, "outreach"], [/^answers?\b/i, "answer"], [/^(?:cover )?letters?\b/i, "letter"]];

/** The quoted phrases under the guide's "Never" heading, each with the one use it is limited to, if any. */
export function neverPhrases(guide: string | undefined = voiceGuide()): NeverPhrase[] {
  if (!guide) return [];
  const out: NeverPhrase[] = [];
  let inNever = false;
  for (const raw of guide.split("\n")) {
    const line = raw.trim();
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) { inNever = /^never\b/i.test(heading[1]); continue; }
    if (!inNever) continue;
    const body = line.replace(/^[-*]\s+/, "");
    const scope = /^([A-Za-z ]{1,20}):/.exec(body)?.[1].trim();
    const only = scope ? SCOPE.find(([re]) => re.test(scope))?.[1] : undefined;
    for (const m of body.matchAll(/"([^"\n]{2,80})"/g)) out.push({ phrase: m[1].trim(), ...(only ? { only } : {}) });
  }
  return out;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const flat = (s: string) => s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"');

/** The user's never-phrases that `text` uses, as whole words, any case. A phrase limited to another use is skipped. */
export function neverUsed(text: string, use?: VoiceUse, list: NeverPhrase[] = neverPhrases()): string[] {
  const t = flat(text);
  const hit = list.filter(n => (!n.only || n.only === use)
    && new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(flat(n.phrase)).replace(/\s+/g, "\\s+")}(?![\\p{L}\\p{N}])`, "iu").test(t));
  const found = [...new Set(hit.map(n => n.phrase))];
  // "ex-Globex" already says "Globex": one note per slip, the longest phrase that names it
  return found.filter(p => !found.some(q => q !== p && q.toLowerCase().includes(p.toLowerCase())));
}

const upFirst = (s: string) => s.replace(/^(\s*)(\p{Ll})/u, (_, sp: string, c: string) => sp + c.toUpperCase());

/**
 * The two fixes that need no judgment, for a draft a model wrote (never for text the user typed): an em dash or a
 * spaced en dash becomes a comma, and a leading "Honestly," or "The honest answer is" is dropped. Everything else on
 * the never-list changes what a sentence says, so it is flagged for a rewrite and left alone here.
 */
export function voiceFix(text: string): string {
  return text
    .replace(/[ \t]*—[ \t]*(?=\n|$)/g, "")
    .replace(/[ \t]*(?:—|\s–\s)[ \t]*/g, ", ")
    .replace(/(^|[.!?]\s+|\n\s*)(?:honestly|to be honest|the honest answer is(?: that)?)[,:]?\s+(\S)/gi, (_, lead: string, c: string) => lead + c.toUpperCase())
    .replace(/,?\s+honestly(?=[.!?])/gi, "")
    .replace(/,\s+honestly,?(?=\s)/gi, ",")
    .split("\n").map(l => (/^\s*,\s*/.test(l) ? upFirst(l.replace(/^\s*,\s*/, "")) : l)).join("\n");
}

/** The line a brief adds when it carries the guide. */
export const VOICE_GUIDE_RULE = "voiceGuide is how the user writes, in their own rules: follow it over your own habits, and over any sample that disagrees with it. Its Never section is enforced: a draft that uses one of those phrases comes back with a \"Voice:\" warning to rewrite.";
