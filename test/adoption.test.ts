import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "oa-adoption-"));
process.env.OPENAPPLY_HOME = home;
const db = await import("../src/db.js");
const { adoptionLine, adoptionPath, readAdoption, saveAdoption, snapshotAdoption, summarizeAdoption } = await import("../src/adoption.js");
const { buildDigest, digestHtml, digestText } = await import("../src/digest.js");

const REPO = "octo/tool";
/** A fake GitHub: the answers a maintainer's `gh api` would give. */
function github(o: { stars: string[][]; forks: string[][]; views: Array<[string, number, number]>; clones: Array<[string, number, number]> }) {
  const calls: string[] = [];
  const get = (path: string, accept?: string) => {
    calls.push(path);
    if (path === `repos/${REPO}`) return { stargazers_count: o.stars.length, forks_count: o.forks.length, subscribers_count: 1, open_issues_count: 1 };
    if (path.endsWith("/traffic/views")) return { count: 99, uniques: 40, views: o.views.map(([d, count, uniques]) => ({ timestamp: `${d}T00:00:00Z`, count, uniques })) };
    if (path.endsWith("/traffic/clones")) return { count: 50, uniques: 30, clones: o.clones.map(([d, count, uniques]) => ({ timestamp: `${d}T00:00:00Z`, count, uniques })) };
    if (path.endsWith("/traffic/popular/referrers")) return [{ referrer: "github.com", count: 6, uniques: 5 }, { referrer: "chatgpt.com", count: 87, uniques: 58 }];
    if (path.includes("/stargazers?")) {
      assert.equal(accept, "application/vnd.github.star+json", "star times need the star media type");
      return path.endsWith("page=1") ? o.stars.map(([login, at]) => ({ starred_at: at, user: { login } })) : [];
    }
    if (path.includes("/forks?")) return path.endsWith("page=1") ? o.forks.map(([login, at]) => ({ created_at: at, owner: { login } })) : [];
    throw new Error(`unexpected ${path}`);
  };
  return { get, calls };
}

test("a snapshot keeps the days GitHub has dropped and only raises a day's numbers", () => {
  const first = snapshotAdoption(REPO, undefined, github({
    stars: [["ann", "2026-11-16T16:35:43Z"]], forks: [],
    views: [["2026-11-26", 48, 31], ["2026-11-27", 10, 5]], clones: [["2026-11-26", 28, 24]],
  }).get, new Date("2026-11-27T10:00:00Z"));
  assert.deepEqual(first.days["2026-11-27"], { views: 10, visitors: 5, clones: 0, cloners: 0 });

  // Two weeks on: Nov 26 has left GitHub's window, Nov 27 finished higher than the partial day seen before.
  const later = snapshotAdoption(REPO, first, github({
    stars: [["ann", "2026-11-16T16:35:43Z"], ["bo", "2026-12-10T11:52:36Z"]], forks: [["cy", "2026-12-11T09:45:38Z"]],
    views: [["2026-11-27", 38, 25], ["2026-12-10", 52, 29]], clones: [["2026-12-10", 33, 25]],
  }).get, new Date("2026-12-11T12:00:00Z"));
  assert.deepEqual(later.days["2026-11-26"], { views: 48, visitors: 31, clones: 28, cloners: 24 }, "the dropped day is still there");
  assert.deepEqual(later.days["2026-11-27"], { views: 38, visitors: 25, clones: 0, cloners: 0 });
  assert.deepEqual(later.history, [{ day: "2026-11-27", stars: 1, forks: 0 }, { day: "2026-12-11", stars: 2, forks: 1 }]);
  assert.deepEqual(later.window, { views: 99, visitors: 40, clones: 50, cloners: 30 });

  // A second run the same day replaces that day's history row instead of adding one.
  const again = snapshotAdoption(REPO, later, github({ stars: [["ann", "2026-11-16T16:35:43Z"]], forks: [], views: [], clones: [] }).get, new Date("2026-12-11T20:00:00Z"));
  assert.equal(again.history.length, 2);
  assert.throws(() => snapshotAdoption("not a repo", undefined, () => ({})), /owner\/name/);

  saveAdoption(later);
  assert.deepEqual(readAdoption(), later);
  assert.equal(readAdoption(join(home, "missing.json")), undefined);
});

test("the summary names who starred and forked since the last digest", () => {
  const store = readAdoption()!;
  const s = summarizeAdoption(store, "2026-12-10T00:00:00Z", new Date("2026-12-11T12:30:00Z"));
  assert.deepEqual(s.newStars, ["bo"]);
  assert.deepEqual(s.newForks, ["cy"]);
  assert.deepEqual(s.lastDay, { day: "2026-12-10", views: 52, visitors: 29, clones: 33, cloners: 25 });
  assert.deepEqual(s.topReferrer, { referrer: "chatgpt.com", visitors: 58 });
  assert.equal(s.stale, false);
  const l = adoptionLine(s);
  assert.equal(l.lead, "2 stars (+1) and 1 fork (+1) on octo/tool.");
  assert.match(l.rest, /New star from bo\. New fork by cy\./);
  assert.match(l.rest, /40 visitors \(99 views\) and 30 unique cloners/);
  assert.match(l.rest, /Top referrer: chatgpt\.com \(58 visitors\)/);

  const quiet = summarizeAdoption(store, "2026-12-11T12:00:00Z", new Date("2026-12-14T12:00:00Z"));
  assert.deepEqual([quiet.newStars, quiet.newForks, quiet.stale], [[], [], true]);
  assert.equal(adoptionLine(quiet).lead, "2 stars and 1 fork on octo/tool.");
  assert.match(adoptionLine(quiet).rest, /Snapshot from Dec 11/);
});

test("the digest shows an Adoption section only when a snapshot exists, and never fetches", () => {
  db.getDb();
  const withIt = buildDigest({ since: "2026-12-10T00:00:00Z", now: new Date("2026-12-11T12:30:00Z") });
  assert.equal(withIt.adoption?.stars, 2);
  assert.match(digestText(withIt), /ADOPTION\n- 2 stars \(\+1\) and 1 fork \(\+1\) on octo\/tool\./);
  assert.match(digestHtml(withIt), /Adoption<\/div>.*https:\/\/github\.com\/octo\/tool\/graphs\/traffic/s);
  rmSync(adoptionPath());
  const without = buildDigest({ since: "2026-12-10T00:00:00Z", now: new Date("2026-12-11T12:30:00Z") });
  assert.equal(without.adoption, undefined);
  assert.doesNotMatch(digestText(without), /ADOPTION/);
});
