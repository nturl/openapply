import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./offline.js";

const home = mkdtempSync(join(tmpdir(), "oa-site-"));
process.env.OPENAPPLY_HOME = home;
const db = await import("../src/db.js");
const { companyWebsite, websiteFromPosting } = await import("../src/website.js");
const { startServer } = await import("../src/server/http.js");

const job = (o: Record<string, any>) => ({
  id: `${o.ats}:${o.boardSlug}:1`, location: "NYC", remote: false, url: `https://job-boards.greenhouse.io/${o.boardSlug}/jobs/1`,
  applyUrl: `https://job-boards.greenhouse.io/${o.boardSlug}/jobs/1`, description: "", ...o,
}) as any;

test("websiteFromPosting: a domain named for the company or its board, never a guess", () => {
  assert.equal(websiteFromPosting(job({ ats: "greenhouse", boardSlug: "cresta", company: "Cresta", description: "Learn more at www.cresta.ai or write jobs@cresta.ai" })), "https://cresta.ai");
  assert.equal(websiteFromPosting(job({ ats: "greenhouse", boardSlug: "gomotive", company: "Motive", description: "See gomotive.com/careers" })), "https://gomotive.com");
  assert.equal(websiteFromPosting(job({ ats: "ashby", boardSlug: "lio", company: "Lio (formerly askLio)", description: "We use Node.js. Visit careers.lio.ai" })), "https://lio.ai");
  // the posting's own URL counts when it is on the company's site
  assert.equal(websiteFromPosting(job({ ats: "greenhouse", boardSlug: "natera", company: "Natera", url: "https://www.natera.com/careers?gh_jid=1" })), "https://natera.com");
  // the ATS host, other companies' domains and a feed's own name are not the company's site
  assert.equal(websiteFromPosting(job({ ats: "greenhouse", boardSlug: "melio", company: "Melio", description: "Integrates with quickbooks.com and Node.js" })), undefined);
  assert.equal(websiteFromPosting(job({ ats: "remoteok", boardSlug: "remoteok", company: "Pebble", url: "https://remoteok.com/remote-jobs/1" })), undefined);
});

test("companyWebsite: Ashby's publicWebsite is asked once per board and kept; a failed call is not", async () => {
  const real = globalThis.fetch;
  let calls = 0, fail = true;
  globalThis.fetch = (async (_u: any, init: any) => {
    calls++;
    if (fail) throw new TypeError("fetch failed");
    assert.equal(JSON.parse(init.body).variables.organizationHostedJobsPageName, "lio");
    return new Response(JSON.stringify({ data: { organization: { publicWebsite: "https://www.lio.ai/" } } }));
  }) as typeof fetch;
  try {
    const lio = job({ ats: "ashby", boardSlug: "lio", company: "Lio" });
    assert.equal(await companyWebsite(lio), undefined); // offline, nothing in the posting
    fail = false;
    assert.equal(await companyWebsite(lio), "https://www.lio.ai");
    assert.equal(await companyWebsite(lio), "https://www.lio.ai");
    assert.equal(calls, 2);
  } finally { globalThis.fetch = real; }
});

test("GET /api/jobs/:id carries website, and none when unknown", async () => {
  db.upsertJobs([
    job({ id: "greenhouse:cresta:9", ats: "greenhouse", boardSlug: "cresta", company: "Cresta", title: "AI Strategist", description: "About Cresta: cresta.ai" }),
    job({ id: "greenhouse:melio:9", ats: "greenhouse", boardSlug: "melio", company: "Melio", title: "Solutions Engineer" }),
  ]);
  const srv = await startServer(0, { uiDir: home });
  after(() => srv.close());
  const get = async (id: string) => (await (await fetch(`${srv.url}/api/jobs/${encodeURIComponent(id)}`)).json()) as any;
  assert.equal((await get("greenhouse:cresta:9")).website, "https://cresta.ai");
  assert.equal("website" in (await get("greenhouse:melio:9")), false);
});
