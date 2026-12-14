import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";

const root = mkdtempSync(join(tmpdir(), "oa-snap-"));
process.env.OPENAPPLY_HOME = join(root, "crawler");
const db = await import("../src/db.js");
const { exportSnapshot, importSnapshot } = await import("../src/snapshot.js");
import type { NormalizedJob } from "../src/types.js";

const job = (id: string, slug: string, title: string, extra: Partial<NormalizedJob> = {}): NormalizedJob => ({
  id: `greenhouse:${slug}:${id}`, ats: "greenhouse", boardSlug: slug, company: slug === "acme" ? "Acme" : "Globex", title,
  location: "New York, NY", remote: false, description: "Build things.", url: `https://boards.greenhouse.io/${slug}/jobs/${id}`,
  applyUrl: `https://boards.greenhouse.io/${slug}/jobs/${id}`, ...extra,
});
const file = join(root, "index.ndjson.gz");

test("export writes open postings only: no applications, history placeholders or closed roles", async () => {
  db.upsertJobs([job("1", "acme", "Forward Deployed Engineer", { salaryMin: 150000, salaryMax: 190000, salaryCurrency: "USD" }),
    job("2", "acme", "Solutions Engineer"), job("3", "globex", "Product Engineer"), job("4", "globex", "Old role")]);
  db.closeJob("greenhouse:globex:4");
  db.insertHistoryJob("history:me:secret", "Private Co", "A role I applied to");
  db.setApplication("greenhouse:acme:1", { status: "submitted", notes: "my private note" });
  const h = await exportSnapshot(file);
  assert.equal(h.jobs, 3);
  const text = gunzipSync(readFileSync(file)).toString("utf8");
  const lines = text.trim().split("\n").map(l => JSON.parse(l));
  assert.equal(lines[0].kind, "openapply-index");
  assert.deepEqual(lines.slice(1).map(j => j.id).sort(), ["greenhouse:acme:1", "greenhouse:acme:2", "greenhouse:globex:3"]);
  assert.ok(!/private|secret|submitted/i.test(text), "nothing about the user ships");
  assert.equal(lines[1].salaryMax, 190000);
});

test("import fills an empty index, closes what a board dropped, and records the index age", async () => {
  db.closeDb();
  process.env.OPENAPPLY_HOME = join(root, "user");
  db.upsertJobs([job("9", "acme", "Gone from the board"), job("7", "initech", "A board the snapshot lacks")]);
  const r = await importSnapshot(file);
  assert.equal(r.jobs, 3);
  assert.equal(r.boards, 2);
  assert.equal(r.closed, 1, "acme:9 is closed; initech is not in the snapshot, so it stays open");
  assert.equal(db.getJob("greenhouse:acme:9")?.open, false);
  assert.equal(db.getJob("greenhouse:initech:7")?.open, true);
  assert.equal(db.getJob("greenhouse:acme:1")?.title, "Forward Deployed Engineer");
  assert.equal(db.kvGet(db.LAST_FULL_SYNC_KEY), r.createdAt);
  const again = await importSnapshot(file);
  assert.equal(again.newJobs, 0, "a re-import changes nothing");
});

test("import refuses files that are not an index, newer versions, and non-https URLs", async () => {
  const bad = join(root, "bad.gz");
  writeFileSync(bad, gzipSync('{"hello":1}\n'));
  await assert.rejects(importSnapshot(bad), /Not an OpenApply index/);
  writeFileSync(bad, gzipSync('{"kind":"openapply-index","version":99,"createdAt":"x","jobs":0}\n'));
  await assert.rejects(importSnapshot(bad), /newer than this OpenApply/);
  await assert.rejects(importSnapshot("http://example.com/x.gz"), /Only https/);
  await assert.rejects(importSnapshot(join(root, "missing.gz")), /No such file/);
});
