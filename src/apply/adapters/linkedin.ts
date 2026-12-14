import type { Locator, Page } from "playwright";
import type { FormField, Job } from "../../types.js";
import { isLinkedInJob, linkedInJobId } from "../detect.js";
import { fillField, type Adapter } from "./common.js";

/**
 * LinkedIn Easy Apply. The form is a modal wizard (<dialog open>) inside the user's own signed-in LinkedIn session:
 * contact info, resume, screening questions, then a review page with "Submit application".
 *
 * OpenApply fills each step and clicks Next / Review, and never clicks Submit: LinkedIn restricts accounts that
 * submit by automation, so the user clicks Submit themselves in the open window (userSubmits). The pace is a
 * person's (pauses between fields and steps, typed text), and the engine allows few LinkedIn fills a day.
 *
 * Layout as seen on the live site on 2026-12-09: class names are hashed, so everything keys off roles, aria-labels,
 * button text and the per-question wrapper `[componentkey^="easyApplyFieldFocus"]` (first <p> or <label> = question).
 * Radio options carry the question as aria-label; the option text is in a sibling <p>.
 */

export const DIALOG = "dialog[open]";
const QUESTION = '[componentkey^="easyApplyFieldFocus"]';
/** The Easy Apply button on a job page (the external "Apply" link is not one). */
const EASY_APPLY = 'button[aria-label^="Easy Apply"], button:has-text("Easy Apply")';
/** The only proof an Easy Apply went in. */
export const LINKEDIN_SENT = /your application was sent|application (was )?sent to/i;
/** Checkboxes OpenApply leaves alone: "top choice" spends a Premium monthly allowance; following the company is the user's call. */
const LEAVE_ALONE = /top choice|^follow\b|stay up to date/i;

/** Pause like a person. OPENAPPLY_PACE=0 (tests) turns pauses and typing delays off. */
const paced = () => process.env.OPENAPPLY_PACE !== "0";
export async function pause(page: Page, minMs: number, maxMs: number): Promise<void> {
  if (paced()) await page.waitForTimeout(minMs + Math.random() * (maxMs - minMs));
}

const LOGIN = /\/(login|authwall|checkpoint|uas\/login|signup)/;

/** The open Easy Apply modal (the newest one: "Save this application?" can stack on top). */
const modal = (page: Page): Locator => page.locator(DIALOG).filter({ has: page.locator("input, select, textarea, button") }).first();

function buttonNamed(scope: Locator, re: RegExp): Locator {
  return scope.locator("button").filter({ hasText: re }).filter({ visible: true });
}

/** Open the Easy Apply modal on the job page, or explain plainly why it cannot be opened. */
async function openModal(page: Page): Promise<void> {
  if (LOGIN.test(page.url())) throw new Error("LinkedIn wants you signed in. Sign in to LinkedIn once in the OpenApply browser window, then fill again.");
  if (await page.locator(DIALOG).filter({ has: page.locator(QUESTION + ", input, select") }).count()) return; // already open
  const btn = page.locator(EASY_APPLY).filter({ visible: true }).first();
  await btn.waitFor({ timeout: 15_000 }).catch(() => {});
  if (!(await btn.count())) {
    const body = await page.locator("body").innerText({ timeout: 2000 }).catch(() => "");
    if (/\bapplied\b.*\bago\b|application (was )?sent|you applied/i.test(body)) {
      throw new Error("LinkedIn shows you already applied to this job. Nothing was filled.");
    }
    if (/sign in|join now/i.test(body) && !/easy apply/i.test(body)) {
      throw new Error("LinkedIn wants you signed in. Sign in to LinkedIn once in the OpenApply browser window, then fill again.");
    }
    throw new Error("This LinkedIn job has no Easy Apply button (it applies on the company's site, or it is closed). Apply on the company's own form instead.");
  }
  await pause(page, 800, 2000);
  await btn.click();
  await page.locator(DIALOG).first().waitFor({ timeout: 15_000 });
  await pause(page, 600, 1400);
}

