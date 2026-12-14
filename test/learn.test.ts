import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./offline.js";

process.env.OPENAPPLY_HOME = mkdtempSync(join(tmpdir(), "oa-learn-"));
const db = await import("../src/db.js");
const { writePack } = await import("../src/tailor.js");
const { logOutreach } = await import("../src/outreach.js");
const { outcomeReport } = await import("../src/learn.js");

const job = (ats: "greenhouse" | "lever", n: number, company: string, title: string) => ({
  id: `${ats}:${company.toLowerCase()}:${n}`, ats, boardSlug: company.toLowerCase(), company, title,
  location: "NYC", remote: false, description: "x", url: "u", applyUrl: "u",
});
const gh = Array.from({ length: 12 }, (_, i) => job("greenhouse", i, `Gco${i}`, "Product Manager"));
const lv = Array.from({ length: 3 }, (_, i) => job("lever", i, `Lco${i}`, "Software Engineer"));
db.upsertJobs([...gh, ...lv, job("greenhouse", 99, "Drafty", "Product Manager")]);
const at = "2026-01-05T10:00:00.000Z";
gh.forEach((j, i) => db.setApplication(j.id, { status: i < 2 ? "interview" : i < 5 ? "rejected" : "submitted", submittedAt: at }));
lv.forEach((j, i) => db.setApplication(j.id, { status: i === 0 ? "offer" : "ghosted", submittedAt: at }));
db.setApplication("greenhouse:drafty:99", { status: "drafted" }); // never sent: not counted
db.insertHistoryJob("history:oldco:pm", "OldCo", "Product Manager");
db.setApplication("history:oldco:pm", { status: "rejected", submittedAt: at, source: "history" });
logOutreach({ company: "Gco0 Inc", person: "Pat", channel: "email", sentAt: at });
writePack(gh[0].id, { jobId: gh[0].id, resume: { name: "J" } as any, answers: {}, warnings: [], createdAt: at, resumePdf: "/x/Jane_PM.pdf" });

const group = (dim: { label: string }[], label: string) => dim.find(g => g.label === label) as any;

test("outcome report: groups by board with a rate only from 10 sends", () => {
  const r = outcomeReport(new Date("2027-01-01T00:00:00Z"));
  assert.equal(r.totalSent, 16);
  const g = group(r.dimensions.board, "greenhouse");
  assert.deepEqual([g.sent, g.heardBack, g.rejected, g.silent], [12, 2, 3, 7]);
  assert.ok(Math.abs(g.rate - 0.17) < 0.01, String(g.rate));
  assert.equal(g.note, undefined);
  const l = group(r.dimensions.board, "lever");
  assert.deepEqual([l.sent, l.heardBack, l.rejected, l.silent, l.rate, l.note], [3, 1, 0, 2, null, "counts only"]);
  const h = group(r.dimensions.board, "imported, no board");
  assert.deepEqual([h.sent, h.rejected, h.rate], [1, 1, null]);
});

test("outcome report: role family, outreach to the same company, resume file", () => {
  const r = outcomeReport(new Date("2027-01-01T00:00:00Z"));
  assert.equal(group(r.dimensions.roleFamily, "pm").sent, 13);
  assert.equal(group(r.dimensions.roleFamily, "eng").sent, 3);
  const o = group(r.dimensions.outreach, "outreach sent");
  assert.deepEqual([o.sent, o.heardBack], [1, 1]);
  assert.equal(group(r.dimensions.outreach, "no outreach").sent, 15);
  assert.equal(group(r.dimensions.resume, "Jane_PM.pdf").sent, 1);
  assert.equal(group(r.dimensions.resume, "no resume file").sent, 15);
  assert.equal(r.generatedAt, "2027-01-01T00:00:00.000Z");
});
