import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.OPENAPPLY_HOME = mkdtempSync(join(tmpdir(), "oa-src-"));
const { getJson, NotFoundError } = await import("../src/sources/http.js");
const { BOARD_SOURCES, FEED_SOURCES, loadBoards } = await import("../src/sources/index.js");
const { sync } = await import("../src/sync.js");
const { slugCandidates, addUserBoards } = await import("../src/discover.js");
const db = await import("../src/db.js");

const fx = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/sources/${name}.json`, import.meta.url), "utf8"));

/** Route URL substrings to fixtures (or a status code). Unmatched URLs 404. */
type Route = [string, unknown | number];
const realFetch = globalThis.fetch;
let calls: string[] = [];
function mock(routes: Route[]) {
  calls = [];
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    calls.push(url);
    const hit = routes.find(([k]) => url.includes(k));
    const body = hit?.[1];
    if (!hit || body === 404) return new Response("Not Found", { status: 404 });
    if (typeof body === "number") return new Response("err", { status: body });
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}
afterEach(() => { globalThis.fetch = realFetch; });

function sane(jobs: any[], ats: string, slug: string) {
  assert.ok(jobs.length > 0);
  for (const j of jobs) {
    assert.ok(j.id.startsWith(`${ats}:${slug}:`), j.id);
    assert.equal(j.ats, ats);
    assert.equal(j.boardSlug, slug);
    assert.ok(j.title && j.company && j.url.startsWith("http") && j.applyUrl.startsWith("http"), JSON.stringify(j).slice(0, 200));
    assert.equal(typeof j.remote, "boolean");
  }
}

test("getJson: 404 throws NotFoundError, 5xx retries then succeeds, 4xx does not retry", async () => {
  let n = 0;
  globalThis.fetch = (async () => (++n < 3 ? new Response("x", { status: 503 }) : new Response('{"ok":1}'))) as typeof fetch;
  assert.deepEqual(await getJson("https://x.test/a", { retries: 3 }), { ok: 1 });
  assert.equal(n, 3);
  mock([]);
  await assert.rejects(getJson("https://x.test/missing"), NotFoundError);
  mock([["x.test", 403]]);
  await assert.rejects(getJson("https://x.test/a", { retries: 3 }), /403/);
  assert.equal(calls.length, 1);
});

test("greenhouse", async () => {
  mock([["/jobs?content=true", fx("greenhouse-jobs")], ["/boards/airbnb", fx("greenhouse-board")]]);
  const jobs = await BOARD_SOURCES.greenhouse!("airbnb");
  sane(jobs, "greenhouse", "airbnb");
  assert.equal(jobs[0].company, "Airbnb");
  assert.ok(jobs[0].description.length > 200 && !/[<>]|&lt;|&amp;/.test(jobs[0].description), jobs[0].description.slice(0, 200));
  assert.ok(jobs[0].postedAt?.startsWith("20"));
});

test("greenhouse: pay_input_ranges and missing board name", async () => {
  const data = fx("greenhouse-jobs");
  data.jobs = [{ ...data.jobs[0], pay_input_ranges: [{ min_cents: 15000000, max_cents: 19000000, currency_type: "USD" }] }];
  mock([["/jobs?content=true", data]]);
  const [j] = await BOARD_SOURCES.greenhouse!("airbnb");
  assert.deepEqual([j.salaryMin, j.salaryMax, j.salaryCurrency], [150000, 190000, "USD"]);
  assert.equal(j.company, data.jobs[0].company_name);
});

test("lever, with EU fallback", async () => {
  mock([["api.eu.lever.co", fx("lever")]]);
  const jobs = await BOARD_SOURCES.lever!("palantir");
  sane(jobs, "lever", "palantir");
  assert.ok(calls[0].includes("api.lever.co") && calls[1].includes("api.eu.lever.co"));
  assert.ok(jobs[0].description.length > 200 && jobs[0].location);
  mock([]);
  await assert.rejects(BOARD_SOURCES.lever!("nope"), NotFoundError);
});

test("ashby", async () => {
  mock([["ashbyhq.com", fx("ashby")]]);
  const jobs = await BOARD_SOURCES.ashby!("ramp");
  sane(jobs, "ashby", "ramp");
  assert.equal(jobs[0].company, "Ramp");
  assert.equal(jobs[0].salaryMin, 211400);
  assert.equal(jobs[0].salaryMax, 290600);
  assert.equal(jobs[0].remote, true);
});

test("workable (widget + detail)", async () => {
  mock([["/api/v2/accounts/", fx("workable-detail")], ["/widget/accounts/", fx("workable-widget")]]);
  const jobs = await BOARD_SOURCES.workable!("huggingface");
  sane(jobs, "workable", "huggingface");
  assert.equal(jobs[0].company, "Hugging Face");
  assert.ok(jobs[0].description.length > 100);
});

test("smartrecruiters", async () => {
  mock([["api.smartrecruiters.com", fx("smartrecruiters")]]);
  const jobs = await BOARD_SOURCES.smartrecruiters!("ServiceNow");
  sane(jobs, "smartrecruiters", "ServiceNow");
  assert.ok(jobs[0].url.startsWith("https://jobs.smartrecruiters.com/ServiceNow/"));
  assert.equal(calls.length, 1);
});

test("recruitee", async () => {
  mock([["recruitee.com/api/offers", fx("recruitee")]]);
  const jobs = await BOARD_SOURCES.recruitee!("bunq");
  sane(jobs, "recruitee", "bunq");
  assert.equal(jobs[0].postedAt, "2026-10-05T16:05:18.000Z");
});

test("feeds", async () => {
  const cases: Array<[string, string, Route[]]> = [
    ["remoteok", "remoteok", [["remoteok.com/api", fx("remoteok")]]],
    ["remotive", "remotive", [["remotive.com", fx("remotive")]]],
    ["arbeitnow", "arbeitnow", [["arbeitnow.com", { ...fx("arbeitnow"), links: {} }]]],
    ["himalayas", "himalayas", [["offset=0", fx("himalayas")], ["himalayas.app", { jobs: [] }]]],
    ["jobicy", "jobicy", [["jobicy.com", fx("jobicy")]]],
  ];
  for (const [name, slug, routes] of cases) {
    mock(routes);
    const jobs = await (FEED_SOURCES as any)[name]();
    sane(jobs, name, slug);
    assert.ok(jobs.every((j: any) => j.remote === true || name === "arbeitnow"));
  }
  mock([["remoteok.com/api", fx("remoteok")]]);
  assert.equal((await FEED_SOURCES.remoteok!()).length, 2, "legal notice element skipped");
});

test("arbeitnow follows links.next up to a limit", async () => {
  const page = fx("arbeitnow");
  mock([["arbeitnow.com", { ...page, links: { next: "https://www.arbeitnow.com/api/job-board-api?page=2" } }]]);
  const jobs = await FEED_SOURCES.arbeitnow!();
  assert.equal(calls.length, 5);
  assert.equal(jobs.length, 10);
});

test("hn who is hiring", async () => {
  mock([["/items/", fx("hn-item")], ["search_by_date", fx("hn-search")]]);
  const jobs = await FEED_SOURCES.hn!();
  assert.ok(jobs.length >= 3);
  const [first] = jobs;
  assert.ok(first.id.startsWith("hn:49922569:"));
  assert.equal(first.boardSlug, "hn");
  assert.ok(first.url.startsWith("https://news.ycombinator.com/item?id="));
  assert.ok(first.applyUrl.startsWith("http"));
  const sidekick = jobs.find(j => j.company === "Sidekick Labs");
  assert.ok(sidekick);
  assert.equal(sidekick.remote, true);
  assert.equal(sidekick.title, "Senior SWE, R&D Engineer, Intelligence Engineer");
  assert.equal(sidekick.salaryMin, 170000);
});

test("garbage payloads do not throw", async () => {
  mock([["greenhouse", { jobs: [null, 5, { id: 1 }, "x"] }]]);
  const jobs = await BOARD_SOURCES.greenhouse!("x");
  assert.ok(Array.isArray(jobs));
  mock([["ashbyhq", "nonsense"], ["remotive", { jobs: "no" }]]);
  await assert.rejects(BOARD_SOURCES.ashby!("x"), /unexpected response shape/); // boards must not look empty
  assert.deepEqual(await FEED_SOURCES.remotive!(), []);
});

test("loadBoards merges bundled and user boards, deduped", () => {
  writeFileSync(join(process.env.OPENAPPLY_HOME!, "boards.json"),
    JSON.stringify({ greenhouse: ["airbnb", { slug: "stripe", company: "Stripe Inc" }], bogus: ["x"], lever: ["palantir"] }));
  const boards = loadBoards();
  const keys = boards.map(b => `${b.ats}:${b.slug}`);
  assert.equal(new Set(keys).size, keys.length);
  assert.ok(keys.includes("greenhouse:airbnb") && keys.includes("lever:palantir"));
  assert.equal(boards.find(b => b.slug === "stripe")?.company, "Stripe Inc");
  assert.ok(!keys.some(k => k.startsWith("bogus")));
});

test("addUserBoards merges without duplicates", () => {
  addUserBoards([{ ats: "ashby", slug: "ramp", company: "Ramp" }, { ats: "ashby", slug: "ramp" }, { ats: "lever", slug: "plaid" }]);
  const data = JSON.parse(readFileSync(join(process.env.OPENAPPLY_HOME!, "boards.json"), "utf8"));
  assert.deepEqual(data.ashby, [{ slug: "ramp", company: "Ramp" }]);
  assert.ok(data.lever.includes("plaid") && data.lever.includes("palantir"));
});

test("slugCandidates", () => {
  const c = slugCandidates("Acme Labs, Inc.");
  assert.ok(c.includes("acmelabsinc") && c.includes("acme") && c.includes("acme-labs-inc"));
  assert.ok(c.length <= 6);
});

test("sync: per-board failure isolation, closeMissing, feeds", async () => {
  mock([
    ["/boards/good/jobs", fx("greenhouse-jobs")], ["/boards/good", fx("greenhouse-board")],
    ["/boards/gone", 404], ["/boards/flaky", 400],
    ["remotive.com", fx("remotive")], ["remoteok.com", 500], ["jobicy", { jobs: "garbage" }],
  ]);
  const boards = [
    { ats: "greenhouse" as const, slug: "good", company: "Good Co" },
    { ats: "greenhouse" as const, slug: "gone" },
    { ats: "greenhouse" as const, slug: "flaky" },
  ];
  const r = await sync({ boards, concurrency: 2 });
  assert.equal(r.ok, 1); assert.equal(r.failed, 2);
  assert.deepEqual(r.notFound, ["greenhouse:gone"]);
  assert.equal(r.jobsSeen, 2 + 2);
  assert.equal(r.feeds.remotive, 2);
  assert.match(String(r.feeds.remoteok), /^error/);
  assert.equal(r.feeds.jobicy, 0);
  assert.equal(db.searchJobs({ company: "Good Co" }).total, 2);

  // second sync: the board lost one job -> it is closed, not deleted
  const fewer = fx("greenhouse-jobs"); fewer.jobs = fewer.jobs.slice(0, 1);
  mock([["/boards/good/jobs", fewer], ["/boards/good", fx("greenhouse-board")]]);
  const r2 = await sync({ boards: boards.slice(0, 1), feeds: false });
  assert.equal(r2.closed, 1);
  assert.equal(db.searchJobs({ company: "Good Co" }).total, 1);
});

test("board sources: a 200 without the expected array throws, an explicit empty array is fine", async () => {
  const cases: Array<[string, string, string, unknown, unknown]> = [
    ["greenhouse", "gh", "/jobs?content=true", { nojobs: 1 }, { jobs: [] }],
    ["lever", "lv", "api.lever.co", { error: "x" }, []],
    ["ashby", "ab", "api.ashbyhq.com", {}, { jobs: [] }],
    ["workable", "wk", "apply.workable.com", {}, { jobs: [] }],
    ["smartrecruiters", "sr", "api.smartrecruiters.com", {}, { content: [], totalFound: 0 }],
    ["recruitee", "rc", "recruitee.com", {}, { offers: [] }],
  ];
  for (const [ats, slug, key, bad, empty] of cases) {
    const fetchBoard = (BOARD_SOURCES as any)[ats];
    mock([[key, bad]]);
    await assert.rejects(fetchBoard(slug), /unexpected response shape/, ats);
    mock([[key, empty]]);
    assert.deepEqual(await fetchBoard(slug), [], ats);
  }
});

test("sync: a board answering 200 with the wrong shape fails and does not close its jobs", async () => {
  db.upsertJobs([{ id: "ashby:shaky:1", ats: "ashby", boardSlug: "shaky", company: "Shaky", title: "Engineer",
    location: "NYC", remote: false, description: "d", url: "https://x", applyUrl: "https://x" }]);
  mock([["api.ashbyhq.com", { message: "maintenance" }]]);
  const r = await sync({ boards: [{ ats: "ashby", slug: "shaky" }], feeds: false });
  assert.equal(r.failed, 1); assert.equal(r.closed, 0);
  assert.equal(db.searchJobs({ company: "Shaky" }).total, 1);
});

test("smartrecruiters: hitting the page cap flags truncation and sync does not close past it", async () => {
  const content = (offset: number) => Array.from({ length: 100 }, (_, i) => ({
    id: String(offset + i), name: `Role ${offset + i}`, company: { name: "Big" }, location: { city: "X" },
  }));
  globalThis.fetch = (async (input: any) => {
    const offset = Number(new URL(String(input)).searchParams.get("offset"));
    return new Response(JSON.stringify({ totalFound: 5000, content: content(offset) }), { status: 200 });
  }) as typeof fetch;
  const jobs = await BOARD_SOURCES.smartrecruiters!("big");
  assert.equal(jobs.length, 3000);
  assert.equal((jobs as any).truncated, true);
  assert.equal(Object.keys(jobs).includes("truncated"), false);

  db.upsertJobs([{ id: "smartrecruiters:big:late", ats: "smartrecruiters", boardSlug: "big", company: "Big", title: "Late page job",
    location: "NYC", remote: false, description: "d", url: "https://x", applyUrl: "https://x" }]);
  const r = await sync({ boards: [{ ats: "smartrecruiters", slug: "big" }], feeds: false });
  assert.equal(r.ok, 1); assert.equal(r.closed, 0);
  assert.equal(db.getJob("smartrecruiters:big:late")?.open, true);
});

test("companyFromSlug: drops slug tails and takes the casing the postings use", async () => {
  const { companyFromSlug } = await import("../src/text.js");
  assert.equal(companyFromSlug("miteksystems-2"), "Miteksystems", "a duplicate board's number is not part of the name");
  assert.equal(companyFromSlug("agi-inc"), "Agi Inc", "a tail word stays when it would leave under 4 letters");
  assert.equal(companyFromSlug("acme-inc"), "Acme");
  assert.equal(companyFromSlug("foundationhealthcareers", ["Foundation Health is hiring"]), "Foundation Health", "a glued careers leaving 5+ letters goes");
  assert.equal(companyFromSlug("scribdinc", ["Scribd is hiring"]), "Scribd", "a glued tail goes when the postings name what is left");
  assert.equal(companyFromSlug("mazehq", ["Join Maze"]), "Maze");
  assert.equal(companyFromSlug("resilinc", ["Resilinc maps supply chains for resilience"]), "Resilinc", "never a cut the postings do not use");
  assert.equal(companyFromSlug("healthtech-1"), "Healthtech");
  assert.equal(companyFromSlug("ironcladhq"), "Ironclad");
  assert.equal(companyFromSlug("acme-careers"), "Acme");
  assert.equal(companyFromSlug("acme-hq"), "Acme");
  assert.equal(companyFromSlug("resilinc"), "Resilinc", "a tail inside a word is part of the name");
  assert.equal(companyFromSlug("syncjobs"), "Syncjobs");
  assert.equal(companyFromSlug("roomhq"), "Roomhq", "a glued hq leaves 5 or more letters, or stays");
  assert.equal(companyFromSlug("energy-by-5"), "Energy By 5", "never a name ending in by, of, the, and, for");
  assert.equal(companyFromSlug("friends-of-careers"), "Friends Of Careers");
  assert.equal(companyFromSlug("zinc"), "Zinc", "a short name keeps its own letters");
  assert.equal(companyFromSlug("five9", ["Five9 is hiring"]), "Five9", "a digit glued to the name is part of it");
  assert.equal(companyFromSlug("jump-app", ["see Jumpapp.com"]), "Jump App", "a capital only at the start adds nothing");
  assert.equal(companyFromSlug("flaglerhealth", ["Flagler-Health.com", "Flagler Health"]), "Flagler Health");
  assert.equal(companyFromSlug("titan-msp"), "Titan MSP", "no cased name in the text: title case, short known acronyms upper-cased");
  assert.equal(companyFromSlug("raylu-ai"), "Raylu AI");
  assert.equal(companyFromSlug("mspa"), "Mspa", "only a whole word is an acronym");
  assert.equal(companyFromSlug("airops", ["ABOUT AIROPS", "AIROPS", "AirOps is hiring", "see airops.com"]), "AirOps");
  assert.equal(companyFromSlug("st-labs", ["STLabs builds..."]), "STLabs");
  assert.equal(companyFromSlug("havocai", ["mail jobs@havocai.com", "HavocAI makes boats", "Havoc AI"]), "HavocAI");
  assert.equal(companyFromSlug("raylu-ai", ["Raylu builds agents for Raylu customers"]), "Raylu");
  assert.equal(companyFromSlug("ramp", ["Rampart security"]), "Ramp", "a longer word is not the name");
});

test("ashby: with no organizationName the company is cased from the postings, and a board list name always wins at sync", async () => {
  const data = fx("ashby");
  for (const j of data.jobs) j.descriptionPlain = `ABOUT AIROPS\n\nAirOps helps brands win AI search. ${j.descriptionPlain}`;
  mock([["ashbyhq.com", data]]);
  assert.equal((await BOARD_SOURCES.ashby!("airops"))[0].company, "AirOps");

  // an existing row and an imported application stored under the old name "Airops"
  const id = `ashby:airops:${data.jobs[0].id}`;
  db.upsertJobs([{ id, ats: "ashby", boardSlug: "airops", company: "Airops", title: "Old title",
    location: "NYC", remote: false, description: "d", url: "https://x", applyUrl: "https://x" }]);
  const { importHistory } = await import("../src/history.js");
  importHistory([{ company: "Airops", title: "Growth Lead", appliedAt: "2026-01-05", status: "submitted" }]);

  mock([["ashbyhq.com", data]]);
  await sync({ boards: [{ ats: "ashby", slug: "airops" }], feeds: false });
  assert.equal(db.getJob(id)?.company, "AirOps", "a board with no list name: a re-sync renames the stored row");
  const prior = await import("../src/prior.js");
  assert.deepEqual(prior.priorApplications("AirOps").map(p => p.company), ["Airops"], "the application under the old name still matches");
  mock([["ashbyhq.com", data]]);
  await sync({ boards: [{ ats: "ashby", slug: "airops", company: "Airops" }], feeds: false });
  assert.equal(db.getJob(id)?.company, "AirOps", "a list name that is only the slug title-cased is not curated: the board's own name wins");

  // a curated board name still wins
  mock([["ashbyhq.com", data]]);
  await sync({ boards: [{ ats: "ashby", slug: "airops", company: "AirOps Inc" }], feeds: false });
  assert.equal(db.getJob(id)?.company, "AirOps Inc");
});

test("sameCompany: names a person typed are not cut to a slug base, so two companies never merge", async () => {
  const { sameCompany } = await import("../src/prior.js");
  assert.ok(!sameCompany("Resilinc", "Resil"));
  assert.ok(!sameCompany("Energy By 5", "Energy By"));
  assert.ok(!sameCompany("Miteksystems 2", "Miteksystems"));
  assert.ok(sameCompany("Airops", "AirOps"));
  assert.ok(sameCompany("Raylu Ai", "Raylu"));
  assert.ok(!sameCompany("Studio 54", "Studio"));
  assert.ok(!sameCompany("Five9", "Five"));
  assert.ok(!sameCompany("Tabsy", "Tabs"));
  assert.ok(!sameCompany("Zinc", "Z"));
});

test("board sources: a salary past the stored snippet is read from the full posting at sync", async () => {
  const filler = "We build tools for finance teams and care about craft. ".repeat(40);
  const gh = fx("greenhouse-jobs");
  gh.jobs = [{ ...gh.jobs[0], pay_input_ranges: [],
    content: gh.jobs[0].content + "&lt;p&gt;" + filler + "The base salary range is &lt;strong&gt;$150,000&lt;/strong&gt; &amp;ndash; $190,000 USD.&lt;/p&gt;" }];
  mock([["/jobs?content=true", gh], ["/boards/airbnb", fx("greenhouse-board")]]);
  const [g] = await BOARD_SOURCES.greenhouse!("airbnb");
  assert.ok(!g.description.includes("150,000"), "the salary is past the snippet");
  assert.deepEqual([g.salaryMin, g.salaryMax], [150000, 190000]);

  const ab = fx("ashby");
  ab.jobs = [{ ...ab.jobs[0], compensation: undefined, descriptionPlain: filler + "Salary: $140,000 - $180,000" }];
  mock([["ashbyhq.com", ab]]);
  const [a] = await BOARD_SOURCES.ashby!("ramp");
  assert.deepEqual([a.salaryMin, a.salaryMax], [140000, 180000]);

  const lv = fx("lever");
  lv.splice(1);
  lv[0] = { ...lv[0], salaryRange: undefined, descriptionPlain: filler, additionalPlain: "The pay range for this role is $120,000 - $160,000 per year." };
  mock([["api.lever.co", lv]]);
  const [l] = await BOARD_SOURCES.lever!("palantir");
  assert.deepEqual([l.salaryMin, l.salaryMax], [120000, 160000]);

  const rc = fx("recruitee");
  rc.offers = [{ ...rc.offers[0], salary: undefined, description: `<p>${filler}</p>`, requirements: "<p>Pay: $90,000 - $110,000 per year</p>" }];
  mock([["recruitee.com", rc]]);
  const [r] = await BOARD_SOURCES.recruitee!("acme");
  assert.deepEqual([r.salaryMin, r.salaryMax], [90000, 110000]);
});

test("board names at sync: a curated list name wins; a slug-only list name loses to the ATS's name; else the safe slug rules", async () => {
  const data = fx("ashby");
  const job0 = `ashby:ironcladhq:${data.jobs[0].id}`;
  // 1. curated: differs from the title-cased slug
  mock([["ashbyhq.com", { ...data, organizationName: "Ironclad" }]]);
  await sync({ boards: [{ ats: "ashby", slug: "ironcladhq", company: "Ironclad Legal" }], feeds: false });
  assert.equal(db.getJob(job0)?.company, "Ironclad Legal");
  // 2. a list name equal to the slug, ignoring case, spaces and hyphens, is not curated: the ATS's own name wins
  mock([["ashbyhq.com", { ...data, organizationName: "Ironclad" }]]);
  await sync({ boards: [{ ats: "ashby", slug: "ironcladhq", company: "Ironcladhq" }], feeds: false });
  assert.equal(db.getJob(job0)?.company, "Ironclad");
  mock([["ashbyhq.com", { ...data, organizationName: "Agi Inc" }]]);
  await sync({ boards: [{ ats: "ashby", slug: "agi-inc", company: "AGI-Inc" }], feeds: false });
  assert.equal(db.getJob(`ashby:agi-inc:${data.jobs[0].id}`)?.company, "Agi Inc");
  // 3. neither: Lever gives no company name, so the safe slug rules, never a cut-short name
  const lever = fx("lever");
  for (const [slug, listed, want] of [["miteksystems-2", "Miteksystems 2", "Miteksystems"], ["resilinc", "Resilinc", "Resilinc"],
    ["energy-by-5", "Energy By 5", "Energy By 5"], ["agi-inc", "Agi Inc", "Agi Inc"]]) {
    mock([["api.lever.co", lever]]);
    await sync({ boards: [{ ats: "lever", slug, company: listed }], feeds: false });
    assert.equal(db.getJob(`lever:${slug}:${lever[0].id}`)?.company, want, slug);
  }
});

test("curated board names: Lever's economicmodeling is Lightcast, and an application under the old name still links", async () => {
  const curated = (ats: string, slug: string) => loadBoards().find(b => b.ats === ats && b.slug === slug)?.company;
  assert.equal(curated("lever", "economicmodeling"), "Lightcast");
  assert.equal(curated("ashby", "titan-msp"), "Titan MSP", "kept apart from ashby:titan, a different company named Titan");

  const data = fx("lever");
  const id = `lever:economicmodeling:${data[0].id}`;
  db.upsertJobs([{ id: "lever:economicmodeling:old", ats: "lever", boardSlug: "economicmodeling", company: "Economicmodeling", title: "Sales Engineer",
    location: "Moscow, ID", remote: false, description: "d", url: "https://x", applyUrl: "https://x" }]);
  db.setApplication("lever:economicmodeling:old", { status: "submitted", submittedAt: "2026-10-01T00:00:00.000Z" });
  mock([["api.lever.co", data]]);
  await sync({ boards: loadBoards().filter(b => b.ats === "lever" && b.slug === "economicmodeling"), feeds: false });
  assert.equal(db.getJob(id)?.company, "Lightcast", "sync uses the curated name, not Lever's slug");
  const prior = await import("../src/prior.js");
  assert.deepEqual(prior.priorApplications("Lightcast").map(p => p.company), ["Economicmodeling"], "the application stored under the old name still matches");
});

test("repairBoardNames: a slug-form or cut-short name is fixed once; a name already better than the slug form is kept", async () => {
  const row = (ats: string, slug: string, company: string, id: string, description = "d") =>
    ({ id: `${ats}:${slug}:${id}`, ats: ats as any, boardSlug: slug, company, title: "Engineer", location: "NYC", remote: false, description, url: "https://x", applyUrl: "https://x" });
  db.upsertBoards([{ ats: "lever", slug: "resilinc", company: "Resilinc" }, { ats: "lever", slug: "energy-by-5", company: "Energy By 5" },
    { ats: "ashby", slug: "agi-inc", company: "Agi Inc" }, { ats: "ashby", slug: "ironcladhq", company: "Ironcladhq" },
    { ats: "ashby", slug: "airops", company: "Airops" }, { ats: "lever", slug: "miteksystems-2", company: "Miteksystems 2" },
    { ats: "ashby", slug: "foundationhealthcareers", company: "Foundationhealthcareers" }, { ats: "lever", slug: "economicmodeling", company: "Lightcast" }]);
  db.upsertJobs([
    // cut short by the first rule: fixed
    row("lever", "resilinc", "Resil", "v1"), row("lever", "energy-by-5", "Energy By", "v2"), row("ashby", "agi-inc", "Agi", "v3"),
    // already better than the slug form: kept
    row("ashby", "ironcladhq", "Ironclad", "v4"), row("ashby", "airops", "AirOps", "v5"), row("lever", "miteksystems-2", "Miteksystems", "v6"),
    row("ashby", "foundationhealthcareers", "Foundation Health", "v7", "Foundation Health is hiring"), row("lever", "resilinc", "Resilinc Corp", "v8"),
    row("ashby", "andromedasurgical", "Andromeda Surgical", "v14"), row("ashby", "arq", "ARQ", "v15"),
    row("ashby", "scribdinc", "Scribd", "v16", "Scribd is hiring"), row("ashby", "mazehq", "Maze", "v17", "Join Maze"), row("ashby", "healthtech-1", "Healthtech", "v18"),
    // the bare slug form (a v2 run's output): the safe slug rules, cased from the postings
    row("lever", "brillio-2", "Brillio 2", "v9"), row("ashby", "titan-msp", "Titan Msp", "v10"), row("ashby", "airops", "Airops", "v11", "AirOps is hiring"),
    // a curated list name wins; a name the board gave is never touched
    row("lever", "economicmodeling", "Economicmodeling", "v12"), row("greenhouse", "acme", "Acme Robotics", "v13"),
  ]);
  db.getDb().exec("DELETE FROM kv WHERE k = 'slug_names_v3'");
  db.closeDb();
  const name = (id: string) => db.getJob(id)?.company;
  assert.equal(name("lever:resilinc:v1"), "Resilinc");
  assert.equal(name("lever:energy-by-5:v2"), "Energy By 5");
  assert.equal(name("ashby:agi-inc:v3"), "Agi Inc");
  assert.equal(name("ashby:ironcladhq:v4"), "Ironclad");
  assert.equal(name("ashby:airops:v5"), "AirOps");
  assert.equal(name("lever:miteksystems-2:v6"), "Miteksystems");
  assert.equal(name("ashby:foundationhealthcareers:v7"), "Foundation Health");
  assert.equal(name("lever:resilinc:v8"), "Resilinc Corp", "a name no slug rule wrote is left alone");
  assert.equal(name("ashby:andromedasurgical:v14"), "Andromeda Surgical", "word breaks the slug lacks make a name better than it");
  assert.equal(name("ashby:arq:v15"), "ARQ", "so does casing");
  for (const [id, want] of [["ashby:scribdinc:v16", "Scribd"], ["ashby:mazehq:v17", "Maze"], ["ashby:healthtech-1:v18", "Healthtech"]])
    assert.equal(name(id), want, "a cut the postings use is not cut short");
  assert.equal(name("lever:brillio-2:v9"), "Brillio");
  assert.equal(name("ashby:titan-msp:v10"), "Titan MSP");
  assert.equal(name("ashby:airops:v11"), "AirOps");
  assert.equal(name("lever:economicmodeling:v12"), "Lightcast");
  assert.equal(name("greenhouse:acme:v13"), "Acme Robotics");
  assert.ok(db.kvGet("slug_names_v3"), "recorded as done");
  db.getDb().prepare("UPDATE jobs SET company = 'Resil' WHERE id = 'lever:resilinc:v1'").run();
  db.closeDb();
  assert.equal(name("lever:resilinc:v1"), "Resil", "runs once per database");
});
