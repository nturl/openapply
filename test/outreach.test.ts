import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.OPENAPPLY_HOME = mkdtempSync(join(tmpdir(), "oa-outreach-"));
const db = await import("../src/db.js");
const o = await import("../src/outreach.js");
const { saveProfile } = await import("../src/profile.js");

const JOB = "greenhouse:acme:1";
db.upsertJobs([{
  id: JOB, ats: "greenhouse", boardSlug: "acme", company: "Acme", title: "Product Manager",
  location: "New York", remote: false, description: "d", url: "https://x/1", applyUrl: "https://x/1",
}]);
const backdate = (id: number, days: number) =>
  db.getDb().prepare("UPDATE outreach SET last_touch_at = ? WHERE id = ?")
    .run(new Date(Date.now() - days * 86400e3).toISOString(), id);

test("log, list, update with events", () => {
  const a = o.logOutreach({ company: "Acme", jobId: JOB, person: "Dana", role: "recruiter", channel: "email", contact: "dana@acme.test", message: "hi" });
  assert.equal(a.status, "sent");
  assert.equal(a.followUps, 0);
  o.logOutreach({ company: "Other", person: "Sam", channel: "x" });
  assert.equal(o.listOutreach({ company: "acme" }).length, 1);
  assert.equal(o.listOutreach({ jobId: JOB })[0].person, "Dana");
  const r = o.updateOutreach(a.id, { status: "replied", notes: "booked" });
  assert.equal(r.status, "replied");
  assert.equal(r.notes, "booked");
  assert.equal(o.listOutreach({ status: "replied" }).length, 1);
  const kinds = db.listEvents(JOB).map(e => e.kind);
  assert.equal(kinds.filter(k => k === "outreach").length, 2);
  assert.throws(() => o.updateOutreach(9999, {}));
});

test("dueFollowUps: stale only, increments, auto no_reply", () => {
  const a = o.logOutreach({ company: "Due", person: "A", channel: "email" });
  const fresh = o.logOutreach({ company: "Due", person: "B", channel: "email" });
  backdate(a.id, 8);
  let due = o.dueFollowUps();
  assert.deepEqual(due.map(d => d.id), [a.id]);
  assert.ok(due[0].daysSinceTouch >= 8);
  assert.ok(due[0].suggestion.length > 20);
  assert.ok(!due.some(d => d.id === fresh.id));

  for (let i = 0; i < 3; i++) { o.updateOutreach(a.id, { followedUp: true }); backdate(a.id, 8); }
  assert.equal(o.listOutreach({ company: "Due" }).find(x => x.id === a.id)!.followUps, 3);
  due = o.dueFollowUps();
  assert.ok(!due.some(d => d.id === a.id));
  assert.equal(o.listOutreach({ company: "Due" }).find(x => x.id === a.id)!.status, "no_reply");
});

test("outreachBrief: rules, history, voice, no invented people", () => {
  let b = o.outreachBrief("Acme", JOB);
  assert.equal(b.job?.title, "Product Manager");
  assert.ok(b.history.length >= 1);
  assert.equal(b.existingContacts[0].person, "Dana");
  assert.ok(b.channels[0].includes("In person"));
  assert.ok(b.rules.some(r => r.includes("120 words")));
  assert.ok(b.rules.some(r => r.includes("voice samples")));
  assert.ok(!JSON.stringify(b).includes("—"));
  saveProfile({ firstName: "A", lastName: "B", email: "a@b.c", voiceSamples: ["hey, saw your launch, loved it"] });
  b = o.outreachBrief("Nobody");
  assert.ok(b.rules.some(r => r.includes("saw your launch")));
  assert.equal(b.existingContacts.length, 0);
});

test("a LinkedIn draft is a connection note: 300 characters max, other channels are not capped", () => {
  const long = "x".repeat(301);
  assert.throws(() => o.draftOutreach({ company: "Acme", person: "Lee", channel: "LinkedIn InMail", message: long }), /300 characters max, this one is 301/);
  assert.equal(o.draftOutreach({ company: "Acme", person: "Lee", channel: "linkedin", message: "x".repeat(300) }).status, "draft");
  assert.equal(o.draftOutreach({ company: "Acme", person: "Lee", channel: "email", message: long }).status, "draft");
});

test("draft waits, then 'sent' starts the follow-up clock", () => {
  assert.throws(() => o.draftOutreach({ company: "Acme", person: "Lee", channel: "linkedin", message: " " }));
  const d = o.draftOutreach({ company: "Acme", jobId: JOB, person: "Lee", channel: "linkedin", message: "hello" });
  assert.equal(d.status, "draft");
  backdate(d.id, 30);
  const asDue = o.dueFollowUps().find(f => f.id === d.id);
  assert.equal(asDue?.kind, "send_or_close", "an old draft nags to be sent or closed, never as a follow-up");
  const s = o.updateOutreach(d.id, { status: "sent" });
  assert.equal(s.status, "sent");
  assert.ok(Date.now() - Date.parse(s.sentAt) < 5000, "sent_at is reset to the send time");
  assert.ok(!o.dueFollowUps().some(f => f.id === d.id), "fresh send is not due");
  const details = db.listEvents(JOB).map(e => e.detail);
  assert.ok(details.some(x => x?.startsWith("draft ready: linkedin to Lee")));
  assert.ok(details.includes("linkedin to Lee at Acme"));
});

