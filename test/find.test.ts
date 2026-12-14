import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./offline.js";

const home = mkdtempSync(join(tmpdir(), "oa-find-"));
process.env.OPENAPPLY_HOME = home;
const db = await import("../src/db.js");
const { logOutreach } = await import("../src/outreach.js");
const { saveProfile } = await import("../src/profile.js");
const { saveJob, updateStatus } = await import("../src/track.js");
const { findEverywhere, linkedinSlug } = await import("../src/find.js");
const { startServer } = await import("../src/server/http.js");

const job = (slug: string, n: string, company: string, title: string, extra: any = {}) => ({
  id: `greenhouse:${slug}:${n}`, ats: "greenhouse" as const, boardSlug: slug, company, title,
  location: "New York", remote: false, description: "We request a quest for excellence.", url: "https://x", applyUrl: "https://x", ...extra,
});
db.upsertJobs([
  job("orbit", "1", "Orbit Labs", "Forward Deployed Engineer"),
  job("orbit", "2", "Orbit Labs", "Solutions Engineer"),
  job("orbit", "3", "Orbit Labs", "Account Executive"),
  job("requestco", "1", "Requestco", "Product Manager"),
  job("globex", "1", "Globex", "AI Strategist"),
]);
saveJob("greenhouse:orbit:1", "Referred by a friend from the meetup");
updateStatus("greenhouse:orbit:1", "submitted");
saveJob("greenhouse:globex:1");
db.addEvent("greenhouse:globex:1", "outcome", "Rejected: email from Kiran Moss, talent team");
logOutreach({ company: "Orbit Labs", jobId: "greenhouse:orbit:1", person: "Dana Wells", role: "recruiter", channel: "linkedin",
  contact: "https://www.linkedin.com/in/danawells-4b2a91/", message: "Hi Dana, short note on the FDE role.", notes: "Met at the AI tinkerers night" });
logOutreach({ company: "Initech", person: "Omar Haddad", role: "founder", channel: "email", contact: "omar@initech.test" });
saveProfile({ firstName: "Test", lastName: "User", email: "t@example.test", savedAnswers: { "Why do you want to work in AI?": "I like building with language models for human languages." } } as any);
writeFileSync(join(home, "strategy.json"), JSON.stringify({ companies: [{ company: "Orbit Labs", seat: "FDE", path: "Priya Raman to Dana Wells", pathNote: "Priya: former teammate" }], bench: [{ company: "Umbrella", note: "Wait for Q1" }] }));

let srv: Awaited<ReturnType<typeof startServer>>;
before(async () => { srv = await startServer(0, { uiDir: mkdtempSync(join(tmpdir(), "oa-find-ui-")) }); });
after(async () => { await srv.close(); });

const kinds = (r: ReturnType<typeof findEverywhere>) => r.hits.map(h => h.kind);

test("a person's name finds their outreach row first, and the strategy path that names them", () => {
  const r = findEverywhere("dana wells");
  assert.equal(r.hits[0].kind, "person");
  assert.equal(r.hits[0].title, "Dana Wells");
  assert.equal(r.hits[0].outreachId, 1);
  assert.equal(r.hits[0].status, "sent");
  const lead = r.hits.find(h => h.kind === "company")!;
  assert.equal(lead.company, "Orbit Labs");
  assert.equal(lead.field, "path");
});

test("accents and case fold; a first name alone is enough", () => {
  assert.equal(findEverywhere("DÁNA").hits[0].title, "Dana Wells");
  assert.equal(findEverywhere("omar").hits[0].title, "Omar Haddad");
});

test("a LinkedIn URL matches the contact slug, or the name its slug spells", () => {
  assert.deepEqual(linkedinSlug("https://www.linkedin.com/in/dana-wells-4b2a91?trk=x"), { slug: "dana-wells-4b2a91", words: ["dana", "wells"] });
  const bySlug = findEverywhere("linkedin.com/in/danawells-4b2a91/");
  assert.equal(bySlug.hits[0].title, "Dana Wells");
  assert.equal(bySlug.hits[0].field, "contact");
  const byName = findEverywhere("https://www.linkedin.com/in/omar-haddad-77a1b2/");
  assert.equal(byName.hits[0].title, "Omar Haddad");
});

test("a company finds its people, lead card, applications and open roles, each role once", () => {
  const r = findEverywhere("orbit");
  assert.deepEqual([...new Set(kinds(r))], ["person", "company", "application", "role"]);
  const roles = r.hits.filter(h => h.kind === "role").map(h => h.jobId).sort();
  assert.deepEqual(roles, ["greenhouse:orbit:2", "greenhouse:orbit:3"], "the role already applied to is listed under Applications only");
  assert.equal(r.hits.find(h => h.kind === "application")!.status, "submitted");
});

test("in notes and answers a word must match whole; in names and companies a prefix is enough", () => {
  assert.equal(findEverywhere("tinker").total, 0, "tinker is not tinkerers in a note");
  assert.equal(findEverywhere("orbi").hits[0].company, "Orbit Labs");
});

test("fde finds Forward Deployed Engineer titles", () => {
  const r = findEverywhere("orbit fde");
  assert.equal(r.hits.find(h => h.kind === "application")?.jobId, "greenhouse:orbit:1");
});

test("words inside other words do not match: quest is not Requestco, and descriptions are not searched", () => {
  const r = findEverywhere("quest");
  assert.equal(r.total, 0);
});

test("notes, history and answers are searched, with a snippet of the match", () => {
  const note = findEverywhere("tinkerers").hits[0];
  assert.equal(note.kind, "person");
  assert.equal(note.field, "notes");
  assert.match(note.snippet!, /tinkerers/);
  const app = findEverywhere("meetup").hits[0];
  assert.equal(app.kind, "application");
  assert.equal(app.field, "notes");
  const hist = findEverywhere("kiran moss").hits[0];
  assert.equal(hist.kind, "note");
  assert.equal(hist.jobId, "greenhouse:globex:1");
  const ans = findEverywhere("human languages").hits[0];
  assert.equal(ans.kind, "answer");
  assert.equal(ans.id, "Why do you want to work in AI?");
  assert.equal(findEverywhere("umbrella").hits[0].sub, "Bench");
});

test("a name that is nowhere comes back empty, with what was searched", () => {
  const r = findEverywhere("Zelda Quartermaine");
  assert.equal(r.total, 0);
  assert.deepEqual(r.hits, []);
  assert.equal(r.searched.people, 2);
  assert.equal(r.searched.applications, 2);
  assert.equal(r.searched.companies, 2);
  assert.equal(r.searched.roles, 5);
  assert.ok(r.searched.notes >= 1);
  assert.equal(findEverywhere("   ").total, 0);
});

test("GET /api/find answers the dashboard's Cmd+K", async () => {
  const body = await new Promise<any>((res, rej) => {
    request({ host: "127.0.0.1", port: srv.port, path: `/api/find?q=${encodeURIComponent("dana")}`, headers: { host: `127.0.0.1:${srv.port}` } }, r => {
      let d = ""; r.on("data", c => (d += c)); r.on("end", () => res({ status: r.statusCode, json: JSON.parse(d) }));
    }).on("error", rej).end();
  });
  assert.equal(body.status, 200);
  assert.equal(body.json.hits[0].title, "Dana Wells");
});