/** Runs in the page: every question on the current step, tagged with data-oa-key. Self-contained (Playwright serializes it). */
function scanStep(args: { dialog: string; question: string; start: number; leaveAlone: string }): FormField[] {
  const clean = (s: string | null | undefined) => (s || "").replace(/[*✱]/g, "").replace(/\s+/g, " ").trim();
  const leave = new RegExp(args.leaveAlone, "i");
  const dialogs = Array.from(document.querySelectorAll(args.dialog));
  const d = dialogs.filter(x => x.querySelector("input, select, textarea")).pop();
  if (!d) return [];
  d.querySelectorAll("[data-oa-key]").forEach(e => e.removeAttribute("data-oa-key"));
  let n = args.start;
  const out: FormField[] = [];
  const visible = (e: Element) => e.getClientRects().length > 0 || (e as HTMLInputElement).type === "radio" || (e as HTMLInputElement).type === "checkbox";
  const labelFor = (el: Element): string => {
    const lf = el.id ? d.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
    if (lf && clean(lf.textContent)) return lf.textContent || "";
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const t = by.split(/\s+/).map(id => document.getElementById(id)?.textContent || "").join(" ");
      if (clean(t)) return t;
    }
    if (el.getAttribute("aria-label")) return el.getAttribute("aria-label") || "";
    const q = el.closest(args.question);
    const first = q?.querySelector("p, label, legend");
    return first?.textContent || el.getAttribute("placeholder") || "";
  };
  /** Option text: a non-empty label[for], else the first text met walking up (the sibling <p>), stopping at the group. */
  const optionText = (inp: Element, group: Element): string => {
    const lf = inp.id ? d.querySelector(`label[for="${CSS.escape(inp.id)}"]`) : null;
    if (lf && clean(lf.textContent)) return clean(lf.textContent);
    let p: Element | null = inp.parentElement;
    while (p && p !== group) {
      const t = clean((p as HTMLElement).innerText);
      if (t) return t;
      p = p.parentElement;
    }
    return clean((inp as HTMLInputElement).value === "on" ? "" : (inp as HTMLInputElement).value);
  };
  const requiredOf = (el: Element, raw: string, q: Element | null) =>
    (el as HTMLInputElement).required || el.getAttribute("aria-required") === "true" || /[*✱]/.test(raw) ||
    !!(q && /[*✱]\s*$/.test(q.querySelector("p, label, legend")?.textContent || ""));

  // Radio and checkbox groups first, keyed by their question wrapper (or fieldset, or name).
  const groups = new Map<Element | string, HTMLInputElement[]>();
  const all = Array.from(d.querySelectorAll("input, select, textarea")) as HTMLInputElement[];
  const order: Array<[FormField, Element]> = [];
  for (const el of all) {
    const tag = el.tagName.toLowerCase();
    const t = (el.getAttribute("type") || "text").toLowerCase();
    if (tag === "input" && ["hidden", "submit", "button", "reset", "image", "search", "file"].includes(t)) continue;
    if (t === "radio" || t === "checkbox") {
      // The resume picker: a radio per stored resume (aria-label "<name>.pdf"). The upload button handles the resume.
      if (/\.(pdf|docx?)$/i.test(el.getAttribute("aria-label") || "")) continue;
      const g = el.closest(args.question) || el.closest("fieldset") || el.name || el.id;
      groups.set(g, [...(groups.get(g) || []), el]);
      continue;
    }
    if (el.getAttribute("aria-hidden") === "true" || !visible(el)) continue;
    const raw = labelFor(el);
    const key = `oa-${++n}`;
    el.setAttribute("data-oa-key", key);
    const f: FormField = { key, label: clean(raw), type: "text", required: requiredOf(el, raw, el.closest(args.question)) };
    if (tag === "textarea") f.type = "textarea";
    else if (tag === "select") {
      f.type = "select";
      f.options = Array.from((el as unknown as HTMLSelectElement).options)
        .filter(o => o.value !== "" && !/^(select|choose|--|please select)/i.test(clean(o.text)))
        .map(o => clean(o.text));
      const cur = (el as unknown as HTMLSelectElement).selectedOptions[0];
      if (cur && cur.value !== "" && f.options.includes(clean(cur.text))) { f.suggested = clean(cur.text); f.source = "linkedin"; }
    } else if (el.getAttribute("role") === "combobox") f.type = "combobox";
    else if (["email", "tel", "url", "number", "date"].includes(t)) f.type = t as FormField["type"];
    if (f.type !== "select" && clean(el.value)) { f.suggested = el.value.trim(); f.source = "linkedin"; }
    if (f.label && leave.test(f.label)) continue;
    order.push([f, el]);
  }
  for (const [g, inputs] of groups) {
    const first = inputs[0];
    const q = typeof g === "string" ? null : g;
    const groupEl = first.closest("fieldset") || q || d;
    const raw = (q && q.querySelector("p, label, legend")?.textContent) || first.getAttribute("aria-label") || labelFor(first);
    const options = inputs.map(i => optionText(i, groupEl));
    const label = clean(raw) || options[0] || "";
    if (leave.test(label) || (inputs.length === 1 && leave.test(options[0] || ""))) continue;
    const key = `oa-${++n}`;
    inputs.forEach(i => i.setAttribute("data-oa-key", key));
    const f: FormField = {
      key, label, type: first.type === "radio" ? "radio" : "checkbox",
      required: inputs.some(i => requiredOf(i, raw, q)), options,
    };
    const checked = inputs.map((i, k) => i.checked ? options[k] : "").filter(Boolean);
    if (checked.length) { f.suggested = checked.join(", "); f.source = "linkedin"; }
    order.push([f, first]);
  }
  // Upload buttons (resume, cover letter): LinkedIn adds the file input only when the button is clicked.
  for (const b of Array.from(d.querySelectorAll("button")) as HTMLButtonElement[]) {
    const m = clean(b.innerText || b.getAttribute("aria-label")).match(/^upload (resume|cover letter)$/i);
    if (!m) continue;
    const key = `oa-${++n}`;
    b.setAttribute("data-oa-key", key);
    const resume = /resume/i.test(m[1]);
    // A stored resume already selected counts as an answer LinkedIn will send.
    const picked = resume && Array.from(d.querySelectorAll<HTMLInputElement>('input[type="radio"]'))
      .find(r => r.checked && /\.(pdf|docx?)$/i.test(r.getAttribute("aria-label") || ""));
    const f: FormField = { key, label: resume ? "Resume" : "Cover letter", type: "file", required: resume };
    if (picked) { f.suggested = picked.getAttribute("aria-label") || ""; f.source = "linkedin"; }
    order.push([f, b]);
  }
  return order
    .sort((a, b) => a[1].compareDocumentPosition(b[1]) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1)
    .map(([f]) => f);
}

