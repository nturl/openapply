import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./offline.js";

process.env.OPENAPPLY_HOME = mkdtempSync(join(tmpdir(), "oa-search-"));
const db = await import("../src/db.js");
const track = await import("../src/track.js");
const { startServer } = await import("../src/server/http.js");

const DAY = 86400e3;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const job = (id: string, title: string, o: any = {}) => ({
  id: `greenhouse:s:${id}`, ats: "greenhouse" as const, boardSlug: "s", company: o.company ?? "Co", title,
  location: "New York, NY", remote: false, description: "We build things.", url: "u", applyUrl: "u",
  postedAt: ago(1), ...o,
});

let srv: Awaited<ReturnType<typeof startServer>>;
before(async () => { srv = await startServer(0, { uiDir: mkdtempSync(join(tmpdir(), "oa-search-ui-")) }); });
after(async () => { await srv.close(); });
const get = async (path: string) => (await fetch(srv.url + path)).json() as Promise<any>;

test("search rows carry their own application's status, also for a duplicate posting the pipeline collapses", async () => {
  db.upsertJobs([
    job("a1", "Zebra Wrangler", { company: "Zoo" }),
    job("a2", "Zebra Wrangler", { company: "Zoo" }),   // same company, title, location: the pipeline shows one row
    job("a3", "Zebra Wrangler", { company: "Other Zoo" }),
  ]);
  track.saveJob("greenhouse:s:a1");
  track.saveJob("greenhouse:s:a2");
  track.updateStatus("greenhouse:s:a2", "submitted");
  const r = await get("/api/jobs?q=zebra+wrangler&limit=10");
  const by = new Map(r.jobs.map((j: any) => [j.id, j]));
  assert.equal((by.get("greenhouse:s:a1") as any).application?.status, "saved");
  assert.equal((by.get("greenhouse:s:a2") as any).application?.status, "submitted");
  assert.equal((by.get("greenhouse:s:a3") as any).application, undefined);
});

const search = await import("../src/search.js");
const prof = (locations: string[]) => ({ firstName: "J", lastName: "D", email: "e", targets: { locations } }) as any;

test("trailing place words become the location filter: profile targets first, then common metros", () => {
  const p = prof(["New York", "NYC", "Raleigh"]);
  assert.deepEqual(search.readPlace({ query: "forward deployed engineer new york" }, p).interpreted,
    { query: "forward deployed engineer", location: "New York" });
  assert.deepEqual(search.readPlace({ query: "product manager in NYC" }, p).interpreted,
    { query: "product manager", location: "New York" });
  assert.deepEqual(search.readPlace({ query: "designer raleigh" }, p).interpreted, { query: "designer", location: "Raleigh" });
  assert.deepEqual(search.readPlace({ query: "data engineer San Francisco" }, prof([])).interpreted,
    { query: "data engineer", location: "San Francisco" });
  assert.deepEqual(search.readPlace({ query: "solutions engineer remote" }, prof([])).interpreted,
    { query: "solutions engineer", remote: true });
  const f = search.readPlace({ query: "forward deployed engineer new york city", limit: 5 }, p).filters;
  assert.deepEqual(f, { query: "forward deployed engineer", location: "New York", limit: 5 });
});

test("no split when the place is not at the end, is the whole query, or a location is already set", () => {
  const p = prof(["New York"]);
  assert.equal(search.readPlace({ query: "new york times engineer" }, p).interpreted, undefined);
  assert.equal(search.readPlace({ query: "new york" }, p).interpreted, undefined);
  assert.equal(search.readPlace({ query: "engineer new york", location: "Boston" }, p).interpreted, undefined);
  assert.equal(search.readPlace({ query: "engineer new york", remote: true }, p).interpreted, undefined);
  assert.equal(search.readPlace({ query: "growth marketer" }, p).interpreted, undefined);
  assert.deepEqual(search.readPlace({ query: "growth marketer" }, p).filters, { query: "growth marketer" });
});

test("GET /api/jobs searches the remaining words in the place the query ended with, and says so", async () => {
  db.upsertJobs([
    job("p1", "Kiwi Picker", { location: "New York, NY" }),
    job("p2", "Kiwi Picker", { location: "Remote USA", remote: true, description: "Our office is in New York." }),
  ]);
  const r = await get("/api/jobs?q=kiwi+picker+new+york&limit=10");
  assert.deepEqual(r.interpreted, { query: "kiwi picker", location: "New York" });
  assert.deepEqual(r.jobs.map((j: any) => j.id), ["greenhouse:s:p1"]);
});

test("relevance order puts postings older than 90 days after fresher ones of similar relevance, without dropping them", async () => {
  db.upsertJobs([
    job("k-old", "Kumquat Grader", { postedAt: ago(250) }),
    job("k-new", "Kumquat Grader Associate", { postedAt: ago(5) }),
    job("k-weak", "Office Helper", { postedAt: ago(2), description: "We sometimes need a kumquat grader on site." }),
  ]);
  const ids = (r: any) => r.jobs.map((j: any) => j.id.replace("greenhouse:s:", ""));
  // Without the freshness term the older, shorter title wins on text alone.
  assert.deepEqual(ids({ jobs: db.searchJobs({ query: "kumquat grader" }).jobs }), ["k-old", "k-new", "k-weak"]);
  const r = await get("/api/jobs?q=kumquat+grader&limit=10");
  assert.equal(r.total, 3);
  assert.deepEqual(ids(r), ["k-new", "k-old", "k-weak"]);   // mild: the stale title match still beats a description mention
  // An explicit Posted within filter keeps plain relevance order.
  assert.deepEqual(ids(await get("/api/jobs?q=kumquat+grader&days=3650&limit=10")), ["k-old", "k-new", "k-weak"]);
});

