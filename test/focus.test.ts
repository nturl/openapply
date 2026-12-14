import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./offline.js";

process.env.OPENAPPLY_HOME = mkdtempSync(join(tmpdir(), "oa-focus-"));
const db = await import("../src/db.js");
const { saveProfile } = await import("../src/profile.js");
const { focusedSearch, titleMatch } = await import("../src/focus.js");

let n = 0;
const job = (company: string, title: string, location: string, extra: any = {}) => ({
  id: `greenhouse:t:${++n}`, ats: "greenhouse" as const, boardSlug: "t", company, title, location, remote: false,
  description: "We build AI products with LLM agents for customers.", url: "https://x", applyUrl: "https://x",
  postedAt: new Date(Date.now() - n * 3600e3).toISOString(), ...extra,
});
db.upsertJobs([
  job("Chipco", "AI Enabled Full Stack Engineer", "Taoyuan, Taiwan"),
  job("Chipco", "AI-Enabled Tools Engineer", "New York, NY"),
  job("Acme", "Senior AI Software Engineer, AI Enablement", "Remote, US", { remote: true }),
  job("Acme", "AI Enablement Intern", "New York, NY"),
  job("Globex", "AI Enablement Lead", "Munich, Germany"),
  job("Globex", "Sales Enablement Manager (AI)", "New York, NY"),
  job("Initech", "Forward Deployed Engineer", "New York, NY"),
  job("Initech", "Forward Deployed Engineer, Clearance", "New York, NY"),
]);
saveProfile({ firstName: "T", lastName: "U", email: "t@example.test",
  targets: { titles: ["Forward Deployed Engineer", "AI Enablement"], keywords: ["AI", "LLM"], locations: ["New York", "Remote"], remoteOk: true, excludeKeywords: ["clearance"] } } as any);

test("titleMatch: whole words or plurals, never stems; phrase when in order", () => {
  assert.equal(titleMatch("AI Enablement", "Senior AI Software Engineer, AI Enablement"), "phrase");
  assert.equal(titleMatch("AI Enablement", "AI-Enabled Tools Engineer"), undefined);
  assert.equal(titleMatch("AI Enablement", "Sales Enablement Manager (AI)"), "words");
  assert.equal(titleMatch("engineer", "Engineers, Platform"), "phrase");
});

test("AI Enablement: stems, other places and interns are left out, and said so", () => {
  const r = focusedSearch({ query: "AI Enablement" });
  assert.deepEqual(r.jobs.map(j => j.title), ["Senior AI Software Engineer, AI Enablement", "Sales Enablement Manager (AI)"]);
  assert.equal(r.jobs[0].titleMatch, "phrase");
  assert.equal(r.hidden.looseMatch, 2, "AI-Enabled x2");
  assert.equal(r.hidden.interns, 1);
  assert.equal(r.hidden.outside, 1, "Munich");
  assert.deepEqual(r.places, ["New York", "Remote"]);
});

test("anywhere and interns bring them back; an explicit place replaces the targets", () => {
  const r = focusedSearch({ query: "AI Enablement", anywhere: true, includeInterns: true });
  assert.equal(r.total, 4);
  assert.deepEqual(focusedSearch({ query: "AI Enablement", location: "Munich", anywhere: false }).jobs.map(j => j.company), ["Globex"]);
});

test("min score filters and sort=score orders by score, highest first", () => {
  const all = focusedSearch({ anywhere: true, sort: "score", limit: 50 });
  const scores = all.jobs.map(j => j.score);
  assert.deepEqual(scores, [...scores].sort((a, b) => b - a));
  const top = scores[0];
  const r = focusedSearch({ anywhere: true, minScore: top });
  assert.ok(r.jobs.every(j => j.score >= top));
  assert.ok(r.hidden.belowScore > 0);
});

test("excluded keywords in the title are left out", () => {
  const r = focusedSearch({ query: "forward deployed engineer" });
  assert.deepEqual(r.jobs.map(j => j.title), ["Forward Deployed Engineer"]);
  assert.equal(r.hidden.excluded, 1);
});
