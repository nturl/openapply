import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./offline.js";

process.env.OPENAPPLY_HOME = mkdtempSync(join(tmpdir(), "oa-match-list-"));
const db = await import("../src/db.js");
const m = await import("../src/match.js");
const profile = await import("../src/profile.js");
const { startServer } = await import("../src/server/http.js");

const DAY = 86400e3;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const job = (id: string, title: string, o: any = {}) => ({
  id: `greenhouse:x:${id}`, ats: "greenhouse" as const, boardSlug: "x", company: o.company ?? "Co", title,
  location: "New York, NY", remote: false, description: "We build things.", url: "u", applyUrl: "u",
  postedAt: ago(0), ...o,
});
const target = (titles: string[]) => profile.saveProfile({ firstName: "J", lastName: "D", email: "e",
  targets: { titles, keywords: [], locations: ["New York"], remoteOk: true, seniority: [], excludeCompanies: [], excludeKeywords: [] } });

test("a posting from today reaches the list past 300 older rows that rank higher on text", () => {
  const old: any[] = [];
  for (let i = 0; i < 300; i++) old.push(job(`pm${i}`, "Product Manager", { company: `Old${i}`, description: "product", postedAt: ago(90) }));
  db.upsertJobs(old);
  db.upsertJobs([job("pm-new", "Product Manager", { company: "Fresh",
    description: "Own the roadmap for our billing platform, partner with design and engineering, talk to customers every week." })]);
  target(["Product Manager"]);
  const r = m.listMatches({ limit: 10 });
  assert.equal(r[0].job.id, "greenhouse:x:pm-new");
});

test("searchJobs sort recent orders by posting date even with a query", () => {
  const r = db.searchJobs({ query: "Product Manager", sort: "recent", limit: 1 });
  assert.equal(r.jobs[0].id, "greenhouse:x:pm-new");
});

test("duplicate postings collapse to one row that counts the others", () => {
  const rows: any[] = [];
  for (let i = 0; i < 6; i++) rows.push(job(`fde${i}`, i === 3 ? "Forward Deployed Engineer." : "Forward Deployed Engineer",
    { company: i === 4 ? "Tabs Inc" : "Tabs", postedAt: ago(i) }));
  rows.push(job("fde-sf", "Forward Deployed Engineer", { company: "Tabs", location: "San Francisco, CA", postedAt: ago(1) }));
  db.upsertJobs(rows);
  target(["Forward Deployed Engineer"]);
  profile.saveProfile({ targets: { locations: ["New York", "San Francisco"] } } as any);
  const r = m.listMatches({ limit: 25, query: "Forward Deployed Engineer" });
  const ny = r.filter(x => x.job.location === "New York, NY");
  assert.equal(ny.length, 1);
  assert.equal(ny[0].job.id, "greenhouse:x:fde0", "the newest of equal scores is kept");
  assert.equal(ny[0].duplicates, 5);
  assert.equal(ny[0].alsoOn, undefined, "repeat postings on one board are not other boards");
  const sf = r.filter(x => x.job.location === "San Francisco, CA");
  assert.equal(sf.length, 1);
  assert.equal(sf[0].duplicates, undefined);
});

test("GET /api/matches?remote=1 filters on the server before the limit", async () => {
  db.upsertJobs([
    job("dw1", "Data Wrangler", { company: "A1" }), job("dw2", "Data Wrangler", { company: "A2" }),
    job("dw3", "Data Wrangler", { company: "A3" }),
    job("dw-remote", "Data Wrangler", { company: "R1", location: "Remote", remote: true, postedAt: ago(20) }),
  ]);
  target(["Data Wrangler"]);
  const srv = await startServer(0);
  try {
    const all = await (await fetch(`${srv.url}/api/matches?limit=2`)).json() as any[];
    assert.ok(all.every(x => !x.job.remote), "the remote job scores below the three on-site ones");
    const r = await (await fetch(`${srv.url}/api/matches?limit=2&remote=1`)).json() as any[];
    assert.deepEqual(r.map(x => x.job.id), ["greenhouse:x:dw-remote"]);
  } finally { await srv.close(); }
});