test("dueFollowUps: an unsent draft nags after draftDays, first, and names its age", () => {
  const old = o.draftOutreach({ company: "Nag", person: "Old", channel: "email", message: "hi" });
  const young = o.draftOutreach({ company: "Nag", person: "Young", channel: "email", message: "hi" });
  const sent = o.logOutreach({ company: "Nag", person: "Sent", channel: "email" });
  backdate(old.id, 3); backdate(young.id, 1); backdate(sent.id, 9);
  const due = o.dueFollowUps().filter(d => d.company === "Nag");
  assert.deepEqual(due.map(d => d.id), [old.id, sent.id], "3-day draft in and first, 1-day draft out");
  assert.equal(due[0].kind, "send_or_close");
  assert.equal(due[0].daysSinceTouch, 3);
  assert.match(due[0].suggestion, /3 days/);
  assert.equal(due[1].kind, "follow_up");
  assert.ok(!o.dueFollowUps({ draftDays: 4 }).some(d => d.id === old.id), "draftDays moves the cutoff");
  for (const id of [old.id, young.id, sent.id]) o.updateOutreach(id, { status: "closed" });
});

test("dueFollowUps: a draft is never auto-closed, even past max follow-ups", () => {
  const d = o.draftOutreach({ company: "Keep", person: "K", channel: "email", message: "hi" });
  db.getDb().prepare("UPDATE outreach SET follow_ups = 4 WHERE id = ?").run(d.id);
  backdate(d.id, 30);
  const due = o.dueFollowUps({ maxFollowUps: 3 });
  assert.equal(due.find(x => x.id === d.id)?.kind, "send_or_close");
  assert.equal(o.listOutreach({ company: "Keep" })[0].status, "draft");
  o.updateOutreach(d.id, { status: "closed" });
});

test("a draft waits on submit while the application is pre-submit, then says send now", () => {
  const job = "greenhouse:wait:1";
  db.upsertJobs([{ id: job, ats: "greenhouse", boardSlug: "wait", company: "Wait", title: "PM",
    location: "NYC", remote: false, description: "d", url: "https://x/w", applyUrl: "https://x/w" }]);
  db.setApplication(job, { status: "drafted" });
  const d = o.draftOutreach({ company: "Wait", jobId: job, person: "W", channel: "email", message: "just applied" });
  backdate(d.id, 5);
  let row = o.dueFollowUps().find(x => x.id === d.id)!;
  assert.equal(row.applicationStatus, "drafted");
  assert.equal(row.waitingOn, "submit");
  assert.match(row.suggestion, /hold/i);
  assert.equal(o.listOutreach({ jobId: job })[0].applicationStatus, "drafted", "listOutreach carries the application status");

  db.setApplication(job, { status: "submitted" });
  row = o.dueFollowUps().find(x => x.id === d.id)!;
  assert.equal(row.applicationStatus, "submitted");
  assert.equal(row.waitingOn, undefined);
  assert.match(row.suggestion, /send now/i);
  o.updateOutreach(d.id, { status: "closed" });
});

test("listOutreach carries the linked application's submit time, so Ready to send can put the oldest application first", () => {
  const job = "greenhouse:when:1";
  db.upsertJobs([{ id: job, ats: "greenhouse", boardSlug: "when", company: "When", title: "PM",
    location: "NYC", remote: false, description: "d", url: "https://x/w", applyUrl: "https://x/w" }]);
  db.setApplication(job, { status: "drafted" });
  const d = o.draftOutreach({ company: "When", jobId: job, person: "W", channel: "email", message: "hello there" });
  assert.equal(o.listOutreach({ jobId: job })[0].applicationSubmittedAt, undefined, "not in yet");
  db.setApplication(job, { status: "submitted", submittedAt: "2026-11-20T15:00:00Z" });
  assert.equal(o.listOutreach({ jobId: job })[0].applicationSubmittedAt, "2026-11-20T15:00:00Z");
  o.updateOutreach(d.id, { status: "closed" });
});

test("a rejected application proposes closing its outreach and never closes it itself", () => {
  const job = "greenhouse:nope:1";
  db.upsertJobs([{ id: job, ats: "greenhouse", boardSlug: "nope", company: "Nope", title: "PM",
    location: "NYC", remote: false, description: "d", url: "https://x/n", applyUrl: "https://x/n" }]);
  db.setApplication(job, { status: "rejected" });
  const s = o.logOutreach({ company: "Nope", jobId: job, person: "N", channel: "email" });
  for (let i = 0; i < 3; i++) o.updateOutreach(s.id, { followedUp: true });
  backdate(s.id, 9);
  const d = o.draftOutreach({ company: "Nope", jobId: job, person: "M", channel: "email", message: "hi" });
  const due = o.dueFollowUps({ maxFollowUps: 3 }).filter(x => x.company === "Nope");
  assert.deepEqual(due.map(x => [x.id, x.kind]), [[s.id, "propose_close"], [d.id, "propose_close"]], "any age, oldest first");
  assert.equal(due[0].applicationStatus, "rejected");
  assert.match(due[0].suggestion, /rejected/);
  assert.deepEqual(o.listOutreach({ company: "Nope" }).map(x => x.status).sort(), ["draft", "sent"], "status unchanged");

  db.setApplication(job, { status: "withdrawn" });
  assert.ok(o.dueFollowUps().some(x => x.id === s.id && x.kind === "propose_close"));
});

test("a follow-up cannot be logged on an unsent draft", () => {
  const job = "greenhouse:guard:1";
  db.upsertJobs([{ id: job, ats: "greenhouse", boardSlug: "guard", company: "Guard", title: "PM",
    location: "NYC", remote: false, description: "d", url: "https://x/g", applyUrl: "https://x/g" }]);
  const d = o.draftOutreach({ company: "Guard", jobId: job, person: "G", channel: "email", message: "hi" });
  backdate(d.id, 5);
  const before = o.listOutreach({ jobId: job })[0];
  assert.throws(() => o.updateOutreach(d.id, { followedUp: true }), /Cannot follow up on an unsent draft/);
  const after = o.listOutreach({ jobId: job })[0];
  assert.equal(after.followUps, 0);
  assert.equal(after.lastTouchAt, before.lastTouchAt, "the nag clock is not reset");
  assert.ok(!db.listEvents(job).some(e => e.detail?.startsWith("follow-up")), "no follow-up event on the timeline");
  o.updateOutreach(d.id, { status: "sent" });
  assert.equal(o.updateOutreach(d.id, { followedUp: true }).followUps, 1, "once sent, follow-ups count");
  o.updateOutreach(d.id, { status: "closed" });
});

