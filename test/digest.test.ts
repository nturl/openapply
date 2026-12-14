import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// A temp state dir, filled through the normal write path; the digest then reads it through its own read-only handle.
const home = mkdtempSync(join(tmpdir(), "oa-digest-"));
process.env.OPENAPPLY_HOME = home;
const db = await import("../src/db.js");
const outreach = await import("../src/outreach.js");
const { paths, pkgRoot } = await import("../src/paths.js");
const { buildDigest, digestHtml, digestText, digestStatePath, markDigestSent } = await import("../src/digest.js");

const job = (id: string, company: string, title: string) => ({
  id, ats: "greenhouse" as const, boardSlug: company.toLowerCase(), company, title, location: "New York, NY", remote: false,
  description: "d", url: `https://jobs.example/${id}`, applyUrl: `https://jobs.example/${id}/apply`,
});
const REJ = "greenhouse:acme:1", OLDREJ = "greenhouse:oldrej:1", FILLED = "greenhouse:globex:1", ACK = "greenhouse:initech:1";
const SENT = "greenhouse:hooli:1", WAITING = "greenhouse:quiet:1", PAST = "greenhouse:silent:1", HIDDEN = "greenhouse:hidden:1", TALK = "greenhouse:talk:1";
db.upsertJobs([
  job(REJ, "Acme", "Forward Deployed Engineer"), job(OLDREJ, "Old Co", "Engineer"), job(FILLED, "Globex", "Solutions Engineer"),
  job(ACK, "Initech", "AI Strategist"), job(SENT, "Hooli", "GTM Engineer"), job(WAITING, "Quiet Co", "Engineer"),
  job(PAST, "Silent Co", "Engineer"), job(HIDDEN, "Hidden Co", "Engineer"), job(TALK, "Talk Co", "Engineer"),
]);
const NOW = new Date();
const ago = (days: number) => new Date(NOW.getTime() - days * 86400e3).toISOString();
/** Move every event of a job back in time, as if it had happened then. */
const backdate = (jobId: string, days: number) => db.getDb().prepare("UPDATE events SET at = ? WHERE job_id = ?").run(ago(days), jobId);

// Before the window: submissions, and one old rejection.
for (const [id, days] of [[REJ, 5], [OLDREJ, 9], [WAITING, 19], [PAST, 30], [HIDDEN, 25], [TALK, 6]] as const) {
  db.setApplication(id, { status: "submitted", submittedAt: ago(days) });
  backdate(id, days);
}
db.setApplication(OLDREJ, { status: "rejected" });
backdate(OLDREJ, 3);
db.setApplication(ACK, { status: "needs_human" });
backdate(ACK, 2);
// In the window: a rejection, a fill that waits on Submit, an employer's acknowledgement, a hand-marked submit, an interview.
db.setApplication(REJ, { status: "rejected" });
db.setApplication(FILLED, { status: "filled" });
db.setApplication(ACK, { status: "submitted", submittedAt: ago(0) });
db.addEvent(ACK, "note", "ack (mail 2026-12-10): Thank you for applying");
db.setApplication(SENT, { status: "submitted", submittedAt: ago(0) });
db.setApplication(TALK, { status: "interview" });
db.addEvent(TALK, "interview", JSON.stringify({ summary: "Intro call with Talk Co", date: ago(-2).slice(0, 10) }));

// Outreach: a nudge that is due, one that is not, a fresh draft, a stale one, a reply.
const due = outreach.logOutreach({ company: "Hooli", person: "Dana Due", channel: "LinkedIn", sentAt: ago(6) });
outreach.logOutreach({ company: "Hooli", person: "Nora Notyet", channel: "email", sentAt: ago(1) });
outreach.draftOutreach({ company: "Globex", person: "Fred Fresh", channel: "email", message: "hello" });
const stale = outreach.draftOutreach({ company: "Globex", person: "Sam Stale", channel: "email", message: "hello" });
db.getDb().prepare("UPDATE outreach SET last_touch_at = ?, sent_at = ? WHERE id = ?").run(ago(4), ago(4), stale.id);
const replied = outreach.logOutreach({ company: "Initech", jobId: ACK, person: "Rita Reply", channel: "email", sentAt: ago(3) });
outreach.updateOutreach(replied.id, { status: "replied" });
// A card moved to replied beside a rejection and then closed: the event stays, but nobody replied.
const tidied = outreach.logOutreach({ company: "Acme", jobId: REJ, person: "Cal Closed", channel: "LinkedIn", sentAt: ago(3) });
outreach.updateOutreach(tidied.id, { status: "replied" });
outreach.updateOutreach(tidied.id, { status: "closed" });