/** Type like a person (short values); long answers are pasted after a pause, as people paste drafted text. */
async function typeText(page: Page, el: Locator, value: string): Promise<void> {
  if (!paced() || value.length > 120) { await el.fill(value); return; }
  await el.click().catch(() => {});
  await el.fill("");
  await el.pressSequentially(value, { delay: 35 + Math.random() * 45 });
}

export type StepResult =
  | { kind: "next" }
  | { kind: "review" }
  | { kind: "stuck"; errors: string[] };

/**
 * Move to the next step (Next / Continue / Review). Returns review once the Submit button is on screen. Never clicks
 * Submit. stuck: LinkedIn kept the step (errors shown under fields, or no button to go on).
 */
export async function advance(page: Page): Promise<StepResult> {
  const m = modal(page);
  if (await buttonNamed(m, /submit application/i).count()) return { kind: "review" };
  const go = buttonNamed(m, /^\s*(next|continue|review)\b/i).last();
  if (!(await go.count())) return { kind: "stuck", errors: ["no Next or Review button on this step"] };
  const before = await m.locator("[role=progressbar]").getAttribute("aria-valuenow").catch(() => null);
  const keys = await m.locator("[data-oa-key]").evaluateAll(es => es.map(e => e.getAttribute("data-oa-key") || "")).catch(() => [] as string[]);
  await pause(page, 1200, 3200);
  await go.click();
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(250);
    if (await buttonNamed(m, /submit application/i).count()) return { kind: "review" };
    const now = await m.locator("[role=progressbar]").getAttribute("aria-valuenow").catch(() => null);
    const stillTagged = await m.locator("[data-oa-key]").count().catch(() => 0);
    if ((now !== null && now !== before) || (keys.length && !stillTagged)) return { kind: "next" };
  }
  const errors = await stepErrors(page);
  return errors.length ? { kind: "stuck", errors } : { kind: "next" };
}