test("a draft whose application moved past submitted still says re-read before sending", () => {
  for (const status of ["interview", "offer", "ghosted"] as const) {
    const job = `greenhouse:past:${status}`;
    db.upsertJobs([{ id: job, ats: "greenhouse", boardSlug: "past", company: "Past", title: status,
      location: "NYC", remote: false, description: "d", url: "https://x/p", applyUrl: "https://x/p" }]);
    db.setApplication(job, { status });
    const d = o.draftOutreach({ company: "Past", jobId: job, person: "P", channel: "email", message: "just applied" });
    backdate(d.id, 4);
    const row = o.dueFollowUps().find(x => x.id === d.id)!;
    assert.equal(row.kind, "send_or_close", status);
    assert.equal(row.applicationStatus, status);
    assert.equal(row.waitingOn, undefined, status);
    assert.match(row.suggestion, /re-read/i, status);
    assert.match(row.suggestion, new RegExp(`application is ${status}`), status);
    o.updateOutreach(d.id, { status: "closed" });
  }
});

test("a row with no job id is never propose_close, even when its company had a rejected application", () => {
  const job = "greenhouse:gone:1";
  db.upsertJobs([{ id: job, ats: "greenhouse", boardSlug: "gone", company: "Gone", title: "PM",
    location: "NYC", remote: false, description: "d", url: "https://x/z", applyUrl: "https://x/z" }]);
  db.setApplication(job, { status: "rejected" });
  const s = o.logOutreach({ company: "Gone", person: "Friend", channel: "email" });
  const d = o.draftOutreach({ company: "Gone", person: "Other", channel: "email", message: "hi" });
  backdate(s.id, 9); backdate(d.id, 3);
  const due = o.dueFollowUps().filter(x => x.company === "Gone");
  assert.deepEqual(due.map(x => [x.id, x.kind]).sort(), [[s.id, "follow_up"], [d.id, "send_or_close"]].sort());
  for (const x of due) assert.equal(x.applicationStatus, undefined);
  assert.ok(o.listOutreach({ company: "Gone" }).every(x => x.applicationStatus === undefined));
  for (const id of [s.id, d.id]) o.updateOutreach(id, { status: "closed" });
});

// ---- editing a draft's message (update_outreach message, 2026-11-02) ----

test("editing a draft: new text saved, voice check rerun, event recorded, still a draft, age kept", () => {
  const d = o.draftOutreach({ company: "Acme", jobId: JOB, person: "Edie", channel: "email", message: "Hi Edie, I saw Acme ship X." });
  assert.deepEqual(d.warnings, [], "a plain draft has no voice notes");
  backdate(d.id, 3);
  const before = o.listOutreach({ company: "Acme" }).find(x => x.id === d.id)!;
  const r = o.updateOutreach(d.id, { message: "Hi Edie, I am passionate about Acme and want to leverage my work." });
  assert.equal(r.message, "Hi Edie, I am passionate about Acme and want to leverage my work.");
  assert.equal(r.status, "draft");
  assert.equal(r.sentAt, before.sentAt);
  assert.equal(r.lastTouchAt, before.lastTouchAt, "an edit is not a touch: the unsent age stays");
  assert.ok(r.warnings?.some(w => /passionate about/.test(w)), "voice check reruns on the new text");
  assert.ok(r.warnings?.some(w => /leverage/.test(w)));
  assert.equal(o.listOutreach({ company: "Acme" }).find(x => x.id === d.id)!.message, r.message, "list shows the edited text");
  assert.equal(o.dueFollowUps().find(x => x.id === d.id)?.message, r.message, "the send_or_close row carries the edited text");
  const ev = db.listEvents(JOB).filter(e => e.kind === "outreach").map(e => e.detail ?? "");
  assert.ok(ev.some(x => /draft edited/.test(x) && x.includes("Edie")), `edit event recorded: ${ev.join(" | ")}`);

  // edit and send in one call: the edited text is what went out
  const s = o.updateOutreach(d.id, { message: "Hi Edie, one more try.", status: "sent" });
  assert.equal(s.status, "sent");
  assert.equal(s.message, "Hi Edie, one more try.");
  o.updateOutreach(d.id, { status: "closed" });
});

test("editing a draft keeps the draft rules: text required, LinkedIn note limit", () => {
  const d = o.draftOutreach({ company: "Acme", person: "Lin", channel: "LinkedIn", message: "Hi Lin. Would love to connect." });
  assert.throws(() => o.updateOutreach(d.id, { message: "   " }), /needs the message text/);
  assert.throws(() => o.updateOutreach(d.id, { message: "x".repeat(301) }), /300 characters/);
  assert.equal(o.listOutreach({ company: "Acme" }).find(x => x.id === d.id)!.message, "Hi Lin. Would love to connect.", "a refused edit changes nothing");
  o.updateOutreach(d.id, { status: "closed" });
});

