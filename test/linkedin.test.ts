import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

process.env.OPENAPPLY_HOME = mkdtempSync(join(tmpdir(), "oa-linkedin-"));
process.env.OPENAPPLY_HEADLESS = "1";
process.env.OPENAPPLY_PACE = "0";
const db = await import("../src/db.js");
const { paths, packDir } = await import("../src/paths.js");
const engine = await import("../src/apply/engine.js");
const { openPage } = await import("../src/apply/browser.js");
const { adapterFor, linkedInJobId } = await import("../src/apply/detect.js");
const { assertLinkedInPace } = await import("../src/apply/linkedin-pace.js");
const { addLinkedInJob } = await import("../src/linkedin.js");

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "ats");
const PDF = "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n";
const SALARY = "What is your desired salary?";
let server: Server;
let base = "";

function pack(id: string) {
  const dir = packDir(id);
  writeFileSync(join(dir, "resume.pdf"), PDF);
  writeFileSync(join(dir, "cover-letter.pdf"), PDF);
  writeFileSync(join(dir, "pack.json"), JSON.stringify({
    jobId: id, resume: { name: "Test Person", contact: {}, experience: [], education: [] }, answers: {},
    resumePdf: join(dir, "resume.pdf"), coverLetterPdf: join(dir, "cover-letter.pdf"), warnings: [], createdAt: new Date().toISOString(),
  }));
}

const fixtureJob = (id: string, title: string) => ({
  id, ats: "other" as const, boardSlug: "linkedin", company: "Acme", title, location: "New York, NY", remote: false,
  description: "", url: `${base}/linkedin/${id}`, applyUrl: `${base}/linkedin/${id}`,
});

before(async () => {
  server = createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    if ((req.url ?? "").startsWith("/linkedin/")) return res.end(readFileSync(join(FIX, "linkedin.html")));
    if ((req.url ?? "").startsWith("/linkedin-external/")) return res.end('<title>X | LinkedIn</title><a href="https://acme.example/jobs">Apply</a>');
    res.end("<!doctype html><title>blank</title>");
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  writeFileSync(paths.profile, JSON.stringify({
    firstName: "Test", lastName: "Person", email: "test@example.com", phone: "+1 555 010 0000",
    location: "Brooklyn, NY", linkedin: "https://linkedin.com/in/test-person", workAuthorizedUS: true, needsSponsorship: false,
  }));
  writeFileSync(paths.resume, JSON.stringify({ name: "Test Person", contact: { email: "test@example.com" }, education: [], experience: [] }));
});

after(async () => {
  await engine.closeBrowser();
  server.close();
});

test("LinkedIn URLs: job id from /jobs/view and currentJobId; routed to the linkedin adapter", () => {
  assert.equal(linkedInJobId("https://www.linkedin.com/jobs/view/4499443288/?trk=x"), "4499443288");
  assert.equal(linkedInJobId("https://www.linkedin.com/jobs/view/solutions-engineer-at-eve-4499443288"), "4499443288");
  assert.equal(linkedInJobId("https://www.linkedin.com/jobs/search-results/?currentJobId=4499375265&keywords=fde"), "4499375265");
  assert.equal(linkedInJobId("https://www.linkedin.com/in/someone/"), undefined);
  assert.equal(linkedInJobId("https://evil.example/jobs/view/4499443288"), undefined);
  delete process.env.OPENAPPLY_ADAPTER;
  assert.equal(adapterFor("https://www.linkedin.com/jobs/view/4499443288/"), "linkedin");
  assert.equal(adapterFor("https://jobs.lever.co/acme/123"), "lever");
});

test("add_linkedin_job stores the posting once, under other:linkedin:<id>, and warns about a prior application", () => {
  const r = addLinkedInJob({ url: "https://www.linkedin.com/jobs/search-results/?currentJobId=4499443288", company: "Eve", title: "Solutions Engineer", location: "Remote, US", description: "Build with lawyers. ".repeat(60) });
  assert.equal(r.job.id, "other:linkedin:4499443288");
  assert.equal(r.job.url, "https://www.linkedin.com/jobs/view/4499443288/");
  assert.equal(r.created, true);
  assert.equal(r.job.remote, true);
  assert.equal(r.job.descriptionComplete, true);
  assert.ok(r.job.description.length > 700, "the whole posting text is kept");
  assert.equal(addLinkedInJob({ url: r.job.url, company: "Eve", title: "Solutions Engineer" }).created, false, "adding again refreshes");

  // The same role already went in from the company's own board.
  db.upsertJobs([{ id: "greenhouse:eve:1", ats: "greenhouse", boardSlug: "eve", company: "Eve", title: "Solutions Engineer", location: "", remote: true, description: "", url: "https://boards.greenhouse.io/eve/jobs/1", applyUrl: "https://boards.greenhouse.io/eve/jobs/1" }]);
  db.setApplication("greenhouse:eve:1", { status: "submitted", submittedAt: new Date().toISOString() });
  const again = addLinkedInJob({ url: r.job.url, company: "Eve", title: "Solutions Engineer" });
  assert.ok(again.warning, "a prior application is flagged");
  assert.throws(() => addLinkedInJob({ url: "https://jobs.lever.co/acme/1", company: "A", title: "B" }), /Not a LinkedIn job URL/);
});

