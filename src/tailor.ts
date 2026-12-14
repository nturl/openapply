import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { commitmentPlace, employmentValue, newestJob, placesIn, suggest, lookup, norm, similarity, toDate, MATCH_MIN, PAY, START, type MapContext } from "./apply/fieldmap.js";
import { getJobFull } from "./details.js";
import { addEvent, getApplication, getJob, listApplications, setApplication } from "./db.js";
import { voidFill } from "./track.js";
import { packDir, packPath, paths, writeFileAtomic } from "./paths.js";
import { exclusive } from "./lock.js";
import { htmlToPdf, texToPdf } from "./pdf.js";
import { loadProfile, loadResume, normalizeResume } from "./profile.js";
import { cachedFormQuestions, formQuestions } from "./questions.js";
import { coverLetterHtml } from "./render/cover.js";
import { coverLetterTex } from "./render/cover-tex.js";
import { resumeHtml } from "./render/resume.js";
import { mentions, namedInProse, proseNamesRule, truthCheck, voiceCheck } from "./truth.js";
import { VOICE_GUIDE_RULE, voiceGuide } from "./voice-guide.js";
import { appliedRows, isApplied, priorApplications } from "./prior.js";
import { avoidedClaims, isWhyUs, whyUsCheck } from "./whyus-check.js";
import type { ApplicationPack, ApplicationStatus, DraftedAnswer, FormField, Job, Profile, Resume } from "./types.js";
import { TODO_MARK, TODO_RE } from "./todo.js";
import { factBankText } from "./factbank.js";
import { reviewAnswers, withoutDismissed, type AnswerProblem } from "./review.js";

/** Sent or later: a new pack never moves these back to drafted, and dashboard edits are refused. */
const SENT = new Set<ApplicationStatus>(["submitted", "needs_human", "interview", "offer", "rejected", "withdrawn", "ghosted"]);
/** A filled form awaiting (or holding) approval: changing its pack voids the fill. */
const formOpen = (s?: ApplicationStatus) => s === "filled" || s === "approved";

const TODO = TODO_RE;
/**
 * What is still unfinished in a pack: answers holding a TODO_MARK placeholder or left blank, drafted answers the
 * user has not reviewed (pack.drafted), and a cover letter with a TODO. Fill refuses while this is non-empty (HTTP
 * route and engine alike).
 */
export function packTodos(pack: { answers?: Record<string, string>; coverLetter?: string; drafted?: Record<string, unknown> } | undefined): string[] {
  const names = Object.entries(pack?.answers ?? {})
    .filter(([q, a]) => TODO.test(String(a)) || !String(a ?? "").trim() || Object.hasOwn(pack?.drafted ?? {}, q)).map(([q]) => q);
  if (pack?.coverLetter && TODO.test(pack.coverLetter)) names.push("Cover letter");
  return names;
}

/** Placeholder seeded for a required form question nobody has answered; the TODO gates refuse a fill until it is replaced. */
const SEED = `${TODO_MARK}: answer this form question`;
/** The generated seed, as this version writes it or as an older one did (a name in the brackets). */
const isSeed = (v: unknown) => typeof v === "string" && TODO_RE.test(v) && /^\s*todo \([^)\n]{1,40}\): answer this form question$/i.test(v);

/** What the form mapper can fill from the profile alone (no pack answers). */
function profileCtx(job?: Job): MapContext {
  return { profile: loadProfile(), resume: loadResume(), answers: {}, files: {}, coverLetter: "(the cover letter)", job };
}

/** The pack's empty answers (blank or the form-read seed) the profile or a saved answer can fill, question -> value. */
export function profileSuggestions(job: Job, answers: Record<string, string> = {}): Record<string, string> {
  const ctx = profileCtx(job);
  return Object.fromEntries(Object.entries(answers).flatMap(([q, v]): Array<[string, string]> => {
    if (String(v ?? "").trim() && !isSeed(v)) return [];
    const s = suggest({ key: q, label: q, type: "text", required: true }, ctx);
    return s && (s.source === "profile" || s.source === "savedAnswer") ? [[q, s.value]] : [];
  }));
}

/**
 * Required non-file form questions that neither the pack nor the profile answers. A date question's answer has to
 * name a date ("1-2 weeks" does) or already be a TODO; anything else goes back to the user.
 */
function unanswered(fields: FormField[], answers: Record<string, string>, job: Job): string[] {
  const ctx = profileCtx(job);
  const answered = (f: FormField) => {
    const a = answers[f.key] ?? lookup(answers, f.label);
    return a !== undefined && (f.type !== "date" || TODO.test(a) || toDate(a) !== undefined);
  };
  return [...new Set(fields.filter(f => f.required && f.type !== "file" && !answered(f) && !suggest(f, ctx)).map(f => f.label))];
}

/** Greenhouse's Employment block labels: the public form API never lists them, so a TODO seeded from one is read as that block. */
const EMPLOYMENT_LABEL = /^(company name|title|(start|end) date (month|year)|current role)$/;

/**
 * Whether the form mapper fills question `q` from the profile, resume or a saved answer: through the form's own field
 * when the form as read has one, else through a text field made from the question itself.
 */
function mapperFills(q: string, fields: FormField[] | undefined, job: Job, ctx: MapContext): boolean {
  const own = (fields ?? []).filter(f => f.type !== "file" && similarity(q, f.label) >= MATCH_MIN);
  if (own.length) return own.some(f => !!suggest(f, ctx));
  const section = job.ats === "greenhouse" && EMPLOYMENT_LABEL.test(norm(q)) ? { section: "employment" as const } : {};
  return !!suggest({ key: q, label: q, type: "text", required: true, ...section }, ctx);
}

/** Pay, relocation, on-site or office questions: the user's call, so a TODO on one never yields to a profile or saved answer. */
const userCall = (q: string, job: Job) => PAY.test(norm(q)) || /\b(salary|compensation)\b|\boffices?\b/.test(norm(q)) || commitmentPlace(q, job) !== undefined;

