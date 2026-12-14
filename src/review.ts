import { PAY, START, norm } from "./apply/fieldmap.js";
import { namedInProse } from "./truth.js";
import { avoidedClaims, isWhyUs } from "./whyus-check.js";
import { TODO_RE } from "./todo.js";
import type { Profile } from "./types.js";

/**
 * The review pass every pack gets before it can fill: each answer must answer its own question. These are problems,
 * not warnings: the question stays open (Answers to write, the pack drawer) and fill refuses the pack until it is fixed.
 * Read-only and deterministic, so it runs on every save and every fill.
 */
export interface AnswerProblem { question: string; problem: string }

const STOP = new Set(("a an and are as at be been being but by can could describe did do does doing for from had has have how i if in into is it its " +
  "me my of on or our please should so tell than that the their them then there these they this those to us was we were what when where which " +
  "while who whom why will with would you your yours about any experience comfortable").split(" "));

/** Content words of a text, crudely stemmed, so "prompts" and "prompt", "writing" and "write" meet. */
function words(text: string): Set<string> {
  return new Set(norm(text).split(" ").filter(w => w.length >= 4 && !STOP.has(w)).map(w => w.replace(/(ings?|ed|es|s)$/, "").replace(/e$/, "")).filter(w => w.length >= 3));
}
const overlap = (a: Set<string>, b: Set<string>) => [...a].filter(w => b.has(w)).length;

const YES_NO = /^(are|is|can|could|do|does|will|would|have|has|did|i m|i am|im)\b/;
const EMPLOYER_LIST = /\b(companies|employers?|organi[sz]ations)\b.*\b(work|worked|working)\b|\b(work|worked)\b.*\b(companies|employers)\b|\bheadline companies\b|\b(current|previous|past|most recent) (company|employer)s?\b|^(company|employer)( name)?$/;
const open = (v: string | undefined) => !v?.trim() || TODO_RE.test(v);
const hasNumber = (v: string) => /\d/.test(v) || /\b(competitive|negotiable|flexible|open|market)\b/i.test(v);
const START_WORDS = /\d|\b(immediately|asap|now|week|weeks|month|months|notice|available|january|february|march|april|may|june|july|august|september|october|november|december)\b/i;

/**
 * Problems in a pack's answers:
 * - an answer that reads like the answer to another question in the pack (answers shifted by a field): it shares no
 *   content word with its own question and at least two with another's;
 * - a pay question without a figure, a start-date question without a date or a time;
 * - a claim on the user's avoid list (records do not back it), or a name the user keeps out of prose.
 * Why-us answers keep their own checks (whyUsCheck) and are only checked for a shift and the lists here.
 */
export function reviewAnswers(answers: Record<string, string>, company: string, profile?: Profile): AnswerProblem[] {
  const out: AnswerProblem[] = [];
  const qs = Object.keys(answers);
  const qWords = new Map(qs.map(q => [q, words(q)]));
  for (const [q, a] of Object.entries(answers)) {
    if (open(a)) continue;
    const L = norm(q);
    const aw = words(a);
    const own = overlap(aw, qWords.get(q)!);
    if (aw.size >= 6 && own === 0) {
      // A long answer cannot belong to a yes/no or logistics question, so those are never the field it shifted from.
      const best = qs.filter(o => o !== q && !YES_NO.test(norm(o.replace(/^[^:?]{1,60}:\s*/, "")))).map(o => ({ o, n: overlap(aw, qWords.get(o)!) })).sort((x, y) => y.n - x.n)[0];
      if (best && best.n >= 2) out.push({ question: q, problem: `This answer reads like the answer to "${best.o}", not to this question. The answers may have shifted by a field: move it there and answer this one.` });
    }
    if (PAY.test(L) || /\bcompensation\b|\bsalary\b/.test(L)) {
      if (!hasNumber(a)) out.push({ question: q, problem: "This asks for pay, but the answer has no figure." });
    } else if (START.test(L) && !START_WORDS.test(a)) {
      out.push({ question: q, problem: "This asks when you can start, but the answer gives no date or time." });
    }
    if (!isWhyUs(q, company)) {
      // The user's own saved facts (a pay range, a start date) are theirs to give, even when the avoid list names a figure in them.
      const own = [profile?.salaryExpectation, profile?.noticePeriod, ...Object.values(profile?.savedAnswers ?? {})].filter(Boolean).join("\n");
      for (const c of avoidedClaims(a, profile?.avoidClaims).filter(c => !avoidedClaims(own, [c]).length)) out.push({ question: q, problem: `"${c}" is on your avoid list (your records do not back it).` });
    }
    // A question that asks which companies the user worked for wants the names.
    if (!EMPLOYER_LIST.test(L)) for (const x of namedInProse(a, profile?.avoidNamesInProse)) out.push({ question: q, problem: `Names ${x.name}: say "${x.sayInstead}" instead.` });
  }
  return out;
}

/** Problems less the ones the user dismissed (pack.dismissedProblems): those no longer block fill. */
export function withoutDismissed(problems: AnswerProblem[], dismissed?: Record<string, string[]>): AnswerProblem[] {
  return problems.filter(p => !dismissed?.[p.question]?.includes(p.problem));
}
