import "./offline.js";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const home = mkdtempSync(join(tmpdir(), "oa-tools-rsi-"));
process.env.OPENAPPLY_HOME = home;
const db = await import("../src/db.js");
const { saveProfile, saveResume } = await import("../src/profile.js");

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

// Four equal-scoring roles; the two already acted on are the newest, so they rank first on a tie.
const FDE = ["Acme", "Beta", "Gamma", "Delta"].map((company, i) => ({
  id: `greenhouse:${company.toLowerCase()}:1`, ats: "greenhouse" as const, boardSlug: company.toLowerCase(), company,
  title: "Forward Deployed Engineer", location: "New York, NY", remote: false,
  url: `https://example.com/${company}`, applyUrl: `https://example.com/${company}`,
  description: "Ship TypeScript integrations with customers as a forward deployed engineer.",
  postedAt: ago(1 + i),
}));
const [ACME, BETA, GAMMA, DELTA] = FDE.map(j => j.id);
db.upsertJobs(FDE);
db.setApplication(ACME, { status: "submitted", submittedAt: ago(3) });
db.setApplication(BETA, { status: "withdrawn" });
db.setApplication(GAMMA, { status: "saved" });
saveProfile({ firstName: "Jane", lastName: "Doe", targets: { titles: ["Forward Deployed Engineer"] } } as any);
const MASTER = { name: "Jane Doe", contact: { email: "jane@example.com" },
  experience: [{ company: "Globex", title: "Software Engineer", start: "2021", end: "2024", bullets: ["Built TypeScript integrations"] }],
  education: [{ school: "State University", degree: "B.S." }], skills: ["TypeScript"] };
saveResume(MASTER as any);
// The user's own finished PDF: packs that upload it render nothing.
const OWN_PDF = join(home, "jane.pdf");
writeFileSync(OWN_PDF, "%PDF-1.4 test");
db.closeDb();

const client = new Client({ name: "test", version: "0" });
await client.connect(new StdioClientTransport({
  command: process.execPath, args: ["--import", "tsx", "--import", "./test/offline.ts", "src/mcp.ts"],
  env: { ...process.env, OPENAPPLY_HOME: home } as Record<string, string>,
}));
after(() => client.close());

const call = async (name: string, args: object = {}) => {
  const r: any = await client.callTool({ name, arguments: args as Record<string, unknown> });
  const text = r.content[0].text as string;
  assert.ok(!r.isError, `${name} failed: ${text}`);
  return JSON.parse(text);
};

test("list_matches leaves out roles already applied to or withdrawn, still fills the limit, and marks the rest", async () => {
  const m = await call("list_matches", { limit: 2 });
  assert.deepEqual(m.map((r: any) => r.id).sort(), [DELTA, GAMMA].sort(), "the list is still full after hiding two");
  assert.deepEqual(m.find((r: any) => r.id === GAMMA).application, { status: "saved" });
  assert.equal(m.find((r: any) => r.id === DELTA).application, undefined);

  const all = await call("list_matches", { limit: 10, include_applied: true });
  const acme = all.find((r: any) => r.id === ACME);
  assert.equal(acme.application.status, "submitted");
  assert.ok(acme.application.submittedAt);
  assert.equal(all.find((r: any) => r.id === BETA).application.status, "withdrawn");

  const { tools } = await client.listTools();
  assert.match(tools.find(t => t.name === "list_matches")!.description!, /include_applied/);
});

test("search_jobs marks rows that have an application", async () => {
  const s = await call("search_jobs", { query: "forward deployed" });
  assert.equal(s.jobs.find((j: any) => j.id === ACME).application.status, "submitted");
  assert.equal(s.jobs.find((j: any) => j.id === DELTA).application, undefined);
});

test("due_follow_ups is read-only: a sent row out of follow-ups is proposed for no_reply, never closed", async () => {
  const o = await call("log_outreach", { company: "Quiet", person: "Sam Silent", channel: "email" });
  db.getDb().prepare("UPDATE outreach SET follow_ups = 3, last_touch_at = ? WHERE id = ?").run(ago(10), o.id);
  db.closeDb();
  for (let i = 0; i < 2; i++) {
    const row = (await call("due_follow_ups")).items.find((r: any) => r.id === o.id);
    assert.equal(row?.kind, "propose_no_reply");
  }
  assert.equal((await call("list_outreach", { company: "Quiet" })).items[0].status, "sent");
  const { tools } = await client.listTools();
  assert.match(tools.find(t => t.name === "due_follow_ups")!.description!, /propose_no_reply/);
});