const digest = (o: Parameters<typeof buildDigest>[0] = {}) => buildDigest({ now: new Date(), ...o });
const names = (rows: Array<{ company: string }>) => rows.map(r => r.company).sort();

test("status changes in the window are grouped, and older ones are left out", () => {
  const g = digest();
  assert.deepEqual(names(g.changes.rejected), ["Acme"]);
  assert.deepEqual(names(g.changes.acknowledged), ["Initech"]);
  assert.deepEqual(names(g.changes.submitted), ["Hooli"]);
  assert.deepEqual(names(g.changes.interview), ["Talk Co"]);
  assert.equal(g.changes.rejected[0].title, "Forward Deployed Engineer");
});

test("--since widens the window", () => {
  assert.deepEqual(names(digest({ since: ago(4) }).changes.rejected), ["Acme", "Old Co"]);
  assert.throws(() => digest({ since: "yesterday-ish" }), /--since must be an ISO date/);
});

test("forms waiting on Submit carry the apply link; interviews and replies need the user", () => {
  const g = digest();
  assert.deepEqual(g.needsYou.waitingOnSubmit.map(r => [r.company, r.status, r.url]), [["Globex", "filled", `https://jobs.example/${FILLED}/apply`]]);
  assert.deepEqual(g.needsYou.interviews.map(r => r.summary), ["Intro call with Talk Co"]);
  assert.deepEqual(g.needsYou.replies.map(r => r.person), ["Rita Reply"]);
});

test("outreach: due nudges, unsent drafts with the stale flag, replies", () => {
  const o = digest().outreach;
  assert.deepEqual(o.nudgesDue.map(r => [r.person, r.step, r.daysOverdue]), [["Dana Due", "nudge 1 of 3", 2]]);
  assert.equal(o.nudgesDue[0].id, due.id);
  assert.deepEqual(o.drafts.map(r => [r.person, r.stale]).sort(), [["Fred Fresh", false], ["Sam Stale", true]]);
  assert.deepEqual(o.replies.map(r => r.person), ["Rita Reply"], "a closed card's old replied event is not a reply");
});

test("pipeline counts, the change across the window, and the no-reply list", () => {
  const p = digest().pipeline;
  assert.equal(p.counts.rejected, 2);
  assert.equal(p.counts.filled, 1);
  assert.deepEqual(p.delta, { rejected: 1, filled: 1, needs_human: -1, interview: 1 }); // submitted: -2 out, +2 in
  assert.deepEqual(p.nearingNoReply.map(r => [r.company, r.days, r.past]), [["Silent Co", 30, true], ["Hidden Co", 25, true], ["Quiet Co", 19, false]]);
});

test("headline and subject count what the sections list", () => {
  const g = digest();
  assert.equal(g.headline, "1 new rejection, 1 interview, 1 form waiting on your Submit, 1 nudge due");
  assert.match(g.subject, /^OpenApply digest, (morning|midday|evening), \w{3} \w{3} \d{1,2}$/);
  const at = (h: number) => { const t = new Date(); t.setHours(h, 30, 0, 0); return digest({ now: t, since: ago(1) }).slot; };
  assert.deepEqual([at(7), at(13), at(16)], ["morning", "midday", "evening"]);
});

