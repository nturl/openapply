import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./offline.js";

const home = mkdtempSync(join(tmpdir(), "oa-http-rsi-"));
process.env.OPENAPPLY_HOME = home;
const db = await import("../src/db.js");
const track = await import("../src/track.js");
const { startServer } = await import("../src/server/http.js");

const ID = "greenhouse:acme:1";
db.upsertJobs([{
  id: ID, ats: "greenhouse" as const, boardSlug: "acme", company: "Acme",
  title: "Engineer", location: "NYC", remote: false, description: "x".repeat(900), url: "https://x", applyUrl: "https://x",
}]);

let srv: Awaited<ReturnType<typeof startServer>>;
const uiDir = mkdtempSync(join(tmpdir(), "oa-ui-rsi-"));
before(async () => { srv = await startServer(0, { uiDir }); });
after(async () => { await srv.close(); });

const j = async (path: string) => {
  const r = await fetch(srv.url + path);
  return { status: r.status, body: await r.json() as any };
};

test("GET /api/pipeline sends job descriptions cut to 400 characters", async () => {
  db.setFullDescription(ID, "y".repeat(5000));
  track.saveJob(ID);
  const p = await j("/api/pipeline");
  assert.equal(p.status, 200);
  const items = p.body.items as any[];
  assert.ok(items.length >= 1);
  for (const a of items) assert.ok(a.job.description.length <= 400, `description is ${a.job.description.length} chars`);
});