test("list_applications checks the status, pages with limit and keeps only the last note line", async () => {
  db.setApplication(GAMMA, { notes: "2026-01-01: first note\n2026-01-02: latest note" });
  db.closeDb();
  const bad: any = await client.callTool({ name: "list_applications", arguments: { status: "submited" } });
  assert.equal(bad.isError, true, "a typo in status is refused, not an empty list");
  const one = await call("list_applications", { limit: 1 });
  assert.equal(one.total, 4, "Acme, Beta, Gamma and the drafted Handoff pack");
  assert.equal(one.items.length, 1);
  const saved = await call("list_applications", { status: "saved" });
  assert.equal(saved.total, 1);
  assert.equal(saved.items[0].notes, "2026-01-02: latest note");
});

test("pipeline_summary caps ageOut and recent at 10 and says how many ageOut rows there are", async () => {
  const old = Array.from({ length: 12 }, (_, i) => ({
    id: `greenhouse:old${i}:1`, ats: "greenhouse" as const, boardSlug: `old${i}`, company: `Old${i}`, title: "Solutions Engineer",
    location: "Remote", remote: true, url: `https://example.com/old${i}`, applyUrl: `https://example.com/old${i}`, description: "Old role.",
  }));
  db.upsertJobs(old);
  for (const j of old) {
    db.setApplication(j.id, { status: "submitted", submittedAt: ago(60) });
    db.addEvent(j.id, "note", "sent");
  }
  db.closeDb();
  const p = await call("pipeline_summary");
  assert.equal(p.ageOut.length, 10);
  assert.equal(p.ageOutTotal, 12);
  assert.equal(p.recent.length, 10);
});

// ---- fill while the dashboard holds the browser ----

const { fillOrHandOff } = await import("../src/tools.js");
const { savePack, loadPack } = await import("../src/tailor.js");
const HANDOFF = "greenhouse:handoff:1";
db.upsertJobs([{ id: HANDOFF, ats: "greenhouse", boardSlug: "handoff", company: "Handoff", title: "Solutions Engineer",
  location: "Remote", remote: true, url: "https://example.com/h", applyUrl: "https://example.com/h", description: "A role." }]);
await savePack(HANDOFF, { resume: MASTER as any, resumePdf: OWN_PDF, answers: { "Why Handoff?": "TODO (Sam): your reason" } });

const busy = async () => { throw new Error("Another browser window is using the OpenApply profile (pid 4242). Close it (or the agent session that opened it), then fill again."); };