test("Easy Apply fixture: fills step by step, stops at a blank question, then stops at review without clicking Submit", async () => {
  process.env.OPENAPPLY_ADAPTER = "linkedin";
  const id = "other:linkedin:1001";
  db.upsertJobs([fixtureJob(id, "Solutions Engineer")]);
  pack(id);

  const first = await engine.fillForm(id);
  assert.equal(first.userSubmits, true);
  assert.deepEqual(first.blanks, [SALARY], "the salary question has no answer: the fill stops on that step");
  assert.match(first.note ?? "", /Stopped on step 3/);
  const filled = Object.fromEntries(first.filled.map(f => [f.label, f.value]));
  assert.equal(filled["Last name"], "Person");
  assert.equal(filled["Mobile phone number"], "+1 555 010 0000");
  assert.equal(filled["Email address"], "test@example.com");
  assert.equal(filled["Phone country code"], "United States (+1)", "LinkedIn's own prefilled answer is kept");
  assert.equal(filled["Resume"], "resume.pdf");
  assert.equal(filled["Are you legally authorized to work in the United States?"], "Yes");
  assert.equal(filled["Will you now or in the future require employer sponsorship for employment visa status?"], "No");
  assert.ok(!first.filled.some(f => /top choice/i.test(f.label)), "the Premium top-choice box is left alone");
  const page = openPage(id)!;
  assert.equal(await page.evaluate("window.__uploaded"), "resume.pdf");
  assert.equal(await page.evaluate("kept.top"), false, "the top-choice box stayed unchecked through step 1");

  const res = await engine.fillForm(id, { [SALARY]: "$160,000" });
  assert.deepEqual(res.blanks, []);
  assert.deepEqual(res.failed, []);
  assert.match(res.note ?? "", /review page.*never clicks Submit/);
  assert.equal(await page.evaluate("!!window.__submitClicked"), false, "OpenApply never clicks Submit on LinkedIn");
  assert.equal(await page.evaluate("document.getElementById('go').textContent"), "Submit application");
  assert.equal(db.getApplication(id)?.status, "filled");

  // submit_application never clicks: it says the user does, and changes nothing.
  const sub = await engine.submitForm(id, res.confirmationCode);
  assert.equal(sub.outcome, "needs_human");
  assert.match(sub.detail, /does not click Submit on LinkedIn/);
  assert.equal(await page.evaluate("!!window.__submitClicked"), false);
  assert.equal(db.getApplication(id)?.status, "filled");

  // The user clicks Submit: the watcher sees LinkedIn's confirmation and records it.
  await page.click("#go");
  for (let i = 0; i < 40 && db.getApplication(id)?.status !== "submitted"; i++) await new Promise(r => setTimeout(r, 250));
  assert.equal(db.getApplication(id)?.status, "submitted");
  assert.ok(db.listEvents(id).some(e => e.kind === "submitted" && /You submitted it on LinkedIn/.test(e.detail ?? "")));
});

test("LinkedIn pace: a second LinkedIn job right after the first is refused; re-filling the same job is not", async () => {
  // Past the earlier test's fill gap; the events are written at t0.
  const t0 = Date.now() + 10 * 60_000;
  db.getDb().prepare("INSERT INTO events (job_id, at, kind, detail) VALUES (?,?,?,?)").run("other:linkedin:2001", new Date(t0).toISOString(), "filled", "{}");
  assert.doesNotThrow(() => assertLinkedInPace("other:linkedin:2001", t0), "the same job may be filled again");
  assert.throws(() => assertLinkedInPace("other:linkedin:2002", t0), /LinkedIn pace: another LinkedIn job was filled 0 min ago/);
  assert.doesNotThrow(() => assertLinkedInPace("other:linkedin:2002", t0 + 5 * 60_000), "a few minutes later is fine");

  process.env.OPENAPPLY_LINKEDIN_DAILY = "2"; // 1001 (earlier test) and 2001 are in the last 24 hours
  try {
    assert.throws(() => assertLinkedInPace("other:linkedin:2003", t0 + 5 * 60_000), /2 LinkedIn jobs filled in the last 24 hours \(limit 2\)/);
  } finally {
    delete process.env.OPENAPPLY_LINKEDIN_DAILY;
    db.getDb().prepare("DELETE FROM events WHERE job_id = ?").run("other:linkedin:2001");
  }

  // The engine applies it before the browser opens (1001 was filled moments ago).
  process.env.OPENAPPLY_ADAPTER = "linkedin";
  const id = "other:linkedin:2004";
  db.upsertJobs([fixtureJob(id, "Account Executive")]);
  pack(id);
  await assert.rejects(engine.fillForm(id), /LinkedIn pace/);
  assert.equal(openPage(id), undefined, "the form was never opened");
});

test("a LinkedIn job without Easy Apply says so and fills nothing", async () => {
  process.env.OPENAPPLY_ADAPTER = "linkedin";
  process.env.OPENAPPLY_LINKEDIN_GAP_MIN = "0";
  const id = "other:linkedin:3001";
  try {
    db.upsertJobs([{ ...fixtureJob(id, "Designer"), url: `${base}/linkedin-external/x`, applyUrl: `${base}/linkedin-external/x` }]);
    pack(id);
    await assert.rejects(engine.fillForm(id), /no Easy Apply button/);
  } finally { delete process.env.OPENAPPLY_LINKEDIN_GAP_MIN; }
});