/**
 * The generated seed (or a blank) that the form mapper now fills: the fill drops it and uses the mapper's value. A TODO
 * the user wrote is never one, nor any TODO on a pay or office question, nor a drafted answer under review.
 */
const staleTodo = (pack: ApplicationPack, q: string, fields: FormField[] | undefined, job: Job, ctx: MapContext) => {
  const v = String(pack.answers[q] ?? "");
  if (Object.hasOwn(pack.drafted ?? {}, q) || (v.trim() && !isSeed(v)) || (isSeed(v) && userCall(q, job))) return false;
  return mapperFills(q, fields, job, ctx);
};

/**
 * What the user still has to write in a pack: packTodos less the seeds and blanks the form mapper fills now (the form
 * as last read, never fetched), which the next fill drops (alignPack). Read-only.
 */
export function openTodos(job: Job, pack: ApplicationPack): string[] {
  const fields = cachedFormQuestions(job.id), ctx = profileCtx(job);
  const todos = packTodos(pack).filter(q => !staleTodo(pack, q, fields, job, ctx));
  // An answer the review pass finds wrong (shifted, off-type, on the avoid list) is open again until fixed.
  const wrong = packProblems(job, pack).map(p => p.question).filter(q => !todos.includes(q));
  return [...todos, ...new Set(wrong)];
}

/** The review pass over a pack's answers (src/review.ts): what must be fixed before it can fill. Read-only. */
export function packProblems(job: Pick<Job, "company">, pack: Pick<ApplicationPack, "answers" | "dismissedProblems">): AnswerProblem[] {
  return withoutDismissed(reviewAnswers(pack.answers ?? {}, job.company, loadProfile() ?? undefined), pack.dismissedProblems);
}

/**
 * A pack's open questions: the one list every surface shows and counts (the job drawer, a pack save, get_started,
 * the Pipeline row, Answers to write). openTodos when the job is known, else packTodos. Read-only.
 */
export function packOpenTodos(jobId: string, pack: ApplicationPack | undefined = loadPack(jobId)): string[] {
  if (!pack) return [];
  const job = getJob(jobId);
  return job ? openTodos(job, pack) : packTodos(pack);
}

/**
 * Open questions per saved or drafted pack, by job id. A role already applied to under another job id (a re-posting)
 * is left out: fill refuses it, so it is not open work. Read-only.
 */
export function pipelineTodos(): Map<string, { job?: Job; pack: ApplicationPack; todos: string[] }> {
  const rows = appliedRows(), out = new Map<string, { job?: Job; pack: ApplicationPack; todos: string[] }>();
  for (const a of listApplications(["saved", "drafted"])) {
    if (a.job && priorApplications(a.job.company, a.job.title, a.jobId, rows).some(p => p.similarTitle)) continue;
    const pack = loadPack(a.jobId);
    if (pack) out.set(a.jobId, { job: a.job, pack, todos: packOpenTodos(a.jobId, pack) });
  }
  return out;
}

/**
 * Asks that differ only in wording, so one answer can serve every pack: [topic, heading, test on the normalized question].
 * Legal agreements (arbitration, privacy policy, certifications) are in none: each stays the user's own click.
 */
const TODO_TOPICS: Array<[string, string, RegExp]> = [
  ["recording", "Interview recording or AI notetaker consent", /\b(record(ing|ed)?|transcrib\w*|notetak\w*|note taking|metaview)\b/],
  ["onsite", "On-site, office or hybrid days", /\bon ?site\b|\bin ?person\b|\bhybrid\b|\bdays? (a|per)? ?week\b|\boffice \w+ days\b/],
  ["start", "Start date", START],
  ["pay", "Pay expectations", PAY],
  ["background", "Background check consent", /\bbackground (check|screen)/],
];

/** Names one metro goes by, so "Manhattan", "NYC HQ" and "New York City" read as one place. */
const METROS: Array<[string, RegExp]> = [
  ["New York", /\b(new york|nyc|ny|manhattan|brooklyn)\b/],
  ["San Francisco Bay Area", /\b(san francisco|sf|bay)\b/],
  ["Chicago", /\bchicago(land)?\b/],
];
const metroOf = (place: string) => METROS.find(([, re]) => re.test(norm(place)))?.[0];

/** The places a question names, as metros ("Bay Area or NYC Metro" is New York and the Bay Area); a bare state code drops out. */
export function todoPlaces(question: string): string[] {
  const named = placesIn(question).map(p => metroOf(p) ?? (/^[A-Z]{2}$/.test(p) ? "" : p)).filter(Boolean);
  return [...new Set(named)].sort();
}

/**
 * The topic and heading a TODO question is listed under with its near-identical asks, or undefined for one of its own.
 * On-site asks are split by the place they name (one answer cannot fit Manhattan and the Bay Area); those naming none
 * are listed together.
 */
export function todoTopic(question: string): { topic: string; heading: string } | undefined {
  const L = norm(question);
  const hit = TODO_TOPICS.find(([, , re]) => re.test(L));
  if (hit?.[0] !== "onsite") return hit && { topic: hit[0], heading: hit[1] };
  const places = todoPlaces(question);
  return { topic: hit[0], heading: `${hit[1]}: ${places.length ? places.join(" or ") : "office not named"}` };
}

/**
 * A quiet note for a question asking whether the user is located in a metro that is not the one their profile names:
 * never an answer (relocation and on-site are the user's call), only "Your profile says New York, NY".
 */
export function locationHint(question: string, location: string | undefined): string | undefined {
  if (!location || !/\b(located|based|live|living|reside|residing)\b/.test(norm(question))) return undefined;
  const places = todoPlaces(question);
  const mine = metroOf(location) ?? location;
  return places.length && !places.some(p => p === mine || norm(location).includes(norm(p))) ? `Your profile says ${location}` : undefined;
}