/** A dashboard on 127.0.0.1 that starts the fill, reports it running once, then done. */
function fakeDashboard() {
  const calls: Array<{ method: string; path: string; headers: Record<string, string> }> = [];
  let polls = 0;
  const fetch = (async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    calls.push({ method, path: decodeURIComponent(u.pathname), headers: (init.headers ?? {}) as Record<string, string> });
    const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const base = `/api/jobs/${encodeURIComponent(HANDOFF)}`;
    if (method === "GET" && u.pathname === `${base}/run`) return ok({ run: null, status: "drafted" });
    if (method === "POST" && u.pathname === `${base}/fill`) return ok({ run: { kind: "fill", state: "running" } }, 202);
    if (method === "GET" && u.pathname === base) {
      if (polls++ === 0) return ok({ run: { kind: "fill", state: "running" } });
      return ok({ application: { status: "filled" },
        run: { kind: "fill", state: "done", result: { filled: 2, missing: [], warnings: [], screenshot: "/shots/h.png" } },
        fill: { filled: [{ key: "email", label: "Email", value: "jane@example.com" }, { key: "why", label: "Why Handoff?", value: "Real reason" }], blanks: [], failed: [] } });
    }
    return ok({ error: "not found" }, 404);
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

test("fill_application hands the fill to a running dashboard when it holds the browser", async () => {
  const dash = fakeDashboard();
  const deps = { fill: busy, fetch: dash.fetch, port: 4999, pollMs: 1 };
  const off = await fillOrHandOff(HANDOFF, { "Some label not in the pack": "x" }, false, false, deps).catch((e: Error) => e);
  assert.match(String(off), /not questions in the pack.*Some label not in the pack/);
  assert.ok(!dash.calls.some(c => c.method === "POST"), "nothing is handed off while an answer would be dropped");

  const r: any = await fillOrHandOff(HANDOFF, { "Why Handoff?": "Real reason" }, false, false, deps);
  assert.equal(r.heldBy, "dashboard");
  assert.deepEqual(r.filled.map((f: any) => f.label), ["Email", "Why Handoff?"]);
  assert.deepEqual(r.blanks, []);
  assert.equal(r.screenshot, "/shots/h.png");
  assert.equal(r.confirmationCode, undefined, "no code: the user approves on the dashboard");
  assert.match(r.next, /Review page/);
  const post = dash.calls.find(c => c.method === "POST")!;
  assert.equal(post.path, `/api/jobs/${HANDOFF}/fill`);
  assert.equal(post.headers["X-OpenApply"], "1");
  assert.equal(loadPack(HANDOFF)!.answers["Why Handoff?"], "Real reason", "the answer passed to the tool is saved to the pack first");
});

test("fill_application with the browser held and no dashboard says what to do", async () => {
  const down = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof globalThis.fetch;
  const e = await fillOrHandOff(HANDOFF, {}, false, false, { fill: busy, fetch: down, port: 4999 }).catch((x: Error) => x);
  assert.ok(e instanceof Error);
  assert.match(e.message, /pid 4242/);
  assert.match(e.message, /No OpenApply dashboard answered on http:\/\/127\.0\.0\.1:4999/);
  assert.match(e.message, /then call fill_application again/);
});

// ---- write tools return summaries ----

const PACKJOB = "greenhouse:packs:1";
db.upsertJobs([{ id: PACKJOB, ats: "greenhouse", boardSlug: "packs", company: "Packs", title: "Solutions Engineer",
  location: "Remote", remote: true, url: "https://example.com/p", applyUrl: "https://example.com/p", description: "A role." }]);
db.closeDb();

test("save_application_pack returns a summary, not the resume", async () => {
  const r = await call("save_application_pack", { job_id: PACKJOB, resume: MASTER, resume_pdf: OWN_PDF,
    answers: { "Why Packs?": "TODO (Sam): your reason", "Years of TypeScript?": "3" } });
  assert.deepEqual(Object.keys(r).sort(), ["answers", "jobId", "notOnForm", "resumePdf", "status", "todos", "warnings"], "no cover letter, so no coverLetterPdf");
  assert.equal(r.jobId, PACKJOB);
  assert.equal(r.status, "drafted");
  assert.equal(r.answers, 2);
  assert.deepEqual(r.todos, ["Why Packs?"]);
  assert.deepEqual(r.notOnForm, []);
  assert.match(r.resumePdf, /jane\.pdf$/);
  assert.ok(Array.isArray(r.warnings));
});

test("update_profile returns the keys it changed and what is still missing", async () => {
  await call("update_profile", { patch: { voiceSamples: ["A long sample the user wrote. ".repeat(20)] } });
  const r = await call("update_profile", { patch: { phone: "555-010-0000", firstName: "Jane" } });
  assert.deepEqual(r.updated, ["phone"], "firstName was already Jane");
  assert.ok(Array.isArray(r.missing) && r.missing.includes("workAuthorizedUS"));
  assert.equal(JSON.stringify(r).includes("A long sample"), false, "no voice samples echoed back");
});

// ---- edit a pack without resending the resume ----

test("update_application_pack edits one answer, reruns the checks and voids a filled form", async () => {
  db.setApplication(PACKJOB, { status: "filled", confirmationCode: "ABC123" });
  db.closeDb();
  const r = await call("update_application_pack", { job_id: PACKJOB, answers: { "Why Packs?": "I'm passionate about integrations." } });
  assert.equal(r.jobId, PACKJOB);
  assert.deepEqual(r.todos, []);
  assert.equal(r.answers, 2);
  assert.equal(r.resume, undefined);
  assert.ok(r.warnings.some((w: string) => w.startsWith("Voice:")), "the voice check reruns on the edit");
  assert.equal(r.status, "drafted", "the open form no longer matches the pack: fill again");
  assert.equal(db.getApplication(PACKJOB)!.confirmationCode, undefined);
  db.closeDb();

  const unknown: any = await client.callTool({ name: "update_application_pack", arguments: { job_id: PACKJOB, answers: { "Not a pack question": "x" } } });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /not a question in this pack/);
  const empty: any = await client.callTool({ name: "update_application_pack", arguments: { job_id: PACKJOB } });
  assert.equal(empty.isError, true);
});

test("save_application_pack takes resume_pdf without a resume object and uses the master resume", async () => {
  const r = await call("save_application_pack", { job_id: PACKJOB, resume_pdf: OWN_PDF, answers: { "Why Packs?": "Because I built integrations." } });
  assert.equal(r.status, "drafted");
  assert.equal((await call("get_application_pack", { job_id: PACKJOB })).resume.experience[0].company, "Globex");
  const none: any = await client.callTool({ name: "save_application_pack", arguments: { job_id: PACKJOB, answers: {} } });
  assert.equal(none.isError, true);
  assert.match(none.content[0].text, /resume or resume_pdf/);
});

test("tools that take a job id accept jobId, the spelling results use, as well as job_id", async () => {
  assert.equal((await call("get_job", { jobId: GAMMA })).job.id, GAMMA);
  assert.equal((await call("get_job", { job_id: GAMMA })).job.id, GAMMA);
  assert.ok((await call("get_application_pack", { jobId: HANDOFF })).answers, "the pack, not the 'no pack' error");
  assert.ok((await call("company_brief", { jobId: GAMMA })).job);
  const none: any = await client.callTool({ name: "get_job", arguments: {} });
  assert.equal(none.isError, true);
  assert.match(none.content[0].text, /job_id/);
  const { tools } = await client.listTools();
  for (const name of ["get_job", "get_tailoring_brief", "fill_application", "update_application", "log_event"]) {
    const props = (tools.find(t => t.name === name)!.inputSchema as any).properties;
    assert.ok(props.job_id && props.jobId, `${name} lists job_id and jobId`);
  }
  const o = await call("log_outreach", { company: "Gamma", person: "Pat Lee", channel: "email", jobId: GAMMA });
  assert.equal(o.jobId, GAMMA, "an optional job id takes jobId too");
});

test("due_follow_ups and list_outreach return compact rows by default and full rows on request", async () => {
  const long = "Rewritten twice. " + "Earlier text of the note kept for history. ".repeat(20);
  const ids: number[] = [];
  for (const person of ["Ana One", "Ben Two", "Cy Three"]) {
    const o = await call("draft_outreach", { company: "Wordy", person, channel: "email", message: `Hi ${person}, a short note.`, notes: long });
    ids.push(o.id);
  }
  db.getDb().prepare(`UPDATE outreach SET last_touch_at = ? WHERE company = 'Wordy'`).run(ago(5));
  db.closeDb();

  const dueAll = await call("due_follow_ups");
  const due = dueAll.items.filter((r: any) => r.company === "Wordy");
  assert.equal(due.length, 3);
  assert.equal(dueAll.byKind.send_or_close, 3);
  assert.equal(dueAll.total, dueAll.items.length);
  for (const r of due) {
    assert.ok(r.notes.length <= 200 && r.notesTruncated === true, "notes clamped and flagged");
    assert.equal(r.kind, "send_or_close");
    assert.ok(r.message && r.suggestion && r.person && r.channel && typeof r.daysSinceTouch === "number");
    assert.equal(r.sentAt, undefined, "only the compact fields");
  }
  const two = await call("due_follow_ups", { limit: 2 });
  assert.equal(two.items.length, 2);
  assert.equal(two.total, dueAll.total, "total counts every row, not just the ones shown");
  assert.ok((await call("due_follow_ups", { kind: "propose_no_reply" })).items.every((r: any) => r.kind === "propose_no_reply"));
  const full = (await call("due_follow_ups", { detail: true })).items.find((r: any) => r.id === ids[0]);
  assert.ok(full.notes.length > 200 && full.notesTruncated === undefined && full.lastTouchAt);

  const listed = await call("list_outreach", { company: "Wordy" });
  assert.equal(listed.total, 3);
  assert.ok(listed.items.every((r: any) => r.notesTruncated && r.notes.length <= 200));
  const limited = await call("list_outreach", { company: "Wordy", limit: 2 });
  assert.equal(limited.items.length, 2);
  assert.equal(limited.total, 3);
  assert.equal((await call("list_outreach", { status: "draft", company: "Wordy" })).items.length, 3);
  const one = await call("list_outreach", { id: ids[1] });
  assert.equal(one.items.length, 1);
  assert.equal(one.items[0].person, "Ben Two");
  assert.ok(one.items[0].notes.length > 200, "one row by id comes in full");

  const { tools } = await client.listTools();
  for (const name of ["due_follow_ups", "list_outreach"]) assert.match(tools.find(t => t.name === name)!.description!, /detail/);
});

test("pipeline_summary counts OpenApply applications apart from imported history, as the dashboard does", async () => {
  const before = await call("pipeline_summary");
  const PAST = "greenhouse:pastco:1";
  db.upsertJobs([{ id: PAST, ats: "greenhouse", boardSlug: "pastco", company: "PastCo", title: "Solutions Engineer",
    location: "Remote", remote: true, url: "https://example.com/past", applyUrl: "https://example.com/past", description: "Old role." }]);
  db.setApplication(PAST, { status: "offer", submittedAt: ago(200), source: "history" });
  db.closeDb();
  const p = await call("pipeline_summary");
  assert.equal(p.counts.offer, before.counts.offer, "an imported offer is not counted as an OpenApply one");
  assert.equal(p.history.offer, (before.history?.offer ?? 0) + 1);
  assert.equal(p.counts.submitted, 13, "Acme plus the 12 aged-out roles");
  const { tools } = await client.listTools();
  assert.match(tools.find(t => t.name === "pipeline_summary")!.description!, /history/);
});

test("list_matches says when a posting is old enough that it may be closed", async () => {
  const OLD = "greenhouse:oldfde:1";
  db.upsertJobs([{ ...FDE[3], id: OLD, boardSlug: "oldfde", company: "Oldfde", url: "https://example.com/oldfde", applyUrl: "https://example.com/oldfde", postedAt: ago(80) }]);
  db.closeDb();
  const m = await call("list_matches", { limit: 20 });
  assert.equal(m.find((r: any) => r.id === OLD).age, "Posted 2 months ago, may be closed");
  assert.equal(m.find((r: any) => r.id === DELTA).age, undefined, "a posting from days ago has no note");
});

test("get_started lists what is waiting on the user, in the Today page's order, before looking for more roles", async () => {
  db.setApplication(GAMMA, { status: "filled" });
  db.setApplication(DELTA, { status: "needs_human" });
  const TODOJOB = "greenhouse:todoco:1";
  db.upsertJobs([{ id: TODOJOB, ats: "greenhouse", boardSlug: "todoco", company: "Todoco", title: "Solutions Engineer",
    location: "Remote", remote: true, url: "https://example.com/t", applyUrl: "https://example.com/t", description: "A role." }]);
  await savePack(TODOJOB, { resume: MASTER as any, resumePdf: OWN_PDF, answers: { "Why Todoco?": "TODO (Sam): your reason" } });
  db.closeDb();
  const sent = await call("log_outreach", { company: "Nudge", person: "Nora Nudge", channel: "email" });
  db.getDb().prepare("UPDATE outreach SET last_touch_at = ? WHERE id = ?").run(ago(10), sent.id);
  db.closeDb();

  const { next } = await call("get_started");
  const at = (re: RegExp) => next.findIndex((l: string) => re.test(l));
  const order = [/^Send 3 drafted messages: /, /^Review 1 filled application/, /^Write 1 answer\b.*1 pack/, /^Send 1 follow-up: Nora Nudge at Nudge/, /^Finish 1 form in the browser/, /list_matches/];
  const idx = order.map(at);
  assert.ok(idx.every(i => i >= 0), `every action is listed: ${JSON.stringify(next)}`);
  assert.deepEqual(idx, [...idx].sort((a, b) => a - b), "same order as the Today page, the generic line last");
  assert.match(next[idx[1]], /Gamma/);
  assert.match(next[idx[1]], /yes/);
  assert.match(next[idx[4]], /update_application/);
});

test("pipeline_summary ageOut proposes only OpenApply's own applications, never imported history", async () => {
  const OLD = "greenhouse:oldhist:1";
  db.upsertJobs([{ id: OLD, ats: "greenhouse", boardSlug: "oldhist", company: "OldHistCo", title: "Engineer",
    location: "Remote", remote: true, url: "https://example.com/oh", applyUrl: "https://example.com/oh", description: "Old role." }]);
  db.setApplication(OLD, { status: "submitted", submittedAt: ago(300), source: "history" });
  db.closeDb();
  const p = await call("pipeline_summary");
  assert.equal(p.history.submitted >= 1, true);
  assert.equal(p.ageOutTotal, 12, "the 12 aged-out OpenApply roles, not the imported one");
});

test("get_application_pack carries the pack's open questions, the same list save_application_pack returns", async () => {
  const id = "greenhouse:packs:2";
  db.upsertJobs([{ id, ats: "greenhouse", boardSlug: "packs", company: "Packs", title: "Solutions Engineer", location: "Remote", remote: true,
    url: "https://example.com/p2", applyUrl: "https://example.com/p2", description: "x" }]);
  db.closeDb();
  const saved = await call("save_application_pack", { job_id: id, resume: MASTER, resume_pdf: OWN_PDF, answers: { "Why Packs?": "TODO (Sam): your reason", "Notes?": "" } });
  const got = await call("get_application_pack", { job_id: id });
  assert.deepEqual(got.todos, saved.todos);
  assert.deepEqual(got.todos, ["Why Packs?", "Notes?"]);
  assert.ok(got.answers && got.resume, "the whole pack still comes back");
});