test("a sent message is the record: editing it is refused and nothing changes", () => {
  const s = o.logOutreach({ company: "Acme", jobId: JOB, person: "Sent Sam", channel: "email", message: "what went out" });
  const events = db.listEvents(JOB).length;
  assert.throws(() => o.updateOutreach(s.id, { message: "rewritten" }), /already sent|only a draft/i);
  assert.throws(() => o.updateOutreach(s.id, { message: "rewritten", status: "replied", notes: "n" }), /already sent|only a draft/i);
  const after = o.listOutreach({ company: "Acme" }).find(x => x.id === s.id)!;
  assert.equal(after.message, "what went out");
  assert.equal(after.status, "sent", "a refused call writes nothing, not even the status");
  assert.equal(after.notes, undefined);
  assert.equal(db.listEvents(JOB).length, events, "no event for a refused edit");

  // a draft that went out is sent too, and a closed draft is not a draft any more
  const d = o.draftOutreach({ company: "Acme", person: "Later", channel: "email", message: "v1" });
  o.updateOutreach(d.id, { status: "sent" });
  assert.throws(() => o.updateOutreach(d.id, { message: "v2" }), /already sent|only a draft/i);
  const c = o.draftOutreach({ company: "Acme", person: "Closed", channel: "email", message: "v1" });
  o.updateOutreach(c.id, { status: "closed" });
  assert.throws(() => o.updateOutreach(c.id, { message: "v2" }), /only a draft/i);
  for (const id of [s.id, d.id]) o.updateOutreach(id, { status: "closed" });
});

test("status only takes known values and never goes back to draft, so a sent message cannot be reopened and rewritten", () => {
  const s = o.logOutreach({ company: "Acme", jobId: JOB, person: "Reopen", channel: "email", message: "what went out" });
  assert.throws(() => o.updateOutreach(s.id, { status: "draft" }), /^Error: Cannot edit outreach \d+ .*back to a draft/);
  assert.throws(() => o.updateOutreach(s.id, { message: "rewritten" }), /already sent/, "still sent, so the text is still the record");
  let after = o.listOutreach({ company: "Acme" }).find(x => x.id === s.id)!;
  assert.equal(after.status, "sent");
  assert.equal(after.message, "what went out");

  // an unknown status is refused before any write, even with a message edit in the same call
  const d = o.draftOutreach({ company: "Acme", jobId: JOB, person: "Bogus", channel: "email", message: "v1" });
  const events = db.listEvents(JOB).length;
  assert.throws(() => o.updateOutreach(d.id, { message: "v2", status: "bogus" as any }), /^Error: Unknown status "bogus"/);
  after = o.listOutreach({ company: "Acme" }).find(x => x.id === d.id)!;
  assert.equal(after.status, "draft");
  assert.equal(after.message, "v1", "a refused call writes nothing");
  assert.equal(db.listEvents(JOB).length, events, "and records nothing");
  assert.equal(o.updateOutreach(d.id, { status: "draft" }).status, "draft", "draft to draft is a no-op, not an error");
  for (const id of [s.id, d.id]) o.updateOutreach(id, { status: "closed" });
});

test("a message that is not a string is refused as a draft-rule error, and the same text records no edit", () => {
  const d = o.draftOutreach({ company: "Acme", jobId: JOB, person: "Same", channel: "email", message: "Hi Same, I am passionate about Acme." });
  assert.throws(() => o.updateOutreach(d.id, { message: 5 as any }), /^Error: A draft needs the message text/);
  const events = db.listEvents(JOB).length;
  const r = o.updateOutreach(d.id, { message: "Hi Same, I am passionate about Acme." });
  assert.equal(r.message, "Hi Same, I am passionate about Acme.");
  assert.ok(r.warnings?.some(w => /passionate about/.test(w)), "the voice notes still come back");
  assert.equal(db.listEvents(JOB).length, events, "no 'draft edited' event when nothing changed");
  o.updateOutreach(d.id, { status: "closed" });
});

test("a thin LinkedIn note is flagged, a personal one that uses the room is not; the brief asks for a personal note", () => {
  const thin = o.draftOutreach({ company: "Acme", person: "Cam", channel: "linkedin", message: "Hi Cam, I'm applying for the Design Engineer role at Acme. Would love to connect.\n\nBest,\nSam" });
  assert.ok(JSON.stringify(thin).includes("Thin note"));
  const full = o.draftOutreach({ company: "Acme", person: "Dee", channel: "linkedin", message: "Hi Dee, your post on rebuilding Acme's onboarding around one question stuck with me. I rebuilt a signup flow the same way last year and cut the steps from nine to three. I'm applying for the Design Engineer role. Would love to connect.\n\nBest,\nSam" });
  assert.ok(!JSON.stringify(full).includes("Thin note"));
  assert.ok(!JSON.stringify(o.draftOutreach({ company: "Acme", person: "Eve", channel: "email", message: "Short note." })).includes("Thin note"));
  assert.match(o.outreachBrief("Acme").rules.join("\n"), /one specific thing about this person/);
});

test("outreachBrief names the sign-off: the preferred name, else the first name", () => {
  saveProfile({ firstName: "Robert", lastName: "T", email: "r@t.c" });
  let b = o.outreachBrief("Acme");
  assert.equal(b.signOff, "Robert");
  assert.ok(b.rules.some(r => r.includes('Sign an email "Robert"')), b.rules.join("\n"));
  saveProfile({ preferredName: "Jane" } as any);
  b = o.outreachBrief("Acme");
  assert.equal(b.signOff, "Jane");
  assert.ok(b.rules.some(r => r.includes('Sign an email "Jane"')));
  assert.ok(b.rules.some(r => r.includes("a DM or a text takes no sign-off")));
});

test("outreachBrief: names the user keeps out of prose come with what to say instead", () => {
  saveProfile({ avoidNamesInProse: [{ name: "Beta Labs", sayInstead: "a payments startup" }] } as any);
  assert.ok(o.outreachBrief("Acme").rules.some(r => r.includes("Beta Labs") && r.includes("a payments startup")));
  saveProfile({ avoidNamesInProse: [] } as any);
  assert.ok(!o.outreachBrief("Acme").rules.some(r => r.includes("Beta Labs")));
});