test("the lead item is picked by rule: an interview first, then forms waiting, rejections, nudges, a quiet line", () => {
  const big = (omit: string[] = [], o = {}) => digestText(digest({ omit, ...o })).split("\n")[4];
  assert.equal(big(), "Interview with Talk Co");
  assert.equal(big(["talk co", "rita"]), "1 form is waiting on your Submit");
  assert.equal(big(["talk co", "rita", "globex"]), "1 rejection came in");
  assert.equal(big(["talk co", "rita", "globex", "acme"]), "1 nudge is due");
  assert.equal(big(["talk co", "rita", "globex", "acme", "dana"]), "A quiet stretch");
});

test("items read as one bold sentence and a detail, and empty sections are left out", () => {
  const g = digest();
  const text = digestText(g), html = digestHtml(g);
  assert.match(text, /\nNEEDS YOU\n- Interview with Talk Co\./);
  assert.match(text, /- Globex is waiting on your Submit\. Solutions Engineer, filled 0h ago\. https:\/\/jobs\.example\//);
  assert.match(text, /\nSINCE YESTERDAY\n- Acme rejected you\. Forward Deployed Engineer, applied \w{3} \d{1,2}\./);
  assert.match(text, /- Nudge 1 of 3 to Dana Due is due\. Hooli, LinkedIn, 2d overdue\./);
  assert.match(text, /- The draft to Sam Stale will be skipped\./);
  assert.match(text, /- Quiet Co hits 3 weeks in 2 days\./);
  assert.ok(html.includes("<b>Acme rejected you.</b>") && html.includes("jobs.example &#8599;</a>"));
  const quiet = digestText(digest({ omit: ["talk co", "rita", "globex", "acme", "dana", "hooli", "initech", "fred", "sam"] }));
  assert.ok(!/NEEDS YOU|SINCE YESTERDAY|OUTREACH/.test(quiet) && quiet.includes("\nPIPELINE\n"), quiet);
});

test("the window starts at the last digest that was sent, and only a send moves it", () => {
  assert.equal(digest().sinceFrom, "default");
  const sent = markDigestSent(ago(4));
  assert.equal(JSON.parse(readFileSync(digestStatePath(), "utf8")).lastSentAt, sent);
  const g = digest();
  assert.deepEqual([g.sinceFrom, g.since], ["last-digest", sent]);
  assert.deepEqual(names(g.changes.rejected), ["Acme", "Old Co"]);
  assert.match(digestText(g), /\nSINCE THE LAST DIGEST\n/);
  assert.equal(digest({ since: ago(1) }).sinceFrom, "flag");
  assert.throws(() => markDigestSent("soon"), /ISO time/);
  rmSync(digestStatePath());
});

test("omitted words drop their rows from every list", () => {
  const g = digest({ omit: ["hidden", "acme"] });
  assert.deepEqual(g.changes.rejected, []);
  assert.ok(!/hidden co|acme/i.test(digestText(g) + digestHtml(g)));
});

test("an empty window leaves the section out", () => {
  const g = digest({ now: new Date(NOW.getTime() - 40 * 86400e3) });
  assert.ok(!digestText(g).includes("SINCE YESTERDAY"));
});

test("the thoughtful applications file and the sweep folder are optional", () => {
  assert.equal(digest().thoughtful, undefined);
  assert.ok(!digestText(digest({ sweepDir: join(home, "no-such-sweep") })).includes("Inbox sweep last ran"));
  writeFileSync(join(home, "thoughtful-applications.md"), "# This week\n- Globex: write the why-us <b>by hand</b>\n");
  const sweep = join(home, "sweep");
  mkdirSync(join(sweep, "runs", "2026-12-11-0715"), { recursive: true });
  writeFileSync(join(sweep, "sweep.log"), "done\n");
  writeFileSync(join(sweep, "runs", "2026-12-11-0715", "job-outcomes.json"), JSON.stringify({ items: [], review: [{ company: "Vapi", kind: "update", date: "2026-12-09", snippet: "Thanks for your interest in Vapi!" }] }));
  const g = digest({ sweepDir: sweep });
  const text = digestText(g), html = digestHtml(g);
  assert.match(text, /THOUGHTFUL APPLICATIONS\n# This week/);
  assert.match(text, /Inbox sweep last ran/);
  assert.match(text, /- Check the mail from Vapi\. "Thanks for your interest in Vapi!", Dec 9\./);
  assert.ok(html.includes("&lt;b&gt;by hand&lt;/b&gt;") && !html.includes("<b>by hand"), "notes are escaped");
  assert.ok(html.includes(`href="https://jobs.example/${FILLED}/apply"`));
  rmSync(join(home, "thoughtful-applications.md"));
});

test("the digest never writes: its handle is read-only and the CLI leaves every table as it was", () => {
  const ro = new DatabaseSync(paths.db, { readOnly: true });
  const snapshot = () => JSON.stringify(["applications", "events", "outreach", "kv"].map(t => ro.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()));
  const beforeRun = snapshot();
  const html = join(home, "digest.html"), text = join(home, "digest.txt");
  const r = spawnSync(process.execPath, ["--import", "tsx", join(pkgRoot, "src", "cli.ts"), "digest", "--json", "--html", html, "--text", text],
    { cwd: pkgRoot, env: { ...process.env, OPENAPPLY_HOME: home }, encoding: "utf8", timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).changes.rejected[0].company, "Acme");
  assert.match(readFileSync(html, "utf8"), /^<!doctype html>/);
  assert.match(readFileSync(text, "utf8"), /\n1 BIG THING\n/);
  assert.ok(!existsSync(digestStatePath()), "building a digest does not mark it sent");
  assert.equal(snapshot(), beforeRun);
  assert.throws(() => ro.exec("DELETE FROM events"), /readonly/i);
  ro.close();
});

test("metrics: conversion, a note against none, reply rate and the week's pace sit under the pipeline counts", () => {
  const g = digest();
  const m = g.metrics;
  assert.equal(m.all.applications, m.note.applications + m.cold.applications, "no introductions yet: every application is note or cold");
  assert.equal(m.intro.applications, 0, "a note to a stranger is not an introduction");
  assert.ok(m.all.interviews >= 1 && m.all.answered >= m.all.interviews, "Talk Co reached a conversation");
  assert.ok(m.note.applications >= 1, "Initech had a note sent to someone there");
  assert.deepEqual([m.outreach.replied, m.outreach.meetings], [1, 0], "only Rita's card stands at replied; the closed one does not count");
  assert.ok(m.outreach.sent >= 3);
  assert.ok(m.week.submitted >= 3);
  const text = digestText(g);
  assert.match(text, /applications reached a conversation, all time\./);
  assert.match(text, /With a note to someone there: \d+ of \d+ \(\d+%\) reached a conversation\. Without one: /);
  assert.match(text, /sent notes have a reply on record\./);
  assert.match(text, /submitted in the last 7 days\./);
});

test("imported history is not counted as past the no-reply mark", () => {
  const OLD = "greenhouse:imported:1";
  db.upsertJobs([job(OLD, "Imported Co", "Engineer")]);
  db.setApplication(OLD, { status: "submitted", submittedAt: ago(260), source: "history" });
  assert.ok(!digest().pipeline.nearingNoReply.some(r => r.company === "Imported Co"));
});

test("introductions and LinkedIn accepts get their own rates once there is something on record", () => {
  let g = digest();
  assert.equal(g.metrics.intro.applications, 0);
  assert.equal(g.metrics.linkedin.tracked, false);
  assert.match(digestText(g), /No introductions on record yet\./);
  assert.match(digestText(g), /LinkedIn accepts are not on record yet\./);

  outreach.logOutreach({ company: "Talk Co", jobId: TALK, person: "Ivy Intro", channel: "intro", sentAt: ago(7) });
  // the accepted step arrives with its own change; the digest only reads the status
  db.getDb().prepare("UPDATE outreach SET status = 'accepted' WHERE person = 'Dana Due'").run();
  g = digest();
  assert.deepEqual([g.metrics.intro.applications, g.metrics.intro.interviews], [1, 1]);
  assert.deepEqual(g.metrics.linkedin, { sent: g.metrics.linkedin.sent, accepted: 1, tracked: true });
  assert.match(digestText(g), /With an introduction: 1 of 1 \(100%\) reached a conversation\./);
  assert.match(digestText(g), /LinkedIn requests were accepted\./);
});
