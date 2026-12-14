import { test } from "node:test";
import assert from "node:assert/strict";
import "./offline.js";
import { postingAge } from "../src/age.js";
import { relevanceWeight } from "../src/search.js";

const NOW = Date.parse("2026-12-08T12:00:00Z");
const ago = (days: number) => new Date(NOW - days * 86400e3).toISOString();

test("postingAge: one 60-day rule from the posted date, else the first-seen date", () => {
  assert.deepEqual(postingAge({ postedAt: ago(10), firstSeen: ago(200) }, NOW), { days: 10, stale: false });
  assert.deepEqual(postingAge({ postedAt: ago(70) }, NOW), { days: 70, stale: true, note: "Posted 2 months ago, may be closed" });
  assert.deepEqual(postingAge({ firstSeen: ago(95) }, NOW), { days: 95, stale: true, note: "First seen 3 months ago, may be closed" },
    "a board with no posted date is aged from when OpenApply first saw it");
  assert.equal(postingAge({ postedAt: ago(60) }, NOW).stale, false, "60 days is the edge, not past it");
  assert.deepEqual(postingAge({ postedAt: ago(5), open: false }, NOW), { days: 5, stale: true, note: "No longer on the board" });
  assert.deepEqual(postingAge({ ats: "other", postedAt: ago(400) }, NOW), { days: 400, stale: false }, "imported history rows were never on a board");
  assert.deepEqual(postingAge({}, NOW), { stale: false });
});

test("Search sorts a posting lower once postingAge calls it stale, not at a separate 90 days", () => {
  const w = relevanceWeight({}, () => false, NOW)!;
  assert.equal(w("Engineer", ago(30)), 1);
  assert.equal(w("Engineer", ago(70)), 0.9);
  assert.equal(relevanceWeight({ postedWithinDays: 365 }, () => false, NOW)!("Engineer", ago(70)), 1, "a Posted within filter turns it off");
});