test("draft_outreach and update_outreach warn, naming the phrase to use, when a message names someone in avoidNamesInProse; the save still goes through", () => {
  saveProfile({ avoidNamesInProse: [{ name: "Beta Labs", sayInstead: "a payments startup" }] } as any);
  try {
    const d = o.draftOutreach({ company: "Acme", person: "Pat Lee", channel: "email", message: "Hi Pat, at Beta Labs I rebuilt the payout flow that your team now runs on. Open to a call?" });
    assert.ok(d.id && d.status === "draft", "saved");
    assert.ok(d.warnings.some(w => w.includes("Beta Labs") && w.includes('"a payments startup"')), d.warnings.join("\n"));
    const u = o.updateOutreach(d.id, { message: "Hi Pat, at beta labs I rebuilt payouts for 40 merchants. Open to a call?" });
    assert.match(u.message ?? "", /beta labs/);
    assert.ok(u.warnings?.some(w => w.includes("Beta Labs") && w.includes('"a payments startup"')), (u.warnings ?? []).join("\n"));
    const clean = o.updateOutreach(d.id, { message: "Hi Pat, at a payments startup I rebuilt payouts for 40 merchants. Open to a call?" });
    assert.ok(!clean.warnings?.some(w => w.includes("Beta Labs")));
  } finally { saveProfile({ avoidNamesInProse: [] } as any); }
});

test("Ready to send order: drafts inside the scoreboard's 48-hour person window come first, soonest-expiring first, then oldest application first", async () => {
  const sb = await import("../src/scoreboard.js");
  const { STRATEGY_DEFAULTS } = await import("../src/strategy.js");
  const cfg = { ...STRATEGY_DEFAULTS, ruleSince: "2026-01-01" };
  const now = new Date("2026-12-07T15:00:00Z");
  const row = (id: number, company: string, jobId: string | undefined, submittedAt?: string) =>
    ({ id, company, jobId, person: `P${id}`, channel: "linkedin", status: "draft", followUps: 0, sentAt: "2026-10-20T15:00:00Z", lastTouchAt: "2026-10-20T15:00:00Z",
      ...(submittedAt ? { applicationStatus: "submitted", applicationSubmittedAt: submittedAt } : {}) }) as any;
  const drafts = [
    row(1, "Old", "j-old", "2026-10-20T15:00:00Z"),        // waited weeks: the old first card
    row(2, "Later", "j-later", "2026-12-07T10:00:00Z"),    // submitted 5h ago: 43h left
    row(3, "Soon", "j-soon", "2026-12-06T00:00:00Z"),      // submitted 39h ago: 9h left
    row(4, "Mid", "j-mid", "2026-11-01T15:00:00Z"),
    row(5, "Nolink", undefined),
  ];
  const apps = drafts.filter((d: any) => d.jobId).map((d: any) => ({ jobId: d.jobId, company: d.company, title: "T", status: "submitted", submittedAt: d.applicationSubmittedAt }));
  const flags = sb.computeScoreboard({ applications: apps, outreach: drafts, events: [], followUps: [] }, cfg, now).personFlags;
  const marked = o.withPersonWindows(drafts, flags);
  assert.deepEqual(marked.map(r => r.windowHoursLeft), [undefined, 43, 9, undefined, undefined]);
  assert.deepEqual([...marked].sort(o.readyToSendOrder).map(r => r.id), [3, 2, 1, 4, 5]);
});

test("a draft that says it is applying, after the application went in, is flagged in the row and the suggestion; the text is kept", () => {
  const job = "greenhouse:said:1";
  db.upsertJobs([{ id: job, ats: "greenhouse", boardSlug: "said", company: "Said", title: "PM",
    location: "NYC", remote: false, description: "d", url: "https://x/s", applyUrl: "https://x/s" }]);
  db.setApplication(job, { status: "drafted" });
  const msgs = ["Hi, I'm applying for the Product Design Engineer role.", "I am applying this week.", "I'm about to apply.", "Planning to apply soon."];
  const ds = msgs.map((message, i) => o.draftOutreach({ company: "Said", jobId: job, person: `P${i}`, channel: "email", message }));
  const plain = o.draftOutreach({ company: "Said", jobId: job, person: "Q", channel: "email", message: "I applied yesterday." });
  for (const d of [...ds, plain]) backdate(d.id, 34);
  const flagged = () => o.listOutreach({ jobId: job }).filter(x => x.saysApplying).map(x => x.person).sort();
  assert.deepEqual(flagged(), [], "before the application goes in, applying is still true");
  db.setApplication(job, { status: "submitted" });
  assert.deepEqual(flagged(), ["P0", "P1", "P2", "P3"]);
  const row = o.dueFollowUps().find(x => x.id === ds[0].id)!;
  assert.match(row.suggestion, /Says 'applying': you already applied/);
  assert.equal(o.listOutreach({ jobId: job }).find(x => x.id === ds[0].id)!.message, msgs[0], "the user's text is not rewritten");
  assert.doesNotMatch(o.dueFollowUps().find(x => x.id === plain.id)!.suggestion, /Says 'applying'/);
  for (const d of [...ds, plain]) o.updateOutreach(d.id, { status: "closed" });
});

test("contact can be saved or corrected on a sent row without touching its status, message or clock", () => {
  const a = o.logOutreach({ company: "Acme", person: "Lee", channel: "linkedin", message: "hello" });
  const before = o.getOutreach(a.id)!;
  const u = o.updateOutreach(a.id, { contact: "  https://www.linkedin.com/in/lee/ " });
  assert.equal(u.contact, "https://www.linkedin.com/in/lee/");
  assert.equal(u.status, "sent");
  assert.equal(u.message, "hello");
  assert.equal(u.lastTouchAt, before.lastTouchAt);
  assert.equal(o.updateOutreach(a.id, { notes: "n" }).contact, "https://www.linkedin.com/in/lee/", "other edits keep the contact");
  assert.equal(o.updateOutreach(a.id, { contact: "" }).contact, undefined, "an empty string clears it");
});

