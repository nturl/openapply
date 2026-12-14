import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.OPENAPPLY_HOME = mkdtempSync(join(tmpdir(), "oa-history-"));
const db = await import("../src/db.js");
const track = await import("../src/track.js");
const { importHistory } = await import("../src/history.js");
const prior = await import("../src/prior.js");
const { listMatches } = await import("../src/match.js");

const TABS_FDE = "ashby:Tabs:0674a245-cc66-4dec-a0c1-f8236dfcc9c1";
const CRESTA = "greenhouse:cresta:5446115008";
const job = (id: string, company: string, title: string, extra: object = {}) => ({
  id, ats: "greenhouse" as const, boardSlug: company.toLowerCase(), company, title, location: "New York, NY", remote: false,
  description: "Deploy AI for customers.", url: `https://jobs.example/${id}`, applyUrl: `https://jobs.example/${id}/apply`, ...extra,
});
db.upsertJobs([
  job(TABS_FDE, "Tabs", "Forward Deployed Engineer"),
  job("ashby:Tabsy:1", "Tabsy", "Forward Deployed Engineer"),
  job(CRESTA, "Cresta", "AI Strategist"),
  job("greenhouse:lio:1", "Lio", "Forward Deployed Engineer"),
  job("greenhouse:raylu:1", "Raylu", "Founding GTM Engineer"),
  job("greenhouse:acme:1", "Acme", "Product Manager"),
  job("greenhouse:acme:2", "Acme", "Senior Product Manager"),
  job("greenhouse:acme:3", "Acme", "Product Designer"),
]);

test("companies compare by normalized name, aliases and 'formerly'", () => {
  const same = (a: string, b: string) => prior.sameCompany(a, b);
  assert.ok(same("Raylu Ai", "Raylu"));
  assert.ok(same("Cresta, Inc.", "cresta"));
  assert.ok(same("Acme Labs", "ACME HQ"));
  assert.ok(same("Foo Technologies LLC", "Foo"));
  assert.ok(same("Lio (formerly askLio)", "askLio"));
  assert.ok(same("Lio (formerly askLio)", "Lio"));
  assert.ok(same("askLio", "Lio"));
  assert.ok(!same("Tabs", "Tabsy"));
  assert.ok(!same("Tab", "Tabs"));
  assert.ok(!same("AI", "Labs")); // a name that is only a suffix stays itself
});

test("titles: token overlap ignoring level words; FDE vs Deployment Strategist is not the same job", () => {
  const sim = (a: string, b: string) => prior.titlesSimilar(a, b);
  assert.ok(sim("Forward Deployed Engineer", "forward-deployed engineer"));
  assert.ok(sim("Senior Forward Deployed Engineer", "Forward Deployed Engineer (NYC)"));
  assert.ok(sim("FDE", "Forward Deployed Engineer"));
  assert.ok(sim("Solutions Engineer", "Solution Engineer"));
  assert.ok(!sim("Forward Deployed Engineer", "Deployment Strategist"));
  assert.ok(!sim("AI Strategist", "Customer Engineer"));
  assert.ok(!sim("Product Manager", "Product Designer"));
});