/** Words of an open, written-out question (an essay), as opposed to a yes/no, a number or a date. */
const ESSAY_WORDS = /\b(describe|description|explain|tell us|example|how (do|would|did) you|what excites|excite[sd]?|interest(ed|ing)?|lead you)\b/;

/** A long free-text question: a why-us, a textarea on the form as last read, or one worded as an essay. Read-only. */
export function todoEssay(job: Job, question: string): boolean {
  const field = cachedFormQuestions(job.id)?.find(f => similarity(question, f.label) >= MATCH_MIN);
  return field?.type === "textarea" || isWhyUs(question, job.company) || ESSAY_WORDS.test(norm(question));
}

/** Pack answer keys that match no real form question (fill would never use them). */
const offForm = (fields: FormField[], answers: Record<string, string>): string[] =>
  Object.keys(answers).filter(q => !fields.some(f => q === f.key || similarity(q, f.label) >= MATCH_MIN));

/** Answers with a TODO seed added for each label. */
const withSeeds = (answers: Record<string, string>, labels: string[]) => ({ ...answers, ...Object.fromEntries(labels.map(l => [l, SEED])) });

export function writePack(jobId: string, pack: ApplicationPack): void {
  writeFileAtomic(join(packDir(jobId), "pack.json"), JSON.stringify(pack, null, 2) + "\n");
}

const trim = (s: string, n: number) => (s.length > n ? s.slice(0, n).replace(/\s+\S*$/, "") + "..." : s);

/** An answer to the same question that already went in with another application. */
export interface SentAnswer { company: string; answer: string; status: ApplicationStatus }

/**
 * One real form question: `willFill` is what OpenApply already enters from the profile; answer only when `needsAnswer`.
 * `sentBefore` holds answers to the same question already sent elsewhere (never for why-us questions).
 */
export interface BriefQuestion { question: string; required: boolean; type: FormField["type"]; options?: string[]; willFill?: string; needsAnswer: boolean; sentBefore?: SentAnswer[] }

const HEARD_BACK = new Set<ApplicationStatus>(["offer", "interview"]);

/**
 * Answers the user already sent with other applications, one map per pack: interview or offer first, then the rest,
 * newest first within each. TODOs, unreviewed drafts and answers that name their own company are left out.
 */
function sentAnswerPacks(jobId: string): Array<{ company: string; status: ApplicationStatus; answers: Array<[string, string]> }> {
  return listApplications()
    .filter(a => a.jobId !== jobId && a.job && isApplied(a))
    .sort((x, y) => Number(HEARD_BACK.has(y.status)) - Number(HEARD_BACK.has(x.status)) || y.updatedAt.localeCompare(x.updatedAt))
    .flatMap(a => {
      const pack = loadPack(a.jobId);
      if (!pack) return [];
      const company = a.job!.company;
      const answers = Object.entries(pack.answers ?? {})
        .filter(([q, v]) => v?.trim() && !TODO.test(v) && !pack.drafted?.[q] && !mentions(v, company));
      return answers.length ? [{ company, status: a.status, answers }] : [];
    });
}

/** At most 2 sent answers whose question matches this one. */
function sentBefore(question: string, packs: ReturnType<typeof sentAnswerPacks>): SentAnswer[] {
  const out: SentAnswer[] = [];
  for (const p of packs) {
    if (out.length >= 2) break;
    const hit = p.answers.find(([q]) => similarity(q, question) >= MATCH_MIN);
    if (hit) out.push({ company: p.company, answer: hit[1], status: p.status });
  }
  return out;
}