/** Validation messages LinkedIn shows on the current step. */
export async function stepErrors(page: Page): Promise<string[]> {
  const m = modal(page);
  const texts = await m.locator('[role="alert"], [id^="error-message"], [class*="error"]').filter({ visible: true }).allInnerTexts().catch(() => [] as string[]);
  return [...new Set(texts.map(t => t.replace(/\s+/g, " ").trim()).filter(Boolean))].slice(0, 5);
}

export const isReview = async (page: Page): Promise<boolean> => (await buttonNamed(modal(page), /submit application/i).count()) > 0;

/** Step-wise adapter: the engine calls discover/fill per step and advance between steps (see engine fillSteps). */
export const linkedin: Adapter & {
  advance: typeof advance; isReview: typeof isReview; stepErrors: typeof stepErrors; userSubmits: true;
} = {
  name: "linkedin",
  matches: isLinkedInJob,
  applyUrl(job: Job) {
    const id = linkedInJobId(job.applyUrl || job.url);
    return id ? `https://www.linkedin.com/jobs/view/${id}/` : job.applyUrl || job.url;
  },
  async discover(page) {
    await openModal(page);
    const start = Number(await page.evaluate(() => (window as any).__oaKeys ?? 0).catch(() => 0));
    const fields = await page.evaluate(scanStep, { dialog: DIALOG, question: QUESTION, start, leaveAlone: LEAVE_ALONE.source });
    // Keys keep counting across steps so a later step never reuses an earlier key.
    await page.evaluate(n => { (window as any).__oaKeys = n; }, start + fields.length + 50).catch(() => {});
    return fields;
  },
  async fill(page, field, value) {
    if (field.source === "linkedin" && field.suggested === value) return; // LinkedIn already holds this answer
    await pause(page, 500, 1500);
    const el = page.locator(`[data-oa-key="${field.key}"]`).first();
    if (field.type === "file") {
      const [chooser] = await Promise.all([page.waitForEvent("filechooser", { timeout: 10_000 }), el.click()]);
      await chooser.setFiles(value);
      await page.waitForTimeout(1500); // the upload lands and LinkedIn selects it
      return;
    }
    if (["text", "textarea", "email", "tel", "url", "number"].includes(field.type)) return typeText(page, el, value);
    await fillField(page, field, value);
  },
  async submit() {
    throw new Error("OpenApply never clicks Submit on LinkedIn: click Submit application in the open window yourself.");
  },
  async confirmSubmitted(page) {
    if (page.isClosed()) return false;
    const text = await page.locator("body").innerText({ timeout: 2000 }).catch(() => "");
    return LINKEDIN_SENT.test(text);
  },
  strictSuccess: true,
  advance, isReview, stepErrors,
  userSubmits: true,
};