test("nudge sequence: day 4, a week later, ten days later, then close", () => {
  const s = o.logOutreach({ company: "Seq", person: "Q", channel: "linkedin", message: "hi" });
  let row = o.listOutreach({ company: "Seq" })[0];
  assert.equal(row.next?.step, 1);
  assert.equal(Math.round((Date.parse(row.next!.dueAt) - Date.parse(row.lastTouchAt)) / 86400e3), 4);
  backdate(s.id, 3);
  assert.ok(!o.dueFollowUps({ readOnly: true }).some(x => x.id === s.id), "not due on day 3");
  backdate(s.id, 4);
  const due = o.dueFollowUps({ readOnly: true }).find(x => x.id === s.id)!;
  assert.equal(due.kind, "follow_up");
  assert.match(due.suggestion, /Nudge 1/);
  assert.match(due.suggestion, /InMail/, "a LinkedIn nudge says what to do while the request is pending");

  // a drafted nudge waits on the row; logging the follow-up moves it to nudgesSent
  const w = o.updateOutreach(s.id, { nudge: "Hi Q, thanks for connecting. 15 min to pick your brain?\n\nNoel" });
  assert.ok(Array.isArray(w.warnings));
  assert.match(o.getOutreach(s.id)!.nudge!, /thanks for connecting/);
  o.updateOutreach(s.id, { followedUp: true });
  row = o.listOutreach({ company: "Seq" })[0];
  assert.equal(row.nudge, undefined);
  assert.equal(row.nudgesSent?.length, 1);
  assert.match(row.nudgesSent![0].text!, /thanks for connecting/);
  assert.equal(row.next?.step, 2);
  backdate(s.id, 6);
  assert.ok(!o.dueFollowUps({ readOnly: true }).some(x => x.id === s.id), "nudge 2 waits a week");
  backdate(s.id, 7);
  assert.ok(o.dueFollowUps({ readOnly: true }).some(x => x.id === s.id && x.kind === "follow_up"));
  o.updateOutreach(s.id, { followedUp: true });
  backdate(s.id, 9);
  assert.ok(!o.dueFollowUps({ readOnly: true }).some(x => x.id === s.id), "the final nudge waits ten days");
  backdate(s.id, 10);
  assert.match(o.dueFollowUps({ readOnly: true }).find(x => x.id === s.id)!.suggestion, /Final nudge/);
  o.updateOutreach(s.id, { followedUp: true });
  assert.equal(o.listOutreach({ company: "Seq" })[0].next?.step, "close");
  backdate(s.id, 7);
  assert.equal(o.dueFollowUps({ readOnly: true }).find(x => x.id === s.id)?.kind, "propose_no_reply");
  o.updateOutreach(s.id, { status: "closed" });
});

test("a nudge can only be drafted on a sent row", () => {
  const d = o.draftOutreach({ company: "NoNudge", person: "N", channel: "email", message: "hi" });
  assert.throws(() => o.updateOutreach(d.id, { nudge: "hello again" }), /Nudges follow a sent message/);
  const s = o.logOutreach({ company: "NoNudge", person: "M", channel: "linkedin", message: "hi" });
  const r = o.updateOutreach(s.id, { nudge: "x".repeat(280) });
  assert.ok(r.warnings!.some(w => /Long for LinkedIn/.test(w)));
  o.updateOutreach(s.id, { nudge: "" });
  assert.equal(o.getOutreach(s.id)!.nudge, undefined);
  for (const id of [d.id, s.id]) o.updateOutreach(id, { status: "closed" });
});

test("accepted: a LinkedIn request they accepted without replying stays in the nudge sequence, and the nudge reads as a message to a connection", () => {
  const s = o.logOutreach({ company: "Conn", jobId: JOB, person: "Cullen", channel: "linkedin", message: "hi" });
  backdate(s.id, 4);
  const pending = o.dueFollowUps({ readOnly: true }).find(x => x.id === s.id)!;
  assert.match(pending.suggestion, /still pending/);
  assert.doesNotMatch(pending.suggestion, /thank them for connecting/i);
  // a thank-you for connecting on a request still marked pending is flagged, never blocked
  const w = o.updateOutreach(s.id, { nudge: "Hi Cullen, thanks for connecting! 15 min to chat?\n\nNoel" });
  assert.ok(w.warnings!.some(x => /not marked accepted/.test(x)));

  const touch = o.getOutreach(s.id)!.lastTouchAt;
  const a = o.updateOutreach(s.id, { status: "accepted" });
  assert.equal(a.status, "accepted");
  assert.ok(a.lastTouchAt > touch, "accepting restarts the nudge clock from the acceptance");
  assert.match(a.nudge!, /thanks for connecting/, "the drafted nudge is kept");
  assert.ok(db.listEvents(JOB).some(e => e.detail?.includes("Cullen at Conn: accepted")));
  assert.equal(o.listOutreach({ company: "Conn" })[0].next?.step, 1);
  assert.ok(!o.updateOutreach(s.id, { nudge: "Hi Cullen, thanks for connecting! 15 min?" }).warnings!.some(x => /not marked accepted/.test(x)));

  const due = o.dueFollowUps({ readOnly: true }).find(x => x.id === s.id)!;
  assert.equal(due.kind, "follow_up");
  assert.match(due.suggestion, /^Reply to Cullen at Conn now: they just accepted\. Thank them for connecting/);
  assert.match(due.suggestion, /LinkedIn message/);
  o.updateOutreach(s.id, { followedUp: true });
  assert.equal(o.getOutreach(s.id)!.status, "accepted", "a nudge sent keeps it accepted");
  assert.equal(o.listOutreach({ company: "Conn" })[0].next?.step, 2);
  for (let i = 0; i < 2; i++) o.updateOutreach(s.id, { followedUp: true });
  backdate(s.id, 8);
  o.dueFollowUps();
  assert.equal(o.getOutreach(s.id)!.status, "no_reply", "quiet after every nudge closes like a sent row");
});