test("search rows carry the match score the Matches view uses", async () => {
  const profile = await import("../src/profile.js");
  const match = await import("../src/match.js");
  profile.saveProfile({ firstName: "J", lastName: "D", email: "e",
    targets: { titles: ["Kiwi Picker"], keywords: [], locations: ["New York"], remoteOk: true, seniority: [], excludeCompanies: [], excludeKeywords: [] } } as any);
  const r = await get("/api/jobs?q=kiwi+picker&limit=10");
  assert.ok(r.jobs.length >= 1);
  for (const j of r.jobs) {
    assert.equal(typeof j.score, "number");
    assert.equal(j.score, match.scoreJob(db.getJob(j.id)!, profile.loadProfile(), profile.loadResume()).score);
  }
  assert.ok(r.jobs.find((j: any) => j.id === "greenhouse:s:p1").score >= 40);
});

test("titles above the profile's highest target level are tagged and sort after in-range rows of similar relevance", async () => {
  const profile = await import("../src/profile.js");
  db.upsertJobs([
    job("l-vp", "Lychee Taster, Vice President"),
    job("l-sr", "Senior Lychee Taster, Analytics and Growth"),
    job("l-weak", "Office Helper", { description: "Sometimes a lychee taster helps out." }),
  ]);
  const ids = (r: any) => r.jobs.map((j: any) => j.id.replace("greenhouse:s:", ""));
  assert.deepEqual(ids(db.searchJobs({ query: "lychee taster" })), ["l-vp", "l-sr", "l-weak"]);
  profile.saveProfile({ firstName: "J", lastName: "D", email: "e",
    targets: { titles: ["Lychee Taster"], keywords: [], locations: ["New York"], remoteOk: true, seniority: ["mid", "senior"], excludeCompanies: [], excludeKeywords: [] } } as any);
  const r = await get("/api/jobs?q=lychee+taster&limit=10");
  assert.deepEqual(ids(r), ["l-sr", "l-vp", "l-weak"]);
  const by = new Map(r.jobs.map((j: any) => [j.id.replace("greenhouse:s:", ""), j]));
  assert.equal((by.get("l-vp") as any).aboveLevel, true);
  assert.equal((by.get("l-sr") as any).aboveLevel, undefined);
  // With no seniority set or implied, nothing is above.
  profile.saveProfile({ firstName: "J", lastName: "D", email: "e", targets: { titles: ["Lychee Taster"], seniority: [] } } as any);
  const r2 = await get("/api/jobs?q=lychee+taster&limit=10");
  assert.deepEqual(ids(r2), ["l-vp", "l-sr", "l-weak"]);
  assert.ok(r2.jobs.every((j: any) => j.aboveLevel === undefined));
});

test("a location filter that names a metro also matches its other names, as whole words", async () => {
  db.upsertJobs([
    job("m1", "Mango Sorter", { location: "New York, NY" }),
    job("m2", "Mango Sorter", { location: "NYC" }),
    job("m3", "Mango Sorter", { location: "Brooklyn" }),
    job("m4", "Mango Sorter", { location: "SF Bay Area" }),
    job("m5", "Mango Sorter", { location: "Transfer Station, OH" }),
  ]);
  const ids = (r: any) => r.jobs.map((j: any) => j.id.replace("greenhouse:s:", "")).sort();
  assert.deepEqual(ids(await get("/api/jobs?q=mango+sorter&location=New+York&limit=10")), ["m1", "m2", "m3"]);
  assert.deepEqual(ids(await get("/api/jobs?q=mango+sorter&location=san+francisco&limit=10")), ["m4"]);
  assert.deepEqual(ids(await get("/api/jobs?q=mango+sorter+nyc&limit=10")), ["m1", "m2", "m3"], "a trailing place reads the same");
  assert.deepEqual(ids(await get("/api/jobs?q=mango+sorter&location=station&limit=10")), ["m5"], "any other place is still a substring");
  assert.deepEqual(search.placeNames("NYC"), ["new york", "nyc", "new york city", "manhattan", "brooklyn"]);
  assert.equal(search.placeNames("Raleigh"), undefined);
});

test("'Member of Technical Staff' is not read as a staff level; 'Staff Engineer' still is", async () => {
  const { aboveTargetLevel } = await import("../src/match.js");
  const p = { targets: { titles: ["Engineer"], seniority: ["mid", "senior"] } } as any;
  assert.equal(aboveTargetLevel("Member of Technical Staff", p), false);
  assert.equal(aboveTargetLevel("Member of Technical Staff, Applied AI", p), false);
  assert.equal(aboveTargetLevel("Staff Engineer", p), true);
});