export async function tailoringBrief(jobId: string): Promise<{
  job: Job; master: Resume; profile?: Omit<Profile, "voiceSamples">; rules: string[]; formQuestions?: BriefQuestion[]; questionsHint: string[];
  needsUserInput: string[]; voiceSamples: string[]; voiceGuide?: string;
}> {
  const job = await getJobFull(jobId);
  if (!job) throw new Error(`Unknown job: ${jobId}`);
  const master = loadResume();
  if (!master) throw new Error("No master resume yet. Import one first (import_resume) or save_resume.");
  const profile = loadProfile();
  const voiceSamples = (profile?.voiceSamples ?? []).map(s => trim(s.trim(), 1200)).filter(Boolean).slice(0, 4);
  const guide = voiceGuide();

  const rules = [
    "Never invent facts, numbers, employers, titles, schools, degrees, dates or skills. Use only what is in the master resume (and the user's own words).",
    "You may reorder, cut and rephrase bullets, and mirror the job description's wording where it is truthful. Keep every number exactly as in the master.",
    "Keep employer names, titles and date ranges as in the master. A shortened title is fine; a new one is not.",
    "List experience newest first by start date, with current roles (end \"Present\") at the top.",
    "If the user keeps their own finished resume files (for example LaTeX builds), produce or pick that file and pass its path as resume_pdf. OpenApply then uploads it as is instead of rendering its own.",
    "Resume: one page, about 450 to 600 words. Lead with the experience most relevant to this role, cut the rest. Return a full Resume object.",
    "Do not use em dashes anywhere. Use commas, colons or periods.",
    `Cover letter: 150 to 250 words, short paragraphs. Open with the specific problem ${job.company} is hiring for right now (read the job description for it) and how the user has solved something like it before, using real resume facts. Do not open with enthusiasm or "I am writing to apply".`,
    "Add one concrete piece of evidence or proof-of-work (a shipped project, a metric from the master, a link) the reader can check.",
    "Never write a gap paragraph or name a shortfall: end the letter on the closest true proof for the posting's top requirement (shipped work, a link, a number), then a specific close. State a hard logistics fact only when the reader will check it first (location, work authorization, start date). Never claim more than the resume shows.",
    "A human reads every word. No filler: avoid \"passionate\", \"thrilled\", \"leverage\", \"proven track record\", \"fast-paced\", \"dynamic\", \"seamless\", \"robust\". Every sentence must be specific to this company or this person, never usable for any other job.",
    "Mention the company by name and at least one specific thing from the posting (product, problem, team, stack).",
    "Greeting and sign-off belong in the letter text. The signature block is added from the profile if the closing is missing.",
    voiceSamples.length
      ? "Write in the user's own voice. Voice samples are included below: match this voice, sentence length and vocabulary. Do not sound more polished than they do."
      : "No voice samples are saved. Ask the user for a short paragraph they wrote themselves (saved as profile.voiceSamples) so drafts sound like them, or keep the prose plain and short.",
    ...(guide ? [VOICE_GUIDE_RULE] : []),
    "For free-text questions like \"why this company\" or \"why you\", do NOT invent enthusiasm. Save a why-us question as \"" + TODO_MARK + ": one specific, true reason.\", then call draft_why_us: it drafts one true link between the company and the user's work for them to review, or says there is none.",
    "A form question's sentBefore lists answers the user already sent to the same question elsewhere (ones that reached interview first): reuse what is still true, fitted to this company, and never copy another company's name.",
    "Prefer one focused narrative for this role over covering everything. Cut experience that does not support it.",
    "After saving, check the warnings returned by save_pack and fix anything flagged as a new number, employer, title or date.",
  ];
  const namesRule = proseNamesRule(profile?.avoidNamesInProse);
  if (namesRule) rules.push(namesRule);

  const fields = await formQuestions(job);
  const ctx = profileCtx(job);
  let sentPacks: ReturnType<typeof sentAnswerPacks> | undefined;
  const real = fields?.map((f): BriefQuestion => {
    const s = f.type === "file" ? undefined : suggest(f, ctx);
    const needsAnswer = f.type !== "file" && !s;
    const q: BriefQuestion = { question: f.label, required: f.required, type: f.type, options: needsAnswer ? f.options : undefined, willFill: s?.value, needsAnswer };
    if (needsAnswer && !isWhyUs(f.label, job.company)) {
      const prev = sentBefore(f.label, sentPacks ??= sentAnswerPacks(jobId));
      if (prev.length) q.sentBefore = prev;
    }
    return q;
  });

  const text = job.description.toLowerCase();
  const questionsHint = real ? [] : [
    `Why do you want to work at ${job.company}?`,
    "Why are you a good fit for this role?",
    "Are you legally authorized to work in the United States? (profile.workAuthorizedUS)",
    "Will you now or in the future require visa sponsorship? (profile.needsSponsorship)",
    "What are your salary expectations? (profile.salaryExpectation)",
    "When can you start? / notice period (profile.noticePeriod)",
    "Are you willing to relocate? (profile.willingToRelocate)",
    "How did you hear about this role?",
    "LinkedIn, GitHub and website URLs (profile)",
    ...(/\bsponsor|visa\b/.test(text) ? ["The posting mentions visa or sponsorship terms: check the answer matches the profile."] : []),
    ...Object.keys(profile?.savedAnswers ?? {}).map(q => `Saved answer available: ${q}`),
  ];

  const needsUserInput = [
    `Why ${job.company}? One specific reason that is true for you${profile?.story ? " (profile.story exists: use it if it fits)" : ""}`,
    "Why you for this role? One proud, checkable thing you did that matches the posting",
  ];

  // the samples go out once, trimmed, as voiceSamples; the profile copy leaves them out
  const briefProfile = profile && (({ voiceSamples: _samples, ...rest }) => rest)(profile);
  return { job, master, profile: briefProfile, rules, formQuestions: real, questionsHint, needsUserInput, voiceSamples, ...(guide ? { voiceGuide: guide } : {}) };
}

/** The resume's source text plus the user's own proof points (true things not on the resume), for the truth guard. */
const resumeSource = () => [existsSync(paths.resumeSource) ? readFileSync(paths.resumeSource, "utf8") : "", ...(loadProfile()?.proofPoints ?? [])].join("\n");