test("GET /api/followups never closes a quiet row as no_reply", async () => {
  const o = await import("../src/outreach.js");
  const s = o.logOutreach({ company: "Quiet", person: "Q", channel: "email" });
  db.getDb().prepare("UPDATE outreach SET status = 'sent', follow_ups = 3, last_touch_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 10 * 86400e3).toISOString(), s.id);
  assert.equal((await j("/api/followups")).status, 200);
  assert.equal((await j("/api/followups")).status, 200);
  assert.equal(o.listOutreach({ company: "Quiet" }).find(x => x.id === s.id)!.status, "sent");
});

test("PUT /api/profile with the Profile page's payload keeps every field the page does not render", async () => {
  const profile = await import("../src/profile.js");
  profile.saveProfile({
    firstName: "Robert", lastName: "Doe", email: "r@x.com", preferredName: "Bob", github: "https://github.com/x",
    address: { street: "1 Main St", city: "Brooklyn", state: "NY", zip: "11211" }, nonCompete: false, relativesAtEmployers: false,
    proofPoints: ["shipped x"], voiceSamples: ["I wrote this."], avoidClaims: ["never say y"],
    education: [{ school: "State U", degree: "BA" }], savedAnswers: { "When can you start": "Two weeks" },
    eeo: { gender: "Man|Male", orientation: "Heterosexual|Straight", transgender: "No", veteran: "No", disability: "No" },
    targets: { titles: ["Engineer"], seniority: ["senior"] },
  } as any);
  const before = profile.loadProfile() as any;
  // What collectProfile() sends: only the fields the form renders.
  const form = {
    firstName: "Robert", lastName: "Doe", email: "r@x.com", phone: "555", location: "NYC", pronouns: "",
    linkedin: "", github: "https://github.com/x", website: "", workAuthorizedUS: true,
    salaryExpectation: "", noticePeriod: "",
    targets: { titles: ["Engineer"], keywords: [], locations: [], seniority: ["senior"], remoteOk: false, excludeCompanies: [], excludeKeywords: [] },
    eeo: { gender: "Man|Male", race: "Decline to self-identify", hispanic: "Decline to self-identify", veteran: "No", disability: "No" },
  };
  const r = await fetch(srv.url + "/api/profile", { method: "PUT", headers: { "content-type": "application/json", "x-openapply": "1" }, body: JSON.stringify(form) });
  assert.equal(r.status, 200);
  const after = profile.loadProfile() as any;
  for (const k of ["preferredName", "address", "nonCompete", "relativesAtEmployers", "proofPoints", "voiceSamples", "avoidClaims", "education", "savedAnswers"]) {
    assert.deepEqual(after[k], before[k], k);
  }
  assert.equal(after.eeo.orientation, "Heterosexual|Straight");
  assert.equal(after.eeo.transgender, "No");
  assert.equal(after.eeo.gender, "Man|Male");
});

const SEED = "TODO (Sam): answer this form question";
const profileMod = await import("../src/profile.js");
const tailorMod = await import("../src/tailor.js");
const todoJob = (n: number, company: string, extra: Partial<Parameters<typeof db.upsertJobs>[0][number]> = {}) => {
  const id = `greenhouse:${company.toLowerCase()}:${n}`;
  db.upsertJobs([{ id, ats: "greenhouse" as const, boardSlug: company.toLowerCase(), company, title: "Forward Deployed Engineer",
    location: "New York, NY", remote: false, description: "x", url: "u", applyUrl: "u", ...extra }]);
  return id;
};
const todoPack = (id: string, answers: Record<string, string>) => tailorMod.writePack(id, { jobId: id,
  resume: { name: "Jane Doe", contact: {}, experience: [], education: [] }, answers, warnings: [], createdAt: "2026-11-01T00:00:00.000Z" });
const todoJobs = (groups: any[], id: string) => groups.filter(g => g.jobs.some((x: any) => x.jobId === id)).map(g => g.question).sort();

test("GET /api/todos leaves out a TODO seed the form mapper now fills from the profile or resume; the user's own TODO on pay stays", async () => {
  profileMod.saveProfile({ firstName: "Jane", lastName: "Doe", email: "jane@example.com", location: "New York, NY",
    savedAnswers: { "What are your salary expectations?": "$140K-$180K base" } });
  profileMod.saveResume({ name: "Jane Doe", contact: {}, education: [], experience: [
    { company: "Initech", title: "Forward Deployed Engineer", start: "Feb 2022", end: "Nov 2024", bullets: [] }] } as any);
  const id = todoJob(301, "Natera");
  // the public form lists the salary question; the Employment block's labels only show up on the live form
  db.kvSetJson(`formq:${id}`, { at: 0, fields: [{ key: "q1", label: "What are your salary expectations?", type: "text", required: true }] });
  todoPack(id, { "Title": SEED, "End date month": SEED, "What are your salary expectations?": "TODO (Sam): one number, see answers.md",
    "Why Natera?": "TODO (Sam): one true reason." });
  db.setApplication(id, { status: "drafted" });
  assert.deepEqual(todoJobs((await j("/api/todos")).body, id), ["Pay expectations", "Why Natera?"]);
  // and the fill gate agrees: lining the pack up with the form drops the same TODOs
  await tailorMod.alignPack(id);
  assert.deepEqual(tailorMod.packTodos(tailorMod.loadPack(id)), ["What are your salary expectations?", "Why Natera?"]);
});

test("GET /api/todos leaves out a pack whose role already went in under another job id", async () => {
  const sent = todoJob(311, "Hatch"), dup = todoJob(312, "Hatch"), other = todoJob(313, "Hatch", { title: "Account Executive" });
  db.setApplication(sent, { status: "submitted", submittedAt: "2026-11-02T00:00:00.000Z" });
  for (const id of [dup, other]) { todoPack(id, { "How many years experience do you have in this role?": SEED }); db.setApplication(id, { status: "drafted" }); }
  const groups = (await j("/api/todos")).body;
  assert.deepEqual(todoJobs(groups, dup), [], "the same role at Hatch was submitted: its drafted twin is not open work");
  assert.deepEqual(todoJobs(groups, other), ["How many years experience do you have in this role?"], "another role at the same company still is");
});

test("GET /api/todos lists near-identical asks under one heading, each pack keeping its own question; legal agreements stay apart", async () => {
  profileMod.saveProfile({ savedAnswers: { "What are your salary expectations?": "", "When can you start": null } } as any); // nothing saved for these asks
  const asks: Record<string, string[]> = {
    Castai: ["We use Metaview to help our interviewers focus on the conversation instead of taking notes. Do you consent to Metaview transcribing our interviews? Metaview privacy policy: https://www.metaview.ai/privacy-policy", "Applicant Privacy Policy"],
    Legora: ["Interview Recording Consent", "Are you comfortable working 5 days/week on-site in Manhattan, NYC?", "Background Check Consent"],
    Ramp: ["Can you work from our NYC HQ 4-5 days a week?"],
    Melo: ["Earliest start date", "Expected salary (gross, in EUR)"],
    Fireworks: ["If offered a position, what is your ideal start-date?", "Do you have any initial compensation expectations?"],
    Foley: ["Employment at Foley is contingent upon the successful completion of a background check and, if applicable to the role, a drug screening, in accordance with federal, state, and local laws. Do you acknowledge and agree to these conditions?"],
    Anthropic: ["Please read the arbitration agreement below", "Agreement to Arbitrate"],
  };
  const ids: Record<string, string> = {};
  for (const [co, qs] of Object.entries(asks)) {
    ids[co] = todoJob(321, co);
    todoPack(ids[co], Object.fromEntries(qs.map(q => [q, SEED])));
    db.setApplication(ids[co], { status: "drafted" });
  }
  const groups = ((await j("/api/todos")).body as any[]).filter(g => g.jobs.some((x: any) => Object.values(ids).includes(x.jobId)));
  const under = (topic: string) => groups.find(g => g.topic === topic)?.jobs.filter((x: any) => Object.values(ids).includes(x.jobId)).map((x: any) => `${x.company}: ${x.question}`).sort();
  const ask = (co: string, i: number) => `${co}: ${asks[co][i]}`;
  assert.deepEqual(under("recording"), [ask("Castai", 0), ask("Legora", 0)]);
  assert.deepEqual(under("onsite"), [ask("Legora", 1), ask("Ramp", 0)]);
  assert.deepEqual(under("start"), [ask("Fireworks", 0), ask("Melo", 0)]);
  assert.deepEqual(under("pay"), [ask("Fireworks", 1), ask("Melo", 1)]);
  assert.deepEqual(under("background"), [ask("Foley", 0), ask("Legora", 2)]);
  for (const q of ["Applicant Privacy Policy", "Please read the arbitration agreement below", "Agreement to Arbitrate"]) {
    const g = groups.find(g => g.question === q);
    assert.ok(g && !g.topic && g.jobs.length === 1, q);
  }
  assert.ok(groups.every(g => g.jobs.every((x: any) => typeof x.question === "string")), "every row names the question its pack asks");
});

test("GET /api/todos puts what unblocks the most packs first and long free-text questions last", async () => {
  const asks: Record<string, string[]> = {
    Ord1: ["Interview Recording Consent"],
    Ord2: ["We use Metaview to record and transcribe our interviews. Do we have your permission?", "Why Ord2?"],
    Ord3: ["Agreement to Arbitrate"],
    Ord4: ["Are you open to being onsite in our NYC office?"], // same place as Ord5: on-site asks group by place
    Ord5: ["Can you work from our NYC HQ 4-5 days a week?"],
    Ord6: ["Do you have at least 4 years of experience working with Enterprise clients?", "Describe a design system decision you made that you had to defend."],
  };
  const ids = Object.entries(asks).map(([co, qs]) => {
    const id = todoJob(331, co);
    todoPack(id, Object.fromEntries(qs.map(q => [q, SEED])));
    db.setApplication(id, { status: "drafted" });
    return id;
  });
  const order = ((await j("/api/todos")).body as any[]).filter(g => g.jobs.some((x: any) => ids.includes(x.jobId))).map(g => g.topic ?? g.question);
  assert.deepEqual(order.slice(0, 4), ["onsite", "recording", "Agreement to Arbitrate", "Do you have at least 4 years of experience working with Enterprise clients?"],
    "onsite unblocks two packs, recording one of its two, arbitration one; the experience question unblocks none");
  assert.deepEqual(order.slice(4).sort(), ["Describe a design system decision you made that you had to defend.", "Why Ord2?"]);
});

test("GET /api/todos: under one topic heading, only the same ask (same wording) shares one answer", async () => {
  const asks: Record<string, string> = {
    Same1: "Are you comfortable working 5 days a week on-site in our NYC office?",
    Same2: "Are you comfortable working 5 days a week on-site in our NYC office ?",
    Bay: "Are you comfortable working 2 days a week on-site in the Bay Area?",
  };
  const ids: Record<string, string> = {};
  for (const [co, q] of Object.entries(asks)) {
    ids[co] = todoJob(341, co);
    todoPack(ids[co], { [q]: SEED });
    db.setApplication(ids[co], { status: "drafted" });
  }
  // On-site asks are also split by the place they name, so NYC and Bay Area rows may sit in different groups.
  const rows = ((await j("/api/todos")).body as any[]).filter(g => g.topic === "onsite").flatMap(g => g.jobs);
  const ask = (co: string) => rows.find((x: any) => x.jobId === ids[co]).ask;
  assert.ok(ask("Same1"));
  assert.equal(ask("Same1"), ask("Same2"), "the same wording is the same ask");
  assert.notEqual(ask("Same1"), ask("Bay"), "2 days in the Bay Area is a different ask from 5 days in NYC");
});

const { writeFileSync } = await import("node:fs");
const { packDir } = await import("../src/paths.js");
/** A drafted pack for a new Acme-board job; returns the job id. */
const packFor = (n: string, company: string, answers: Record<string, string>, extra: Record<string, unknown> = {}) => {
  const id = `greenhouse:acme:${n}`;
  db.upsertJobs([{ id, ats: "greenhouse" as const, boardSlug: "acme", company, title: `Role ${n}`, location: "NYC", remote: false, description: "x", url: "https://x", applyUrl: "https://x", ...extra } as any]);
  writeFileSync(join(packDir(id), "pack.json"), JSON.stringify({ jobId: id, resume: { name: "Jane Doe", contact: {}, experience: [], education: [] },
    answers, warnings: [], createdAt: "2026-11-01T00:00:00.000Z" }));
  db.setApplication(id, { status: "drafted" });
  return id;
};

test("GET /api/todos marks a why-us question OpenApply can draft, in any wording", async () => {
  const Q = "We believe every person at Greptile has something to contribute. What do you bring to the table and why is Greptile the right place for you?";
  const id = packFor("71", "Greptile", { [Q]: "TODO (Sam): one true reason.", "Relocate?": "" });
  const groups = (await j("/api/todos")).body as any[];
  const row = (q: string) => groups.find(g => g.question === q)?.jobs.find((x: any) => x.jobId === id);
  assert.equal(row(Q)?.whyUs, true);
  assert.equal(row("Relocate?")?.whyUs, undefined);
});

test("GET /api/jobs/:id suggests profile values for the pack's empty answers, and only those", async () => {
  const profile = await import("../src/profile.js");
  profile.saveProfile({ ...(profile.loadProfile() as any), github: "https://github.com/jane", linkedin: "https://linkedin.com/in/jane" });
  const id = packFor("72", "Greptile", { "GitHub URL": "", "LinkedIn Profile": "https://linkedin.com/in/other", "Relocate?": "", "Why Greptile?": "TODO (Sam): one true reason." });
  const r = await j(`/api/jobs/${encodeURIComponent(id)}`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.suggested, { "GitHub URL": "https://github.com/jane" });
});

test("GET /api/todos splits on-site asks by the place each names, and hints when a located-in question names another metro", async () => {
  profileMod.saveProfile({ location: "New York, NY" } as any);
  const asks: Record<string, string> = {
    Plc1: "Are you comfortable working 5 days/week on-site in Manhattan, NYC?",
    Plc2: "Can you work from our NYC HQ 4-5 days a week?",
    Plc3: "Are you currently located in the Bay area and willing to work on-site?",
    Plc4: "Please confirm you are able to be in-person in San Francisco, CA or New York City, NY.",
    Plc5: "If applying for Bay Area or NYC Metro role, are you available to work onsite at the corporate office?",
    Plc6: "Are you open to being onsite?",
    Plc7: "Are you able to come into the office four days per week?",
    Plc8: "Are you located in the Chicagoland area?",
    Plc9: "This role requires being in our NYC office 5 days a week. Are you currently based in NYC or willing to relocate?",
  };
  const ids: Record<string, string> = {};
  for (const [co, q] of Object.entries(asks)) {
    ids[co] = todoJob(341, co);
    todoPack(ids[co], { [q]: SEED });
    db.setApplication(ids[co], { status: "drafted" });
  }
  const groups = ((await j("/api/todos")).body as any[]).filter(g => g.jobs.some((x: any) => Object.values(ids).includes(x.jobId)));
  const mine = (g: any) => g.jobs.filter((x: any) => Object.values(ids).includes(x.jobId));
  const together = groups.map(g => mine(g).map((x: any) => x.company).sort().join(",")).sort();
  assert.deepEqual(together, ["Plc1,Plc2,Plc9", "Plc3", "Plc4,Plc5", "Plc6,Plc7", "Plc8"], "one group per place; no place named is a group of its own");
  assert.ok(groups.filter(g => mine(g).length > 1).every(g => g.topic === "onsite"));
  const hints = Object.fromEntries(groups.flatMap(mine).map((x: any) => [x.company, x.hint]));
  assert.equal(hints.Plc8, "Your profile says New York, NY");
  assert.equal(hints.Plc3, "Your profile says New York, NY");
  for (const co of ["Plc1", "Plc2", "Plc4", "Plc5", "Plc6", "Plc7", "Plc9"]) assert.equal(hints[co], undefined, co);
});

test("GET /api/pipeline counts each saved or drafted pack's open answers the way /api/todos does", async () => {
  const blocked = todoJob(401, "Pipecount"), ready = todoJob(402, "Pipecount", { title: "Account Executive" }), bare = todoJob(403, "Pipecount", { title: "Sales Engineer" });
  todoPack(blocked, { "Why Pipecount?": "TODO (Sam): one true reason.", "Relocate?": "" });
  todoPack(ready, { "Why Pipecount?": "Because I built the thing." });
  for (const id of [blocked, ready]) db.setApplication(id, { status: "drafted" });
  track.saveJob(bare);
  const items = (await j("/api/pipeline")).body.items as any[];
  const todos = (id: string) => items.find(a => a.jobId === id).todos;
  assert.equal(todos(blocked), todoJobs((await j("/api/todos")).body, blocked).length);
  assert.equal(todos(blocked), 2);
  assert.equal(todos(ready), 0);
  assert.equal(todos(bare), undefined, "no pack yet: nothing to count");
  const sent = todoJob(404, "Pipedup"), dup = todoJob(405, "Pipedup", { location: "Remote" });
  db.setApplication(sent, { status: "submitted", submittedAt: "2026-11-02T00:00:00.000Z" });
  todoPack(dup, { "Why Pipedup?": SEED }); db.setApplication(dup, { status: "drafted" });
  const again = (await j("/api/pipeline")).body.items as any[];
  assert.equal(again.find(a => a.jobId === dup).todos, undefined, "the role already went in: /api/todos leaves it out, so no count either");
});

test("GET /api/pipeline says why a needs-you row stopped: the latest submit event", async () => {
  const id = todoJob(501, "Stuckco");
  db.setApplication(id, { status: "needs_human" });
  db.addEvent(id, "failed", JSON.stringify({ summary: "Could not click submit: timeout. The browser is left open.", screenshot: "x.png" }));
  db.addEvent(id, "note", "looked at it");
  const row = ((await j("/api/pipeline")).body.items as any[]).find(a => a.jobId === id);
  assert.equal(row.reason, "The Submit button could not be clicked. Open the form and submit it yourself, or re-fill.");
  assert.equal(row.reasonDetail, "Failed: Could not click submit: timeout. The browser is left open.", "the raw text stays available");
  const other = ((await j("/api/pipeline")).body.items as any[]).find(a => a.status === "drafted");
  assert.equal(other.reason, undefined, "only needs-you rows carry a reason");
});

test("GET /api/pipeline: each known stop kind reads as one plain line; an unknown one falls back to the raw text, clamped", async () => {
  const cases: [string, string, RegExp][] = [
    ["failed", "The form did not submit. Errors shown: Missing entry for required field: Are you authorized. The browser is left open.", /^The form showed errors and did not submit\./],
    ["failed", "No confirmation seen within 20 s. Check the open browser before retrying (it may have submitted).", /^No confirmation appeared after Submit/],
    ["needs_human", "CAPTCHA on the page (hcaptcha). OpenApply does not solve CAPTCHAs: the browser is left open for the user to finish and submit.", /^A CAPTCHA is on the form/],
    ["needs_human", "A CAPTCHA challenge appeared after clicking submit. The browser is left open for the user to complete it.", /^A CAPTCHA is on the form/],
    ["needs_human", "A CAPTCHA challenge appeared after clicking submit; Lever usually rejects this window even after it is cleared. Finish in your normal browser: open x", /normal browser/],
    ["verification_failed", "NOT submitted: hCaptcha rejected. Clearing a CAPTCHA in the OpenApply window does not help here. Finish in your normal browser", /normal browser/],
  ];
  let n = 600;
  for (const [kind, summary, want] of cases) {
    const id = todoJob(n++, "Stopco" + n);
    db.setApplication(id, { status: "needs_human" });
    db.addEvent(id, kind, JSON.stringify({ summary }));
    const row = ((await j("/api/pipeline")).body.items as any[]).find(a => a.jobId === id);
    assert.match(row.reason, want, summary);
    assert.ok(row.reasonDetail.includes(summary.slice(0, 30)), "raw kept");
  }
  const id = todoJob(n++, "Oddco");
  db.setApplication(id, { status: "needs_human" });
  db.addEvent(id, "failed", JSON.stringify({ summary: "Something odd happened " + "x".repeat(300) }));
  const row = ((await j("/api/pipeline")).body.items as any[]).find(a => a.jobId === id);
  assert.ok(row.reason.startsWith("Failed: Something odd happened"));
  assert.ok(row.reason.length <= 160, "clamped");
});

test("the top search box names no role count until the index has one", async () => {
  const { readFileSync } = await import("node:fs");
  const page = readFileSync(join(import.meta.dirname, "..", "ui", "index.html"), "utf8");
  assert.match(page, /id="q"[^>]*placeholder="Search roles"/);
});

test("Profile edits the lists the agent can set: avoid claims, names to describe, and companies always shown", async () => {
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(join(import.meta.dirname, "..", "ui", "app.js"), "utf8");
  for (const k of ["patch.avoidClaims", "patch.avoidNamesInProse", '"targets.allowCompanies"', "Things to avoid"]) assert.ok(app.includes(k), k);
  // the profile save merges: a patch with only the avoid lists keeps everything else
  const profile = await import("../src/profile.js");
  profile.saveProfile({ firstName: "Kay", story: "kept" } as any);
  profile.saveProfile({ avoidNamesInProse: [{ name: "Acme", sayInstead: "a robotics company" }], avoidClaims: ["99%"] });
  const p = profile.loadProfile() as any;
  assert.equal(p.story, "kept");
  assert.deepEqual(p.avoidClaims, ["99%"]);
});

test("one open-question list: the job drawer, its pack save, the pipeline row and /api/todos agree", async () => {
  // Initech is the resume's latest employer: the Employment block's "Title" seed is the form mapper's, not the user's
  profileMod.saveResume({ name: "Jane Doe", contact: {}, education: [], experience: [
    { company: "Initech", title: "Forward Deployed Engineer", start: "Feb 2022", end: "Nov 2024", bullets: [] }] } as any);
  const id = todoJob(601, "Onecount");
  todoPack(id, { "Title": SEED, "Why Onecount?": "TODO (Sam): one true reason.", "Anything else?": "" });
  db.setApplication(id, { status: "drafted" });
  const path = `/api/jobs/${encodeURIComponent(id)}`;
  const drawer = (await j(path)).body;
  assert.deepEqual(drawer.todos, ["Why Onecount?", "Anything else?"], "the drawer gets the server's list");
  assert.deepEqual(drawer.pack.todos, drawer.todos);
  const row = ((await j("/api/pipeline")).body.items as any[]).find(a => a.jobId === id);
  assert.equal(row.todos, drawer.todos.length);
  assert.deepEqual(todoJobs((await j("/api/todos")).body, id), ["Anything else?", "Why Onecount?"]);
  const r = await fetch(srv.url + path + "/pack", { method: "PUT", headers: { "content-type": "application/json", "x-openapply": "1" },
    body: JSON.stringify({ answers: { "Anything else?": "No." } }) });
  const saved = await r.json() as any;
  assert.deepEqual(saved.todos, ["Why Onecount?"], "a save answers with the same list, the Title seed still left to the mapper");
  assert.deepEqual(saved.pack.todos, saved.todos);
});

test("Matches: a withdrawal hides the company's other roles and says so; a closed posting withdrawn from Pipeline hides nothing", async () => {
  const now = new Date().toISOString();
  const row = (id: string, company: string, title: string) => ({ id: `greenhouse:wd:${id}`, ats: "greenhouse" as const, boardSlug: "wd", company, title,
    location: "New York, NY", remote: false, description: "Pullback work with customers.", url: "u", applyUrl: "u", postedAt: now });
  db.upsertJobs([row("a1", "Quitco", "Pullback Engineer"), row("a2", "Quitco", "Pullback Strategist"),
    row("b1", "Goneboard", "Pullback Engineer"), row("b2", "Goneboard", "Pullback Strategist")]);
  profileMod.saveProfile({ targets: { titles: ["Pullback Engineer", "Pullback Strategist"], locations: ["New York"] } } as any);
  db.setApplication("greenhouse:wd:a1", { status: "submitted", submittedAt: now });
  db.setApplication("greenhouse:wd:b1", { status: "saved" });
  const post = (id: string, body: object) => fetch(`${srv.url}/api/jobs/${encodeURIComponent(id)}/status`,
    { method: "POST", headers: { "content-type": "application/json", "x-openapply": "1" }, body: JSON.stringify(body) }).then(async r => { await r.text(); return r; });
  assert.equal((await post("greenhouse:wd:a1", { status: "withdrawn" })).status, 200);
  // the Pipeline row's Withdraw on a saved role whose posting closed
  assert.equal((await post("greenhouse:wd:b1", { status: "withdrawn", note: "posting closed" })).status, 200);
  const r = (await j("/api/matches?limit=50&q=Pullback&withHidden=1")).body;
  const ids = (ms: any[]) => ms.map((x: any) => x.job.id.replace("greenhouse:wd:", "")).sort();
  assert.deepEqual(ids(r.matches), ["b2"], "Quitco's other role is hidden; Goneboard's stays");
  assert.deepEqual(r.hiddenByWithdrawal, { count: 1, companies: ["Quitco"] });
  const shown = (await j("/api/matches?limit=50&q=Pullback&withHidden=1&showWithdrawn=1")).body;
  assert.deepEqual(ids(shown.matches), ["a2", "b2"], "Show brings them back for this view");
  assert.ok(Array.isArray((await j("/api/matches?limit=50&q=Pullback")).body), "the plain list is still a list");
});

test("job rows carry the server's posting age, so the dashboard only renders it", async () => {
  const OLD = "greenhouse:agedco:1";
  db.upsertJobs([{ id: OLD, ats: "greenhouse" as const, boardSlug: "agedco", company: "AgedCo", title: "Field Engineer", location: "NYC", remote: false,
    description: "Field work.", url: "https://x", applyUrl: "https://x", postedAt: new Date(Date.now() - 75 * 86400e3).toISOString() }]);
  track.saveJob(OLD);
  const row = (await j("/api/pipeline")).body.items.find((a: any) => a.jobId === OLD);
  assert.equal(row.job.age.note, "Posted 2 months ago, may be closed");
  assert.equal((await j(`/api/jobs/${encodeURIComponent(OLD)}`)).body.job.age.note, "Posted 2 months ago, may be closed");
  const s = (await j("/api/jobs?q=field%20engineer")).body.jobs.find((x: any) => x.id === OLD);
  assert.equal(s.age.stale, true);
  const ui = await (await import("node:fs/promises")).readFile(new URL("../ui/app.js", import.meta.url), "utf8");
  assert.doesNotMatch(ui, /daysSince\(j\.postedAt\)/, "the dashboard keeps no age rule of its own");
});

/** Pull top-level `const NAME = ...;` definitions out of ui/app.js and run them, so a test can call dashboard helpers. */
async function appDefs(names: string[]): Promise<Record<string, any>> {
  const { readFileSync } = await import("node:fs");
  const vm = await import("node:vm");
  const app = readFileSync(join(import.meta.dirname, "..", "ui", "app.js"), "utf8");
  const src = names.map(n => {
    const m = app.match(new RegExp(`^const ${n} = [\\s\\S]*?;\\n(?=\\S)`, "m"));
    assert.ok(m, `ui/app.js defines ${n}`);
    return m[0];
  }).join("\n");
  return vm.runInNewContext(`${src}\n({ ${names.join(", ")} })`);
}

test("Today names missing profile fields with the Profile page's own labels", async () => {
  const { MISSING_FIELD, fieldLabel } = await appDefs(["human", "MISSING_FIELD", "fieldLabel"]);
  const { readFileSync } = await import("node:fs");
  const keys = ["firstName", "lastName", "email", "phone", "resume", "workAuthorizedUS", "needsSponsorship"];
  for (const k of keys) assert.ok(MISSING_FIELD[k], `Profile has a label for ${k}`);
  assert.equal(keys.map(fieldLabel).join(", "), "first name, last name, email, phone, résumé, authorized to work in the US, needs visa sponsorship");
  const app = readFileSync(join(import.meta.dirname, "..", "ui", "app.js"), "utf8");
  assert.match(app, /Missing \$\{missing\.map\(fieldLabel\)/, "the Today line uses the shared labels");
});

test("Today's set-up headline counts every unfinished step it lists, and the profile step shows once", async () => {
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(join(import.meta.dirname, "..", "ui", "app.js"), "utf8");
  assert.match(app, /Get set up first: \$\{plural\(steps\.filter\(\(x\) => !x\.done\)\.length, "step"\)\}/, "the count includes the optional agent step");
  assert.match(app, /missing\.length && !showSetup \? \[\{ done: false, t: "Fill in your profile"/, "no second profile item while Get set up shows");
  assert.match(app, /: showSetup \? setupCard\(setup\)/);
});

test("the Matches withdrawal banner gives counts only, never the company names", async () => {
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(join(import.meta.dirname, "..", "ui", "app.js"), "utf8");
  const fn = app.match(/^function withdrawnLine\(gone\) \{[\s\S]*?\n\}\n/m)?.[0];
  assert.ok(fn, "ui/app.js defines withdrawnLine");
  assert.doesNotMatch(fn, /companies\.join|names/, "no company names in the banner");
  assert.match(fn, /\$\{plural\(gone\.companies\.length, "company", "companies"\)\} you withdrew from\./);
  assert.match(fn, /Hiding \$\{plural\(gone\.count, "role"\)\} at \$\{where\}/);
});

test("on a phone the Outreach status filters fit and match-card reason chips wrap", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(join(import.meta.dirname, "..", "ui", "app.css"), "utf8");
  const phone = css.match(/@media \(max-width: 600px\) \{([\s\S]*?)\n\}/)?.[1] ?? "";
  assert.match(phone, /\.section-head \.seg button \{ padding: 0 8px; \}/);
  assert.match(phone, /\.row \.reasons \{ flex-wrap: wrap;/);
});

test("Every touch clamps long notes to three lines with a Show more / Show less toggle", async () => {
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(join(import.meta.dirname, "..", "ui", "app.js"), "utf8");
  const css = readFileSync(join(import.meta.dirname, "..", "ui", "app.css"), "utf8");
  assert.match(css, /\.out-notes \{[^}]*-webkit-line-clamp: 3;/);
  assert.match(css, /\.out-notes\.open \{[^}]*-webkit-line-clamp: none;/);
  assert.match(app, /class="out-notes" id="on-\$\{o\.id\}"/);
  assert.match(app, /data-action="out-notes"[^>]*aria-expanded="false"[^>]*>Show more</);
  assert.match(app, /case "out-notes":/);
  assert.match(app, /"Show less" : "Show more"/);
});

test("outreach contact names link to the saved LinkedIn profile; with none saved there is no guessed link, only a name-only search", async () => {
  const { linkedinUrl, linkedinSearchUrl } = await appDefs(["linkedinUrl", "linkedinSearchUrl"]);
  assert.equal(linkedinUrl({ person: "Dana Okafor", company: "Raylu Ai", contact: "https://www.linkedin.com/in/dana-okafor" }), "https://www.linkedin.com/in/dana-okafor");
  assert.equal(linkedinUrl({ person: "A B", company: "C", contact: "linkedin.com/in/ab" }), "https://linkedin.com/in/ab");
  assert.equal(linkedinUrl({ person: "Kareem Abdol-Hamid", company: "Together AI" }), "", "no saved profile: the name does not link to a search");
  assert.equal(linkedinUrl({ person: "Priya N", company: "Fieldnote", contact: "priya@fieldnote.example" }), "", "an email is not a profile");
  assert.equal(linkedinUrl({ person: "X", company: "Y", contact: "https://evil.example/linkedin.com/in/x" }), "", "only real linkedin.com URLs count as a profile");
  assert.equal(linkedinSearchUrl({ person: "Kareem Abdol-Hamid", company: "Together AI" }), "https://www.linkedin.com/search/results/people/?keywords=Kareem%20Abdol-Hamid", "the search is the name alone: company words make LinkedIn return no results");
  assert.equal(linkedinSearchUrl({ company: "Together AI" }), "");
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(join(import.meta.dirname, "..", "ui", "app.js"), "utf8");
  assert.match(app, /<div class="role">\$\{personLink\(o\)\}<\/div>/, "Every touch rows link the name");
  assert.equal((app.match(/<span class="who">\$\{personLink\((o|f)(, true)?\)\}<\/span>/g) ?? []).length, 5, "Ready to send, Roles that closed, Nudges (due and coming up), every-nudge-sent and the Scoreboard link the name");
  assert.doesNotMatch(app, /keywords=\$\{encodeURIComponent\(`\$\{o\.person\} \$\{o\.company\}`\)/, "no card searches name plus company");
  assert.match(app, /No profile saved · /);
  assert.match(app, /case "contact-edit":/, "the profile URL can be pasted on the card");
});

test("LinkedIn URLs in outreach notes become links, and the rest of the note stays escaped", async () => {
  const { linkedinLinks } = await appDefs(["ESC", "esc", "linkedinLinks"]);
  assert.equal(linkedinLinks("Backups: #2 Ally <b> https://www.linkedin.com/in/allymeringer; #3 Ron (linkedin.com/in/rmendelson)."),
    'Backups: #2 Ally &lt;b&gt; <a href="https://www.linkedin.com/in/allymeringer" target="_blank" rel="noopener">https://www.linkedin.com/in/allymeringer</a>; #3 Ron (<a href="https://linkedin.com/in/rmendelson" target="_blank" rel="noopener">linkedin.com/in/rmendelson</a>).');
  assert.equal(linkedinLinks("see https://evil.example/x and notlinkedin.com/in/x"), "see https://evil.example/x and notlinkedin.com/in/x", "only LinkedIn URLs link");
  assert.equal(linkedinLinks(undefined), "");
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(join(import.meta.dirname, "..", "ui", "app.js"), "utf8");
  assert.equal((app.match(/raw\(linkedinLinks\((o|f)\.notes\)\)/g) ?? []).length, 3, "draft notes, Every touch notes and Scoreboard notes");
});

test("GET /api/todos settles on-site asks in the user's metro, lists the posting's office, ties date fields to the resume job and shows a choice field's options", async () => {
  profileMod.saveProfile({ location: "Brooklyn, NY" });
  profileMod.saveResume({ name: "Jane Doe", contact: {}, education: [], experience: [
    { company: "Initech", title: "Forward Deployed Engineer", start: "Feb 2022", end: "Present", bullets: [] }] } as any);
  const nyc = todoJob(401, "Perplexity");
  const sf = todoJob(402, "Ironclad", { location: "San Francisco, CA" });
  const natera = todoJob(403, "Natera");
  const fac = "Which of the following factors are most important to you? (Select 3)";
  db.kvSetJson(`formq:${sf}`, { at: 0, fields: [{ key: "f", label: fac, type: "checkbox", required: true, options: ["Great team", "Growth", "Pay"] }] });
  todoPack(nyc, { "Are you able to come into the office four days per week?": SEED });
  todoPack(sf, { "Are you open to being onsite?": "TODO (Sam): Yes or No. Hybrid in SF; see answers.md", [fac]: "TODO (Sam): pick your top three" });
  todoPack(natera, { "End date month": SEED });
  for (const id of [nyc, sf, natera]) db.setApplication(id, { status: "drafted" });
  const groups = (await j("/api/todos")).body as any[];
  const row = (id: string, q: string) => groups.flatMap(g => g.jobs.map((x: any) => ({ ...x, heading: g.question }))).find((x: any) => x.jobId === id && x.question === q);
  const four = row(nyc, "Are you able to come into the office four days per week?");
  assert.equal(four.known, "Yes");
  assert.match(four.heading, /New York \(from the posting\)/);
  assert.match(four.context, /posting: New York, NY/);
  const onsite = row(sf, "Are you open to being onsite?");
  assert.equal(onsite.known, undefined);
  assert.match(onsite.heading, /San Francisco/);
  assert.equal(onsite.url, "u");
  assert.deepEqual(row(sf, fac).field.options, ["Great team", "Growth", "Pay"]);
  assert.equal(row(sf, fac).field.multi, true);
  const end = row(natera, "End date month");
  assert.equal(end.heading, "Work history from your resume");
  assert.match(end.context, /Forward Deployed Engineer at Initech, Feb 2022 to Present\. It has no end date/);
});