test("import_history: attaches by url and by company + title, stubs the rest, never touches search", () => {
  const r = importHistory([
    { company: "Tabs", title: "Deployment Strategist", appliedAt: "2026-08-28", status: "submitted" },
    { company: "Cresta AI", title: "Customer Engineer", appliedAt: "2026-08-23", status: "rejected", url: "https://boards.example/cresta/ce" },
    { company: "Lio (formerly askLio)", title: "Forward Deployed Engineer", appliedAt: "2026-09-01", status: "submitted" },
    { company: "Raylu", title: "Whatever", appliedAt: "2026-09-02", status: "submitted", url: "https://jobs.example/greenhouse:raylu:1/" },
  ]);
  assert.deepEqual({ created: r.created, attached: r.attached, unchanged: r.unchanged }, { created: 2, attached: 2, unchanged: 0 });

  const tabs = db.getJob("history:tabs:deployment-strategist")!;
  assert.equal(tabs.open, false);
  assert.equal(tabs.company, "Tabs");
  const app = db.getApplication(tabs.id)!;
  assert.equal(app.status, "submitted");
  assert.equal(app.submittedAt, "2026-08-28");
  assert.equal(app.source, "history");
  assert.ok(db.listEvents(tabs.id).some(e => e.kind === "imported" && e.detail === "Imported from history"));
  assert.ok(db.getJob("history:cresta:customer-engineer"));

  // company + title match: the real Lio posting got the application
  const lio = db.getApplication("greenhouse:lio:1")!;
  assert.equal(lio.submittedAt, "2026-09-01");
  assert.equal(db.getJob("history:lio:forward-deployed-engineer"), undefined);
  // url match (trailing slash tolerated)
  assert.equal(db.getApplication("greenhouse:raylu:1")?.status, "submitted");

  // invisible to search, matches, stats and the closing pass of a sync
  assert.equal(db.searchJobs({ query: "Deployment Strategist" }).total, 0);
  assert.equal(db.searchJobs({ company: "Tabs" }).jobs.some(j => j.id.startsWith("history:")), false);
  assert.equal(listMatches({ query: "Deployment Strategist", minScore: 0 }).length, 0);
  assert.equal(db.closeMissing("other", "history", []), 0);
});

test("import_history is idempotent and never downgrades a status", () => {
  const records = [
    { company: "Tabs", title: "Deployment Strategist", appliedAt: "2026-08-28", status: "submitted" as const },
    { company: "Cresta AI", title: "Customer Engineer", appliedAt: "2026-08-23", status: "rejected" as const, url: "https://boards.example/cresta/ce" },
    { company: "Lio", title: "Forward Deployed Engineer", appliedAt: "2026-09-01", status: "submitted" as const },
  ];
  const again = importHistory(records);
  assert.deepEqual({ created: again.created, attached: again.attached, unchanged: again.unchanged }, { created: 0, attached: 0, unchanged: 3 });
  assert.equal(db.listEvents("history:tabs:deployment-strategist").filter(e => e.kind === "imported").length, 1);

  // an interview stays an interview when history says submitted; a saved bookmark is upgraded
  track.saveJob("greenhouse:acme:1"); track.updateStatus("greenhouse:acme:1", "submitted"); track.updateStatus("greenhouse:acme:1", "interview");
  track.saveJob("greenhouse:acme:2");
  const r = importHistory([
    { company: "Acme", title: "Product Manager", appliedAt: "2026-07-01", status: "submitted" },
    { company: "Acme", title: "Senior Product Manager", appliedAt: "2026-07-02", status: "submitted" },
  ]);
  assert.equal(r.attached, 1);
  assert.equal(r.unchanged, 1);
  assert.equal(db.getApplication("greenhouse:acme:1")!.status, "interview");
  assert.equal(db.getApplication("greenhouse:acme:2")!.status, "submitted");
  assert.equal(db.getApplication("greenhouse:acme:2")!.submittedAt, "2026-07-02");
  assert.equal(db.getApplication("greenhouse:acme:2")!.source, undefined, "an application OpenApply already had is not relabelled");
});

test("import_history rejects bad records before writing anything", () => {
  assert.throws(() => importHistory([{ company: "X", title: "Y", appliedAt: "yesterday-ish", status: "submitted" }]), /appliedAt/);
  assert.throws(() => importHistory([{ company: "X", title: "Y", appliedAt: "2026-01-01", status: "bogus" as any }]), /status/);
  assert.throws(() => importHistory([{ company: "X", title: "Y", appliedAt: "2026-01-01", status: "approved" as any }]), /status/);
  assert.throws(() => importHistory([{ company: "", title: "Y", appliedAt: "2026-01-01", status: "submitted" }]), /company/);
  assert.equal(db.getJob("history:x:y"), undefined);
});