/** Truth guard plus voice guard over everything a reader sees: the resume, the letter and the answers. */
function checkPack(master: Resume, source: string, resume: Resume, coverLetter: string | undefined, answers: Record<string, string>, company: string): string[] {
  // The user's own saved answers (salary, start date) are facts they gave for form answers, never for the resume or letter.
  const own = Object.values(loadProfile()?.savedAnswers ?? {}).join("\n");
  const warnings = truthCheck(master, source, resume, coverLetter, answers, own, factBankText());
  const prose = [resume.summary, ...Object.values(answers)].filter(Boolean) as string[];
  if (prose.length) warnings.push(...voiceCheck(prose.join("\n\n"), undefined, "answer"));
  if (coverLetter) warnings.push(...voiceCheck(coverLetter, company, "letter"));
  warnings.push(...otherCompanyCheck(master, coverLetter, answers, company));
  const profile = loadProfile();
  const avoid = profile?.avoidClaims;
  for (const [q, a] of Object.entries(answers)) {
    if (a && !TODO.test(a) && isWhyUs(q, company)) warnings.push(...whyUsCheck(a, { question: q, company, avoid }));
  }
  // The avoid list (claims the user's records do not back): why-us answers are checked above, the letter and other
  // answers claim by claim, and the resume (often the user's own base resume, unchanged) in one warning.
  if (coverLetter) for (const c of avoidedClaims(coverLetter, avoid)) warnings.push(`"${c}" in the cover letter is on your avoid list (your records do not back it)`);
  for (const [q, a] of Object.entries(answers)) {
    if (a && !TODO.test(a) && !isWhyUs(q, company)) for (const c of avoidedClaims(a, avoid)) warnings.push(`"${c}" in the answer to "${q}" is on your avoid list (your records do not back it)`);
  }
  const inResume = avoidedClaims(JSON.stringify(resume), avoid);
  if (inResume.length) {
    warnings.push(`Resume still contains ${inResume.length} ${inResume.length === 1 ? "claim" : "claims"} on your avoid list: ${inResume.map(c => `"${c}"`).join(", ")}. Cut them from the tailored resume, and from your base resume if they come from there`);
  }
  // Names the user keeps out of prose: letters and answers only, the resume still names every employer.
  const texts: Array<[string, string | undefined]> = [["the cover letter", coverLetter], ...Object.entries(answers).map(([q, a]): [string, string] => [`the answer to "${q}"`, a])];
  for (const [where, text] of texts) {
    for (const x of namedInProse(text ?? "", profile?.avoidNamesInProse)) warnings.push(`${where.replace(/^t/, "T")} names ${x.name}: say "${x.sayInstead}" instead`);
  }
  if (coverLetter) {
    const n = coverLetter.trim().split(/\s+/).length;
    if (n > 300) warnings.push(`Cover letter is ${n} words; aim for 150 to 250`);
  }
  return warnings;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * An answer or letter that names another company in the pipeline was likely written for that one (an answer copied
 * across packs). Names as written, whole words, so "my motive" never matches Motive; past employers never count.
 */
function otherCompanyCheck(master: Resume, coverLetter: string | undefined, answers: Record<string, string>, company: string): string[] {
  const norm = (s: string) => s.trim().toLowerCase();
  const skip = new Set([company, ...(master.experience ?? []).map(e => e.company)].filter(Boolean).map(norm));
  const others = [...new Set(listApplications().map(a => a.job?.company?.trim() ?? ""))]
    .filter(n => n.length >= 3 && !skip.has(norm(n)))
    .map(n => ({ n, re: new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(n)}(?![\\p{L}\\p{N}])`, "u") }));
  if (!others.length) return [];
  const w: string[] = [];
  const named = (text: string) => others.filter(o => o.re.test(text)).map(o => o.n);
  for (const [q, text] of Object.entries(answers)) {
    const hit = named(text ?? "");
    if (hit.length) w.push(`Answer to "${q}" names ${hit.join(", ")}, another company in your pipeline: rewrite it for ${company}`);
  }
  const hit = coverLetter ? named(coverLetter) : [];
  if (hit.length) w.push(`Cover letter names ${hit.join(", ")}, another company in your pipeline: rewrite it for ${company}`);
  return w;
}

/**
 * Render cover-letter.pdf in dir: LaTeX from templates/cover-letter.tex (the resume's own preamble) when a TeX
 * engine is on this machine, else the HTML renderer plus a warning. Returns the PDF path and render warnings.
 */
export async function renderCoverLetter(text: string, profile: Profile | undefined, job: Job, dir: string): Promise<{ pdf: string; warnings: string[] }> {
  const pdf = join(dir, "cover-letter.pdf");
  const warnings: string[] = [];
  let pages: number;
  try {
    ({ pages } = await texToPdf(coverLetterTex(text, profile), pdf));
  } catch (e) {
    warnings.push(`Cover letter rendered without LaTeX (${(e as Error).message}), so its font will not match a LaTeX resume`);
    ({ pages } = await htmlToPdf(coverLetterHtml(text, profile, job), pdf));
  }
  if (pages > 1) warnings.push(`Cover letter renders at ${pages} pages; shorten it`);
  return { pdf, warnings };
}

export function savePack(
  jobId: string,
  input: { resume: Resume; coverLetter?: string; answers?: Record<string, string>; resumePdf?: string },
): Promise<ApplicationPack> {
  return exclusive(jobId, () => savePackInner(jobId, input));
}

async function savePackInner(
  jobId: string,
  input: { resume: Resume; coverLetter?: string; answers?: Record<string, string>; resumePdf?: string },
): Promise<ApplicationPack> {
  input = { ...input, resume: normalizeResume(input.resume) };
  const job = getJob(jobId);
  if (!job) throw new Error(`Unknown job: ${jobId}`);
  const master = loadResume();
  if (!master) throw new Error("No master resume yet. Import one first.");
  const fieldsP = formQuestions(job); // never rejects; read while the PDFs render
  const profile = loadProfile();
  const answers = input.answers ?? {};

  const warnings = checkPack(master, resumeSource(), input.resume, input.coverLetter, answers, job.company);

  const dir = packDir(jobId);
  const pack: ApplicationPack = { jobId, resume: input.resume, coverLetter: input.coverLetter, answers, warnings, createdAt: new Date().toISOString() };
  // A drafted answer saved again unchanged is still unreviewed: keep its flag so it cannot pass as finished.
  const prev = loadPack(jobId);
  const kept = Object.entries(prev?.drafted ?? {}).filter(([q]) => answers[q] !== undefined && answers[q] === prev!.answers[q]);
  if (kept.length) pack.drafted = Object.fromEntries(kept);
  // Problems the user dismissed stay dismissed for the questions this pack still asks.
  const dismissed = Object.entries(prev?.dismissedProblems ?? {}).filter(([q]) => Object.hasOwn(pack.answers, q));
  if (dismissed.length) pack.dismissedProblems = Object.fromEntries(dismissed);

  // The user's own finished PDF wins: upload it under its own filename, never re-render over it.
  let pages = 1;
  if (input.resumePdf) {
    if (!input.resumePdf.toLowerCase().endsWith(".pdf") || !existsSync(input.resumePdf)) throw new Error(`resume_pdf not found or not a PDF: ${input.resumePdf}`);
    pack.resumePdf = join(dir, basename(input.resumePdf));
    copyFileSync(input.resumePdf, pack.resumePdf);
  } else {
    const r = await htmlToPdf(resumeHtml(input.resume), join(dir, "resume.pdf"));
    pack.resumePdf = join(dir, "resume.pdf");
    pages = r.pages;
    if (r.pages > 1) warnings.push(`Resume renders at ${r.pages} pages; cut it to one page`);
    if (profile?.resumePdf || Object.keys(profile?.resumes ?? {}).length) {
      warnings.push("No resume_pdf: this pack uses OpenApply's rendered resume, and fill refuses it because you keep your own PDF. Save again with resume_pdf");
    }
  }
  if (input.coverLetter) {
    const c = await renderCoverLetter(input.coverLetter, profile, job, dir);
    pack.coverLetterPdf = c.pdf;
    warnings.push(...c.warnings);
  }

  // Line the pack up with the real form: seed required questions nobody answered, flag answers the form never asks.
  const fields = await fieldsP;
  if (fields) {
    pack.answers = withSeeds(answers, unanswered(fields, answers, job));
    warnings.push(...offForm(fields, answers).map(q => `Not on the form: ${q} (this answer will not be used)`));
  }
  // A generated seed the form mapper answers from the profile is not the user's to write: drop it, as the fill would.
  const ctx = profileCtx(job);
  pack.answers = Object.fromEntries(Object.entries(pack.answers).filter(([q]) => !staleTodo(pack, q, fields ?? undefined, job, ctx)));

  writePack(jobId, pack);
  const status = getApplication(jobId)?.status;
  // A filled (or approved) form no longer matches the saved pack: void it so the next step is a fresh fill.
  if (!status || !SENT.has(status)) setApplication(jobId, { status: "drafted", confirmationCode: undefined });
  addEvent(jobId, "pack", `Pack saved, ${warnings.length ? `${warnings.length} warning${warnings.length === 1 ? "" : "s"}` : "no warnings"}`);
  return pack;
}

/**
 * Before a fill: seed a TODO_MARK answer for every required form question that has no pack answer (counting `extra`,
 * answers passed with the fill) and no profile value, so the TODO gates refuse the fill instead of leaving the
 * question blank. Returns the seeded labels; does nothing when the form cannot be read.
 */
export function alignPack(jobId: string, extra: Record<string, string> = {}): Promise<string[]> {
  return exclusive(jobId, () => alignPackInner(jobId, extra));
}

/** alignPack for a caller that already holds the job's lock (fill does, so a racing submit queues behind it). */
export async function alignPackInner(jobId: string, extra: Record<string, string> = {}): Promise<string[]> {
  const job = getJob(jobId);
  const pack = loadPack(jobId);
  const fields = job && pack ? await formQuestions(job) : undefined;
  if (!job || !pack) return [];
  // A TODO seed is replaced by an answer passed with the fill (keyed by the form's own label, maybe under another
  // wording than the API's), and a seed or blank is dropped when the profile can now answer the question itself.
  const ctx = profileCtx(job);
  const answers = Object.fromEntries(Object.entries(pack.answers).flatMap(([q, v]): Array<[string, string]> => {
    if (isSeed(v)) {
      const given = lookup(extra, q);
      if (given !== undefined) return [[q, given]];
    }
    return staleTodo(pack, q, fields, job, ctx) ? [] : [[q, v]];
  }));
  const seeded = fields ? unanswered(fields, { ...answers, ...extra }, job) : [];
  const changed = seeded.length > 0 || Object.keys(answers).length !== Object.keys(pack.answers).length || Object.keys(answers).some(q => answers[q] !== pack.answers[q]);
  if (!changed) return [];
  writePack(jobId, { ...pack, answers: withSeeds(answers, seeded), updatedAt: new Date().toISOString() });
  if (seeded.length) addEvent(jobId, "pack", `Form read: ${seeded.length} required question(s) added as TODO`);
  return seeded;
}

/**
 * Add required questions a fill left blank to the pack as TODOs, so the user can answer them in the dashboard before
 * filling again. The caller holds the job's lock (fill does); questions the pack already has are left alone.
 */
export function seedTodos(jobId: string, labels: string[]): void {
  const pack = labels.length ? loadPack(jobId) : undefined;
  const add = pack ? labels.filter(l => lookup(pack.answers, l) === undefined) : [];
  if (pack && add.length) writePack(jobId, { ...pack, answers: withSeeds(pack.answers, add), updatedAt: new Date().toISOString() });
}

/**
 * After a dashboard draft: the drafter's answers to relocation, office-day, commute or travel questions go back to TODO
 * seeds unless the profile or a saved answer covers that place (fieldmap commitmentPlace), so only the user commits
 * to a city. A TODO the drafter left stays as written. Returns the questions seeded.
 */
export function seedCommitments(jobId: string): string[] {
  const job = getJob(jobId);
  const pack = loadPack(jobId);
  if (!job || !pack) return [];
  const ctx = profileCtx(job);
  const held = Object.keys(pack.answers).filter(q => !TODO.test(pack.answers[q]) && commitmentPlace(q, job) !== undefined
    && !suggest({ key: q, label: q, type: "text", required: true }, ctx));
  if (!held.length) return [];
  writePack(jobId, { ...pack, answers: withSeeds(pack.answers, held) });
  addEvent(jobId, "pack", `Drafter's answer to ${held.length} relocation or office question(s) put back to TODO for the user`);
  return held;
}

/**
 * The user's own edits from the dashboard: merges answers per question and/or replaces the cover letter text.
 * Only questions already in the pack can be edited, and not once the application is submitted or later. Editing a
 * filled (or approved) form's pack voids that fill, so the form is filled again before approval. Re-runs the truth and
 * voice guards, re-renders the letter PDF only when its text changed, and never touches the resume, its PDF
 * or createdAt. Runs under the job's lock and reads the pack inside it, so concurrent edits never drop one.
 */
/**
 * `reviewed` keeps drafted answers as they are (the user read them; a no-honest-link draft must be edited instead), and
 * `drafted` marks answers just written by the why-us drafter as awaiting review. Editing a drafted answer reviews it.
 * `dismiss` sets review-pass problems aside (they stop blocking fill, and stay aside when the answer is edited or the
 * review runs again); `undismiss` brings them back.
 */
export interface ProblemRef { question: string; problem: string }
export interface PackPatch { answers?: Record<string, string>; coverLetter?: string; reviewed?: string[]; drafted?: Record<string, DraftedAnswer>; dismiss?: ProblemRef[]; undismiss?: ProblemRef[] }

export function updatePack(jobId: string, patch: PackPatch): Promise<ApplicationPack> {
  return exclusive(jobId, () => updatePackInner(jobId, patch));
}

async function updatePackInner(jobId: string, patch: PackPatch): Promise<ApplicationPack> {
  const job = getJob(jobId);
  if (!job) throw new Error(`Unknown job: ${jobId}`);
  const prev = loadPack(jobId);
  if (!prev) throw new Error(`No pack for ${jobId}`);
  const status = getApplication(jobId)?.status;
  if (status && SENT.has(status)) throw new Error(`Cannot edit ${jobId}: already ${status}`);
  const reopen = formOpen(status);
  const unknown = [...Object.keys(patch.answers ?? {}), ...(patch.reviewed ?? []), ...[...(patch.dismiss ?? []), ...(patch.undismiss ?? [])].map(d => d.question)]
    .filter(q => !Object.hasOwn(prev.answers ?? {}, q));
  if (unknown.length) throw new Error(`Cannot edit ${jobId}: not a question in this pack: ${unknown.join(", ")}`);
  const master = loadResume();
  if (!master) throw new Error("No master resume yet. Import one first.");

  const answers = { ...prev.answers, ...patch.answers };
  const editedQs = Object.keys(patch.answers ?? {}).filter(q => prev.answers[q] !== answers[q]);
  const edited = editedQs.length;
  const coverLetter = patch.coverLetter === undefined ? prev.coverLetter : patch.coverLetter.trim() || undefined;
  const letterChanged = (coverLetter ?? "") !== (prev.coverLetter ?? "");
  const drafted = { ...prev.drafted };
  for (const q of editedQs) delete drafted[q];
  const kept = (patch.reviewed ?? []).filter(q => Object.hasOwn(drafted, q));
  for (const q of kept) {
    if (drafted[q].noLink) throw new Error(`Cannot keep "${q}" as drafted: no honest link was found, so rewrite it in your own words`);
    delete drafted[q];
  }
  const newDrafts = Object.keys(patch.drafted ?? {});
  Object.assign(drafted, patch.drafted);
  const dismissedBefore = JSON.stringify(prev.dismissedProblems ?? {});
  const dismissed: Record<string, string[]> = Object.fromEntries(Object.entries(prev.dismissedProblems ?? {}).map(([q, ps]) => [q, [...ps]]));
  for (const d of patch.dismiss ?? []) if (!(dismissed[d.question] ??= []).includes(d.problem)) dismissed[d.question].push(d.problem);
  for (const d of patch.undismiss ?? []) dismissed[d.question] = (dismissed[d.question] ?? []).filter(p => p !== d.problem);
  for (const q of Object.keys(dismissed)) if (!dismissed[q].length) delete dismissed[q];
  const dismissChanged = JSON.stringify(dismissed) !== dismissedBefore;
  if (!edited && !letterChanged && !kept.length && !newDrafts.length) {
    if (!dismissChanged) return prev;
    // Dismissing a flag changes no text: no checks to re-run, no form to void.
    const pack: ApplicationPack = { ...prev, updatedAt: new Date().toISOString() };
    if (Object.keys(dismissed).length) pack.dismissedProblems = dismissed; else delete pack.dismissedProblems;
    writePack(jobId, pack);
    const n = (patch.dismiss ?? []).length, u = (patch.undismiss ?? []).length;
    addEvent(jobId, "pack", [n && `Dismissed ${n} review flag(s)`, u && `restored ${u} review flag(s)`].filter(Boolean).join(", "));
    return pack;
  }

  const warnings = checkPack(master, resumeSource(), prev.resume, coverLetter, answers, job.company);
  // render notes (page counts, LaTeX fallback) come from rendering, not from the text checks: keep the ones still true
  warnings.push(...prev.warnings.filter(w => /^Resume renders at/.test(w) || (!letterChanged && /^Cover letter render/.test(w))));
  const pack: ApplicationPack = { ...prev, answers, coverLetter, warnings, updatedAt: new Date().toISOString() };
  if (Object.keys(drafted).length) pack.drafted = drafted; else delete pack.drafted;
  if (Object.keys(dismissed).length) pack.dismissedProblems = dismissed; else delete pack.dismissedProblems;
  if (letterChanged && coverLetter) {
    const c = await renderCoverLetter(coverLetter, loadProfile(), job, packDir(jobId));
    pack.coverLetterPdf = c.pdf;
    warnings.push(...c.warnings);
  } else if (letterChanged) delete pack.coverLetterPdf;

  writePack(jobId, pack);
  if (reopen) voidFill(jobId); // the open form no longer matches: fill again
  const voided = reopen ? `, ${status} form voided: fill again` : "";
  if (newDrafts.length) addEvent(jobId, "pack", `Why-us drafted for your review: ${newDrafts.join(", ")}${voided}`);
  else addEvent(jobId, "pack", `Edited in dashboard: ${edited} answer(s)${letterChanged ? ", cover letter" : ""}${kept.length ? `, ${kept.length} draft(s) kept` : ""}, ${warnings.length} warning(s)${voided}`);
  return pack;
}

export function loadPack(jobId: string): ApplicationPack | undefined {
  const file = join(packPath(jobId), "pack.json");
  if (!existsSync(file)) return undefined;
  try { return JSON.parse(readFileSync(file, "utf8")) as ApplicationPack; } catch { return undefined; }
}

/** Warnings that come from rendering the PDFs or reading the form, not from the text: only a save can refresh them. */
const STORED_ONLY = /^(?:Resume renders at|Cover letter render|No resume_pdf:|Not on the form:)/;

/**
 * The pack as Review shows it: the text checks (truth guard, voice, avoid lists) run again against today's master
 * resume and profile, so a fixed guard or a new proof point clears stale warnings. Render and form notes stay as
 * stored. Never writes the pack file.
 */
export function reviewPack(jobId: string): ApplicationPack | undefined {
  const pack = loadPack(jobId);
  const job = pack && getJob(jobId);
  const master = job && loadResume();
  if (!pack?.resume || !job || !master) return pack;
  const warnings = checkPack(master, resumeSource(), pack.resume, pack.coverLetter, pack.answers ?? {}, job.company);
  return { ...pack, warnings: [...warnings, ...(pack.warnings ?? []).filter(w => STORED_ONLY.test(w))] };
}

/** Location, office and on-site asks a known fact can answer: where the user lives, office days, commuting, on-site. */
const PLACE_ASK = /\b(located|based|live|living|reside|residing|commut\w*|on ?site|in ?person|hybrid|office)\b|\bdays? (a|per) week\b/;

/**
 * The office a question is about, as metros: the places it names, else the job's posted location (all its listed
 * cities), with where that came from. A remote job with no office names none.
 */
export function officeFor(job: Pick<Job, "location" | "remote"> | undefined, question: string): { places: string[]; from: "question" | "posting" | "none"; posted?: string } {
  const named = todoPlaces(question);
  if (named.length) return { places: named, from: "question" };
  const loc = job?.location?.trim() ?? "";
  if (!loc || (job?.remote && !/\b(hybrid|on ?site|office)\b/i.test(loc) && /remote/i.test(loc))) return { places: [], from: "none", ...(loc ? { posted: loc } : {}) };
  const places = [...new Set(loc.split(/[;|/]|\bor\b/).map(p => p.trim()).filter(p => p && !/^remote\b/i.test(p)).map(p => metroOf(p) ?? p.split(",")[0].trim()))].filter(Boolean);
  return { places, from: places.length ? "posting" : "none", posted: loc };
}

/**
 * An answer a known fact settles, for a question the Answers page would otherwise leave to the user: an on-site,
 * office-days, commute or where-are-you-based ask whose office is in the user's own metro (profile.location) is "Yes".
 * Elsewhere or unknown gives no answer, only the office it found, so the user decides. Relocation, pay and start
 * dates are never answered here. Read-only.
 */
export function knownAnswer(job: Pick<Job, "location" | "remote"> | undefined, question: string, location: string | undefined): { answer?: string; office?: string; why?: string } | undefined {
  const L = norm(question);
  if (!PLACE_ASK.test(L) || /relocat|\bvisa\b|sponsor|authori[sz]|salary|compensation/.test(L)) return undefined;
  const office = officeFor(job, question);
  const where = office.places.join(" or ");
  const officeNote = office.from === "question" ? undefined : office.from === "posting" ? `Office from the posting: ${office.posted}` : office.posted ? `The posting lists ${office.posted}, no office` : "The posting names no office";
  const home = location ? (metroOf(location) ?? location) : undefined;
  // "Where are you based?" is answered with the place itself, not Yes.
  if (location && /^(where|which (city|location)|what (city|location)|current (city|location)|location)\b/.test(L)) return { answer: location, why: "your profile location" };
  const yesNo = /^(are|is|can|could|do|does|will|would|have|i m|i am|im|i understand|i acknowledge|i confirm|confirm|please confirm)\b/.test(L) || /\b(are you|can you|willing|able to|open to|comfortable)\b/.test(L);
  if (home && yesNo && office.places.some(p => p === home || norm(location!).includes(norm(p)))) {
    return { answer: "Yes", ...(officeNote ? { office: officeNote } : {}), why: `${where} office; your profile says ${location}` };
  }
  return officeNote ? { office: officeNote } : undefined;
}

/**
 * A work-history field of a form's Employment block ("End date month"), told apart from a bare question by the form
 * as last read: the job on the resume it belongs to, and the value the resume gives when it has one. A current job
 * has no end date, so its end fields get a note and no answer. Read-only.
 */
export function historyField(job: Job, question: string, resume: Resume | undefined = loadResume() ?? undefined): { answer?: string; note: string } | undefined {
  const field = cachedFormQuestions(job.id)?.find(f => f.label === question || similarity(question, f.label) >= MATCH_MIN);
  // Greenhouse's Employment and Education labels show up only on the live form; a bare date label is one of them.
  const bare = !field && /^(start|end) date (month|year)$/.test(norm(question));
  if (field?.section !== "employment" && !bare) return undefined;
  const newest = newestJob(resume);
  if (!newest) return { note: "Work history field: your resume has no jobs to take it from" };
  const span = `${newest.start ?? "?"} to ${newest.end?.trim() || "Present"}`;
  const L = norm(question);
  const answer = employmentValue(L, resume);
  const open = !/\b(19|20)\d{2}\b/.test(newest.end ?? "");
  const edu = /\byear\b/.test(L) && bare ? loadProfile()?.education?.[0] : undefined;
  const note = `Work history, newest job on your resume: ${newest.title} at ${newest.company}, ${span}${edu ? `. If this sits in the Education block instead: ${edu.school}${edu.endYear ? `, ${edu.endYear}` : ""}` : ""}`;
  if (answer) return { answer, note };
  return { note: open && /\bend\b/.test(L) ? `${note}. It has no end date: if it has ended, add the end month to your resume; if it is current, tick the form's current-job box and leave this blank` : note };
}

/** What a card on the Answers page shows to answer a form question: the field's options, its type and section. Read-only. */
export function fieldContext(jobId: string, question: string): { options?: string[]; type?: string; section?: string; multi?: true } | undefined {
  const fields = cachedFormQuestions(jobId);
  const field = fields?.find(f => f.label === question) ?? fields?.find(f => similarity(question, f.label) >= MATCH_MIN);
  if (!field) return undefined;
  const options = field.options?.filter(o => o.trim() && !/^(select|choose)\b|^-+$/i.test(o.trim()));
  const multi = field.type === "checkbox" || /\bselect (up to )?(\d+|two|three|all|any|multiple)\b|\(select \d+\)|all that apply/i.test(question);
  return { ...(options?.length ? { options } : {}), type: field.type, ...(field.section ? { section: field.section } : {}), ...(multi && options?.length ? { multi: true as const } : {}) };
}
