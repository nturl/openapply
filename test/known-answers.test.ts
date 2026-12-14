import { test } from "node:test";
import assert from "node:assert/strict";
import { knownAnswer, officeFor } from "../src/tailor.js";

const nyc = { location: "New York, NY", remote: false };
const sf = { location: "San Francisco, CA", remote: false };
const home = "Brooklyn, NY";

test("office comes from the question first, else the posting", () => {
  assert.deepEqual(officeFor(sf, "Can you work from our NYC HQ 4-5 days a week?").places, ["New York"]);
  const posted = officeFor(nyc, "Are you able to come into the office four days per week?");
  assert.equal(posted.from, "posting");
  assert.deepEqual(posted.places, ["New York"]);
  assert.equal(officeFor({ location: "Remote - US", remote: true }, "Are you open to being onsite?").from, "none");
});

test("on-site asks in the user's metro are Yes, with where the office came from", () => {
  assert.equal(knownAnswer(sf, "Can you work from our NYC HQ 4-5 days a week?", home)?.answer, "Yes");
  const r = knownAnswer(nyc, "Are you able to come into the office four days per week?", home);
  assert.equal(r?.answer, "Yes");
  assert.match(r?.office ?? "", /posting: New York, NY/);
  assert.equal(knownAnswer(nyc, "I'm aware that this is a 100% on-site role and I'm fully comfortable with that.", home)?.answer, "Yes");
});

test("an office elsewhere or unknown is shown, never answered", () => {
  const r = knownAnswer(sf, "Are you open to being onsite?", home);
  assert.equal(r?.answer, undefined);
  assert.match(r?.office ?? "", /San Francisco/);
  assert.equal(knownAnswer({ location: "", remote: false }, "Are you open to being onsite?", home)?.answer, undefined);
});

test("relocation, pay and authorization are left to the user; where-based gets the place", () => {
  assert.equal(knownAnswer(nyc, "Are you willing to relocate to New York?", home), undefined);
  assert.equal(knownAnswer(nyc, "Are you authorized to work in the office country?", home), undefined);
  assert.equal(knownAnswer(nyc, "Where are you currently based?", home)?.answer, home);
  assert.equal(knownAnswer(nyc, "Why do you want to work here?", home), undefined);
});