test("priorApplications: same company, any title; similar title marks a duplicate", () => {
  const tabs = prior.priorApplications("Tabs", "Forward Deployed Engineer");
  assert.equal(tabs.length, 1);
  assert.deepEqual(tabs[0], {
    jobId: "history:tabs:deployment-strategist", company: "Tabs", title: "Deployment Strategist",
    status: "submitted", appliedAt: "2026-08-28", similarTitle: false, imported: true,
  });
  assert.equal(prior.priorWarning(tabs), "Already applied to Tabs · Deployment Strategist on 2026-08-28");
  assert.deepEqual(prior.priorApplications("Tabsy"), [], "a shared prefix is not the same company");
  assert.deepEqual(prior.priorApplications("Tabs Inc.", undefined).map(p => p.similarTitle), [false]);
  assert.deepEqual(prior.priorApplications("Raylu Ai").map(p => p.jobId), ["greenhouse:raylu:1"]);
  assert.equal(prior.priorApplications("Lio (formerly askLio)")[0].jobId, "greenhouse:lio:1");

  const lio = prior.priorApplications("Lio", "Senior Forward Deployed Engineer");
  assert.equal(lio[0].similarTitle, true);
  // a job's own application never counts as its own prior
  assert.deepEqual(prior.priorApplications("Lio", "Forward Deployed Engineer", "greenhouse:lio:1"), []);
});

test("priorApplications counts submitted-or-later only, not bookmarks, drafts or a CAPTCHA stop", () => {
  track.saveJob("greenhouse:acme:3");
  assert.equal(prior.priorApplications("Acme").some(p => p.jobId === "greenhouse:acme:3"), false);
  track.updateStatus("greenhouse:acme:3", "needs_human");
  assert.equal(prior.priorApplications("Acme").some(p => p.jobId === "greenhouse:acme:3"), false);
  track.updateStatus("greenhouse:acme:3", "submitted");
  assert.equal(prior.priorApplications("Acme").some(p => p.jobId === "greenhouse:acme:3" && !p.imported), true);
});

test("fixtures: Tabs FDE is warned (different title), Cresta AI Strategist is warned, both may proceed", () => {
  const f = (id: string) => prior.priorFields(db.getJob(id)!);
  assert.equal(f(TABS_FDE).warning, "Already applied to Tabs · Deployment Strategist on 2026-08-28");
  assert.equal(f(CRESTA).warning, "Already applied to Cresta AI · Customer Engineer on 2026-08-23");
  assert.doesNotThrow(() => prior.assertNotDuplicate(TABS_FDE));
  assert.doesNotThrow(() => prior.assertNotDuplicate(CRESTA));
  assert.deepEqual(prior.priorFields(db.getJob("ashby:Tabsy:1")!), { priorApplications: [] });
});

test("assertNotDuplicate refuses the same company + similar title under another job id, unless forced", () => {
  // Lio FDE as another posting of the role the user already applied to
  db.upsertJobs([job("lever:lio:9", "Lio", "Forward Deployed Engineer, Customers")]);
  assert.throws(() => prior.assertNotDuplicate("lever:lio:9"), (e: any) =>
    e instanceof prior.DuplicateApplicationError && /Already applied to Lio · Forward Deployed Engineer on 2026-09-01/.test(e.message) && /force/.test(e.message));
  assert.doesNotThrow(() => prior.assertNotDuplicate("lever:lio:9", true));
  // its own application is not a reason to refuse
  assert.doesNotThrow(() => prior.assertNotDuplicate("greenhouse:lio:1"));
});

test("log_applied_offsite marks its rows offsite, apart from imported history, and says so in the job's history", async () => {
  const { logAppliedOffsite } = await import("../src/history.js");
  logAppliedOffsite({ company: "Offsiteco", title: "Solutions Engineer", date: "2026-11-02" });
  importHistory([{ company: "Pastco", title: "Solutions Engineer", appliedAt: "2025-03-01", status: "rejected" }]);
  const by = (co: string) => db.listApplications().find(a => a.job?.company === co)!;
  assert.equal(by("Offsiteco").source, "offsite");
  assert.equal(by("Pastco").source, "history");
  assert.match(db.listEvents(by("Offsiteco").jobId).find(e => e.kind === "imported")!.detail!, /outside OpenApply/);
  assert.equal(db.listEvents(by("Pastco").jobId).find(e => e.kind === "imported")!.detail, "Imported from history");
});
