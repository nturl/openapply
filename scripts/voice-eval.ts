/**
 * Voice eval: how close do Ask AI's drafts come to how the user actually writes?
 *
 * Each case is a message the user really wrote, with a short brief of what it had to say (facts only, none of the
 * wording). Leave one out: Ask drafts each case from its brief with the real prompt for its kind (an outreach
 * message, a nudge, or a form answer), the other cases as user_writing samples and ~/.openapply/voice.md as the voice
 * guide, then a judge compares the draft with what the user wrote, JUDGES times (default 3), and the scores are
 * averaged: one judge's score moves by about half a point between runs of the same text. The report lists scores,
 * never-list hits in the drafts (the same check the dashboard runs, so this number has no noise), simple style
 * numbers and the differences the judge saw, which is what the next revision of voice.md should fix.
 *
 *   [JUDGES=3] [OPENAPPLY_VOICE_GUIDE=<guide.md>] npx tsx scripts/voice-eval.ts <cases.json> <out-dir> [label]
 *
 * cases.json: [{ "id": "olivia-thanks", "about": "email to a recruiter after a rejection", "brief": "...", "actual": "..." }]
 * A case may set "kind": "nudge" or "answer" (with "question": the form question); the default is "outreach".
 * Uses the Ask provider the dashboard uses (the claude command, by default). Writes nothing to OpenApply.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ANSWER_SYSTEM, askConfig, NUDGE_ASK_SYSTEM, OUTREACH_ASK_SYSTEM, messageBlocks, run } from "../src/ask.js";
import { voiceCheck } from "../src/truth.js";
import { voiceBlock, voiceGuide, type VoiceSample } from "../src/voice.js";

interface Case { id: string; about: string; brief: string; actual: string; channel?: string; limit?: number; kind?: "outreach" | "nudge" | "answer"; question?: string }
interface Style { words: number; greeting: string; signoff: string; exclaims: number; dashes: number; contractions: number; avgSentence: number }

const [casesFile, outDir, label = new Date().toISOString().slice(0, 16)] = process.argv.slice(2);
if (!casesFile || !outDir) { console.error("usage: voice-eval.ts <cases.json> <out-dir> [label]"); process.exit(2); }
const cases = JSON.parse(readFileSync(casesFile, "utf8")) as Case[];
const { config, reason } = askConfig();
if (!config) { console.error(reason); process.exit(1); }

const JUDGES = Math.max(1, Number(process.env.JUDGES) || 3);
const collect = async (it: AsyncIterable<string>) => { let s = ""; for await (const t of it) s += t; return s; };

export function style(text: string): Style {
  const t = text.trim();
  const lines = t.split("\n").map(l => l.trim()).filter(Boolean);
  const sentences = t.replace(/\n+/g, " ").split(/(?<=[.!?])\s+/).filter(s => /\w/.test(s));
  const words = (t.match(/\b[\w'’]+\b/g) ?? []).length;
  return {
    words,
    greeting: (lines[0]?.match(/^(hi|hey|hello|dear|thanks|thank you)\b[^,.!]*[,.!]?/i)?.[0] ?? "(none)").replace(/\s+\S+[,.!]?$/, "").toLowerCase(),
    signoff: lines.length > 1 ? lines.slice(-2).join(" / ") : "(none)",
    exclaims: (t.match(/!/g) ?? []).length,
    dashes: (t.match(/[—–]/g) ?? []).length,
    contractions: (t.match(/\b\w+['’](m|s|re|ve|ll|d|t)\b/gi) ?? []).length,
    avgSentence: sentences.length ? Math.round(words / sentences.length) : 0,
  };
}

const JUDGE = `You compare two short messages: one the user wrote (ACTUAL) and one a model drafted from a brief (DRAFT). Judge only voice and style, not which facts were included: length, greeting, sign-off, how it opens, sentence shape, punctuation, formality, warmth, word choice, how the ask is phrased.
Answer with JSON only, no fence: {"score": 1-10 where 10 means a reader could not tell they were written by different people, "differences": ["each concrete way DRAFT sounds unlike ACTUAL, quoting both"], "actual_habits": ["habits of the writer visible in ACTUAL that DRAFT missed"]}`;

async function draftOf(c: Case, all: Case[]): Promise<string> {
  const answer = c.kind === "answer";
  const samples: VoiceSample[] = all.filter(x => x.id !== c.id && (x.kind === "answer") === answer)
    .map(x => ({ kind: answer ? "answer" : "outreach", about: x.question ?? x.about, after: x.actual, how: "sent", at: "" }));
  if (answer) {
    const context = [`<form_question_in_focus>\n${c.question ?? c.about}\n</form_question_in_focus>\n`, `<about_user>\n${c.brief}\n</about_user>\n`, voiceBlock(undefined, 12, samples)].join("\n");
    const reply = await collect(run({ config: config!, system: ANSWER_SYSTEM, context, messages: [{ role: "user", content: `Draft my answer to: ${c.question ?? c.about}` }] }, {}));
    return reply.match(/```answer[^\n]*\n([\s\S]*?)```/)?.[1].trim() ?? reply.trim();
  }
  const context = [
    `<outreach_message>\n${JSON.stringify({ for: c.about, channel: c.channel ?? "email", limit: c.limit, message: "(no draft yet: write it from the brief)" }, null, 1)}\n</outreach_message>\n`,
    c.kind === "nudge" ? `<nudge_step>\nThe next nudge; the brief says what it adds.\n</nudge_step>\n` : "",
    `<outreach_rules>\n- Write it the way the user writes; the brief says what to say, never how.\n</outreach_rules>\n`,
    voiceBlock(undefined, 12, samples),
  ].join("\n");
  const reply = await collect(run({ config: config!, system: c.kind === "nudge" ? NUDGE_ASK_SYSTEM : OUTREACH_ASK_SYSTEM, context, messages: [{ role: "user", content: `Write this message. ${c.brief}` }] }, {}));
  return messageBlocks(reply)[0] ?? reply.trim();
}

async function judge(c: Case, draft: string) {
  const verdict = await collect(run({ config: config!, system: JUDGE, context: "", messages: [{ role: "user", content: `ACTUAL:\n${c.actual}\n\nDRAFT:\n${draft}` }] }, {}));
  try { return JSON.parse(verdict.slice(verdict.indexOf("{"), verdict.lastIndexOf("}") + 1)) as { score?: number; differences?: string[]; actual_habits?: string[] }; }
  catch { return { differences: [verdict.trim()] }; }
}

async function one(c: Case, all: Case[]) {
  const draft = await draftOf(c, all);
  const verdicts = await Promise.all(Array.from({ length: JUDGES }, () => judge(c, draft)));
  const scores = verdicts.map(v => v.score).filter((x): x is number => typeof x === "number");
  const score = scores.length ? Math.round(10 * scores.reduce((a, b) => a + b, 0) / scores.length) / 10 : null;
  // the judge that sits in the middle speaks for the notes, so the report is not three lists of the same thing
  const mid = [...verdicts].sort((a, b) => (a.score ?? 0) - (b.score ?? 0))[Math.floor(verdicts.length / 2)];
  const never = voiceCheck(draft, undefined, c.kind === "answer" ? "answer" : "outreach");
  return { id: c.id, about: c.about, draft, actual: c.actual, score, scores, never, differences: mid.differences ?? [], habits: mid.actual_habits ?? [], draftStyle: style(draft), actualStyle: style(c.actual) };
}

const results: Awaited<ReturnType<typeof one>>[] = [];
const queue = [...cases];
await Promise.all(Array.from({ length: Math.max(1, Number(process.env.PARALLEL) || 3) }, async () => {
  for (let c; (c = queue.shift());) {
    try { results.push(await one(c, cases)); console.error(`${c.id}: done`); }
    catch (e) { console.error(`${c.id}: ${e instanceof Error ? e.message : e}`); }
  }
}));
results.sort((a, b) => cases.findIndex(c => c.id === a.id) - cases.findIndex(c => c.id === b.id));

const scored = results.filter(r => typeof r.score === "number");
const mean = scored.length ? Math.round(10 * scored.reduce((s, r) => s + (r.score as number), 0) / scored.length) / 10 : null;
const avg = (k: keyof Style, w: "draftStyle" | "actualStyle") => Math.round(results.reduce((s, r) => s + (r[w][k] as number), 0) / Math.max(1, results.length));
mkdirSync(outDir, { recursive: true });
const neverHits = results.reduce((n, r) => n + r.never.length, 0);
const flagged = results.filter(r => r.never.length).length;
writeFileSync(join(outDir, `${label}.json`), JSON.stringify({ label, guide: voiceGuide() ?? null, mean, judges: JUDGES, neverHits, flagged, results }, null, 1));
const md = [
  `# Voice eval ${label}`, "",
  `Mean judge score: **${mean ?? "n/a"}** / 10 over ${scored.length} cases, ${JUDGES} judge${JUDGES > 1 ? "s" : ""} each. Voice guide: ${voiceGuide() ? "yes" : "none"}.`,
  `Never-list hits in the drafts: **${neverHits}**, in ${flagged} of ${results.length} drafts.`, "",
  `| | words | exclaims | dashes | contractions | words/sentence |`, `|---|---|---|---|---|---|`,
  `| drafts | ${avg("words", "draftStyle")} | ${avg("exclaims", "draftStyle")} | ${avg("dashes", "draftStyle")} | ${avg("contractions", "draftStyle")} | ${avg("avgSentence", "draftStyle")} |`,
  `| actual | ${avg("words", "actualStyle")} | ${avg("exclaims", "actualStyle")} | ${avg("dashes", "actualStyle")} | ${avg("contractions", "actualStyle")} | ${avg("avgSentence", "actualStyle")} |`, "",
  ...results.flatMap(r => [`## ${r.id} (${r.score ?? "?"}/10${r.scores.length > 1 ? `: ${r.scores.join(", ")}` : ""})`, "", "**Draft**", "", "```", r.draft, "```", "", "**Actual**", "", "```", r.actual, "```", "",
    ...r.never.map(n => `- never list: ${n.replace(/^Voice: /, "")}`), ...r.differences.map(d => `- ${d}`), ...r.habits.map(h => `- habit: ${h}`), ""]),
].join("\n");
writeFileSync(join(outDir, `${label}.md`), md);
console.log(`mean ${mean} over ${scored.length}; never-list hits ${neverHits} in ${flagged} drafts; report ${join(outDir, `${label}.md`)}`);