test("a quick accept wants a reply now: the first nudge is due the moment they accept, then the sequence runs from the acceptance", () => {
  const s = o.logOutreach({ company: "Quick", person: "Isaac", channel: "linkedin", message: "hi" });
  assert.equal(o.dueFollowUps({ readOnly: true }).find(x => x.id === s.id), undefined, "a fresh request is not due");
  o.updateOutreach(s.id, { status: "accepted" });
  const row = o.listOutreach({ company: "Quick" })[0];
  assert.equal(row.next?.step, 1);
  assert.ok(Date.parse(row.next!.dueAt) <= Date.now(), "due now, not in four days");
  const due = o.dueFollowUps({ readOnly: true }).find(x => x.id === s.id)!;
  assert.equal(due.kind, "follow_up");
  assert.match(due.suggestion, /^Reply to Isaac at Quick now/);
  o.updateOutreach(s.id, { followedUp: true });
  const after = o.listOutreach({ company: "Quick" })[0];
  assert.equal(after.next?.step, 2);
  assert.equal(Math.round((Date.parse(after.next!.dueAt) - Date.parse(after.lastTouchAt)) / 86400000), 7, "nudge 2 a week after the reply");
  o.updateOutreach(s.id, { status: "closed" });
});

test("accepted only follows sent: a draft or a reply cannot be marked accepted", () => {
  const d = o.draftOutreach({ company: "Conn2", person: "D", channel: "linkedin", message: "hi there" });
  assert.throws(() => o.updateOutreach(d.id, { status: "accepted" }), /never sent/);
  const r = o.logOutreach({ company: "Conn2", person: "R", channel: "linkedin", message: "hi" });
  o.updateOutreach(r.id, { status: "accepted" });
  assert.equal(o.updateOutreach(r.id, { status: "replied" }).status, "replied", "accepted moves on to replied");
  assert.throws(() => o.updateOutreach(r.id, { status: "accepted" }), /already replied/);
  for (const id of [d.id, r.id]) o.updateOutreach(id, { status: "closed" });
});

test("backupsFromNotes: reads the people the notes name, never a placeholder", () => {
  assert.deepEqual(o.backupsFromNotes("Why him: runs GTM. Backup: Sai Vivek, Chief Customer Officer (linkedin.com/in/sai-vivek). Prior app 08-23."),
    [{ name: "Sai Vivek", title: "Chief Customer Officer", url: "https://www.linkedin.com/in/sai-vivek" }]);
  assert.deepEqual(o.backupsFromNotes("Backups: Ana Del (Solutions Engineer, NYC, linkedin.com/in/ana), Craig Ris (Head of Growth, https://www.linkedin.com/in/craig). Context."),
    [{ name: "Ana Del", title: "Solutions Engineer, NYC", url: "https://www.linkedin.com/in/ana" }, { name: "Craig Ris", title: "Head of Growth", url: "https://www.linkedin.com/in/craig" }]);
  assert.deepEqual(o.backupsFromNotes("Backup at EliseAI: Sam K., Solutions Engineer, Columbia (linkedin.com/in/sam-k-00)."),
    [{ name: "Sam K.", title: "Solutions Engineer, Columbia", url: "https://www.linkedin.com/in/sam-k-00" }]);
  assert.deepEqual(o.backupsFromNotes("Cold alt: Alana Tang. Unsent."), [{ name: "Alana Tang" }]);
  assert.deepEqual(o.backupsFromNotes("Backup: a Sierra Business Recruiter (no name found)."), []);
  assert.deepEqual(o.backupsFromNotes(undefined), []);
});

test("a LinkedIn request still pending when its nudge is due suggests trying a backup at the company; accepted or email rows do not", () => {
  const notes = "Backup: Floyd Prince, Senior Corporate Recruiter (linkedin.com/in/floyd-prince).";
  const s = o.logOutreach({ company: "Pend", person: "Matt", channel: "linkedin", message: "hi", notes });
  const e = o.logOutreach({ company: "Pend", person: "Eve", channel: "email", message: "hi", notes });
  let row = o.listOutreach({ company: "Pend" }).find(x => x.id === s.id)!;
  assert.equal(row.notAccepted, undefined, "not before the nudge is due");
  assert.equal(row.backups?.[0].name, "Floyd Prince");
  for (const id of [s.id, e.id]) backdate(id, 5);
  const due = o.dueFollowUps({ readOnly: true });
  const d = due.find(x => x.id === s.id)!;
  assert.equal(d.notAccepted, true);
  assert.match(d.suggestion, /^Not accepted after 5 days: try someone else at Pend as well\. Backup from your notes: Floyd Prince \(Senior Corporate Recruiter\)/);
  assert.match(d.suggestion, /Nudge 1/, "the nudge advice still follows");
  assert.equal(o.listOutreach({ company: "Pend" }).find(x => x.id === s.id)!.notAccepted, true);
  const em = due.find(x => x.id === e.id)!;
  assert.equal(em.notAccepted, undefined);
  assert.doesNotMatch(em.suggestion, /Not accepted/);
  o.updateOutreach(s.id, { status: "accepted" });
  const acc = o.dueFollowUps({ readOnly: true }).find(x => x.id === s.id)!;
  assert.equal(acc.notAccepted, undefined);
  assert.equal(acc.backups, undefined);
  const none = o.logOutreach({ company: "Pend2", person: "Zed", channel: "linkedin", message: "hi" });
  backdate(none.id, 5);
  assert.match(o.dueFollowUps({ readOnly: true }).find(x => x.id === none.id)!.suggestion, /No backup named in the notes: find one/);
  for (const id of [s.id, e.id, none.id]) o.updateOutreach(id, { status: "closed" });
});