test("GET /api/matches hides roles already acted on; applied=1 brings back the submitted ones, never withdrawn or rejected", async () => {
  const sts = ["saved", "drafted", "filled", "submitted", "interview", "offer", "ghosted", "rejected", "withdrawn"] as const;
  db.upsertJobs([job("ak-none", "Acted Keeper", { company: "None" }), ...sts.map(s => job(`ak-${s}`, "Acted Keeper", { company: `Co-${s}` }))]);
  for (const s of sts) db.setApplication(`greenhouse:x:ak-${s}`, { status: s });
  target(["Acted Keeper"]);
  const srv = await startServer(0);
  const ids = async (qs: string) => ((await (await fetch(`${srv.url}/api/matches?limit=50&q=Acted+Keeper${qs}`)).json()) as any[])
    .map(x => x.job.id.replace("greenhouse:x:ak-", "")).sort();
  try {
    assert.deepEqual(await ids(""), ["drafted", "filled", "none", "saved"]);
    assert.deepEqual(await ids("&applied=1"), ["drafted", "filled", "ghosted", "interview", "none", "offer", "saved", "submitted"]);
    const two = (await (await fetch(`${srv.url}/api/matches?limit=2&q=Acted+Keeper`)).json()) as any[];
    assert.equal(two.length, 2, "hidden roles do not eat into the limit");
  } finally { await srv.close(); }
});

test("a withdrawal hides the company's other roles from matches unless targets.allowCompanies lists it; a rejection does not", async () => {
  db.upsertJobs([
    job("wd-gone", "Pullback Engineer", { company: "PointOne" }),
    job("wd-other", "Pullback Strategist", { company: "PointOne" }),
    job("rj-gone", "Pullback Engineer", { company: "Turndown" }),
    job("rj-other", "Pullback Strategist", { company: "Turndown" }),
  ]);
  db.setApplication("greenhouse:x:wd-gone", { status: "withdrawn" });
  db.setApplication("greenhouse:x:rj-gone", { status: "rejected" });
  target(["Pullback Engineer", "Pullback Strategist"]);
  const ids = () => m.listMatches({ limit: 50, query: "Pullback", showActed: [] }).map(x => x.job.id.replace("greenhouse:x:", "")).sort();
  assert.deepEqual(ids(), ["rj-other"], "PointOne is gone entirely; Turndown's other role stays");
  const srv = await startServer(0);
  try {
    const rows = (await (await fetch(`${srv.url}/api/matches?limit=50&q=Pullback`)).json()) as any[];
    assert.deepEqual(rows.map(x => x.job.id.replace("greenhouse:x:", "")), ["rj-other"]);
    assert.equal(rows[0].priorApplications[0].status, "rejected", "the rejected company's other role keeps its prior-application chip");
    const applied = (await (await fetch(`${srv.url}/api/matches?limit=50&q=Pullback&applied=1`)).json()) as any[];
    assert.ok(!applied.some(x => x.job.company === "PointOne"), "applied=1 never brings a withdrawn company back");
  } finally { await srv.close(); }
  profile.saveProfile({ targets: { allowCompanies: ["pointone"] } } as any);
  assert.deepEqual(ids(), ["rj-other", "wd-other"], "allowCompanies brings back the other roles, never the withdrawn one");
});

test("the same role on an aggregator and the company's own board is one row: the direct posting, also on 1 other board", () => {
  db.upsertJobs([
    job("sp-via", "Senior Partnerships Manager - Global Sponsor Banks", { id: "greenhouse:541:sp-via", boardSlug: "541", company: "Formy3 (via Otta)", postedAt: ago(0) }),
    job("sp-direct", "Senior Partnerships Manager - Global Sponsor Banks", { id: "greenhouse:formy3:sp-direct", boardSlug: "formy3", company: "Formy3 - External", postedAt: ago(2) }),
    job("bd-usa", "Business Development Lead", { id: "greenhouse:dashy:bd-usa", boardSlug: "dashy", company: "Dashy USA" }),
    job("bd-inc", "Business Development Lead", { id: "greenhouse:dashyinc:bd-inc", boardSlug: "dashyinc", company: "Dashy, Inc." }),
  ]);
  target(["Partnerships", "Business Development"]);
  const r = m.listMatches({ limit: 50 });
  const sp = r.filter(x => /Global Sponsor Banks/.test(x.job.title));
  assert.deepEqual(sp.map(x => x.job.id), ["greenhouse:formy3:sp-direct"], "the direct board wins over the aggregator");
  assert.equal(sp[0].alsoOn, "Also on 1 other board");
  const bd = r.filter(x => x.job.title === "Business Development Lead");
  assert.equal(bd.length, 1, bd.map(x => x.job.company).join(" | "));
  assert.equal(bd[0].alsoOn, "Also on 1 other board");
});