test("applyConnections: sent LinkedIn requests in the connections list move to accepted, once, forward only", () => {
  const s = o.logOutreach({ company: "ConnA", person: "Sam Rosenblum", channel: "LinkedIn", message: "hi", notes: "old note" });
  const r = o.logOutreach({ company: "ConnA", person: "Harveen Kaur", channel: "linkedin", message: "hi" });
  const e = o.logOutreach({ company: "ConnA", person: "Ella Mail", channel: "email", message: "hi" });
  const d = o.draftOutreach({ company: "ConnA", person: "Dee Draft", channel: "linkedin", message: "hello there" });
  o.updateOutreach(r.id, { status: "replied" });
  const twin1 = o.logOutreach({ company: "TwinA", person: "Alex Same", channel: "linkedin", message: "hi" });
  const twin2 = o.logOutreach({ company: "TwinB", person: "Alex Same", channel: "linkedin", message: "hi" });
  const list = [
    { name: "Sam Rosenblum", connectedOn: "December 11, 2026" }, { name: "Harveen Kaur, MD" }, { name: "Ella Mail" },
    { name: "Dee Draft" }, { name: "Alex Same" }, { name: "Willie Sturgis III" },
  ];
  const dry = o.applyConnections(list, { dryRun: true });
  assert.deepEqual(dry.accepted.map(x => x.id), [s.id]);
  assert.equal(o.getOutreach(s.id)!.status, "sent", "dry run writes nothing");
  const rep = o.applyConnections(list);
  assert.deepEqual(rep.accepted, [{ id: s.id, person: "Sam Rosenblum", company: "ConnA", connectedOn: "December 11, 2026" }]);
  assert.deepEqual(rep.already.map(x => [x.id, x.status]), [[r.id, "replied"]], "a reply is past accepted, and matches through ', MD'");
  assert.deepEqual(rep.ambiguous.map(x => x.rows.map(y => y.id)), [[twin1.id, twin2.id]]);
  assert.equal(rep.unmatched, 2, "the email row and the stranger");
  const after = o.getOutreach(s.id)!;
  assert.equal(after.status, "accepted");
  assert.match(after.notes!, /^old note\n\d{4}-\d{2}-\d{2}: connected on LinkedIn \(December 11, 2026\), no reply yet\.$/);
  assert.equal(o.getOutreach(d.id)!.status, "draft");
  assert.equal(o.getOutreach(e.id)!.status, "sent");
  const again = o.applyConnections(list);
  assert.equal(again.accepted.length, 0, "re-running changes nothing");
  assert.ok(again.already.some(x => x.id === s.id && x.status === "accepted"));
  assert.equal(o.getOutreach(s.id)!.notes!.match(/connected on LinkedIn/g)!.length, 1);
  for (const id of [s.id, r.id, e.id, d.id, twin1.id, twin2.id]) o.updateOutreach(id, { status: "closed" });
});

test("voice.md: the brief carries the guide, and a saved draft is checked against its never list", async () => {
  const { writeFileSync, rmSync } = await import("node:fs");
  const file = join(process.env.OPENAPPLY_HOME!, "voice.md");
  assert.equal(o.outreachBrief("Acme").voiceGuide, undefined);
  writeFileSync(file, "# How I write\nShort. Ask first.\n\n## Never\n- Outreach: \"acquired by Initrode\"\n");
  try {
    const b = o.outreachBrief("Acme");
    assert.match(b.voiceGuide ?? "", /Ask first/);
    assert.ok(b.rules.some(r => r.startsWith("voiceGuide is how the user writes")));
    const d = o.draftOutreach({ company: "Acme", person: "Kit", channel: "email", message: "Hi Kit — I started at Globex (acquired by Initrode). Could we talk for 15 minutes?" });
    assert.ok(d.warnings.some(w => w.includes('"acquired by Initrode" is on your never list')), d.warnings.join("\n"));
    assert.ok(d.warnings.some(w => w.includes("dash in the message")));
    const fixed = o.updateOutreach(d.id, { message: "Hi Kit, I built the billing checks at Globex. Could we talk for 15 minutes?" });
    assert.deepEqual(fixed.warnings ?? [], []);
  } finally { rmSync(file); }
});

test("logWarm: a past intro takes its date and outcome, counts as warm, and starts no nudges", () => {
  const past = o.logWarm({ company: "Warm Co", person: "Ivy Lane", via: "Dana Wu", date: "2026-01-15", outcome: "conversation", notes: "Met at a demo night." });
  assert.deepEqual([past.channel, past.status, past.sentAt, past.notes], ["intro", "meeting", "2026-01-15T12:00:00.000Z", "Introduced by Dana Wu. Met at a demo night."]);
  assert.ok(o.isWarm(past));
  const fresh = o.logWarm({ company: "Fresh Co", person: "Rae Moss", kind: "referral" });
  assert.deepEqual([fresh.channel, fresh.status], ["referral", "sent"], "a new ask waits, so its nudges run as usual");
  assert.ok(!o.dueFollowUps({ readOnly: true }).some(f => f.id === past.id), "a past conversation is never chased");
  for (const cold of ["LinkedIn", "linkedin", "email", "X DM", "LinkedIn InMail", "LinkedIn connect note"]) assert.ok(!o.isWarm({ channel: cold }), cold);
  for (const warm of ["intro", "Introduction", "referral", "event", "in person", "warm intro"]) assert.ok(o.isWarm({ channel: warm }), warm);
  assert.throws(() => o.logWarm({ company: "", person: "X" }), /needs the company and the person/);
  assert.throws(() => o.logWarm({ company: "A", person: "X", date: "last spring" }), /Cannot read the date/);
  assert.throws(() => o.logWarm({ company: "A", person: "X", date: "2999-01-01" }), /in the future/);
  assert.throws(() => o.logWarm({ company: "A", person: "X", outcome: "hired" as any }), /Unknown outcome/);
  assert.throws(() => o.logWarm({ company: "A", person: "X", jobId: "nope:1" }), /Unknown job/);
});
