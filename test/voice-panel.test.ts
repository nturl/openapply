import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./offline.js";

const home = mkdtempSync(join(tmpdir(), "oa-panel-"));
process.env.OPENAPPLY_HOME = home;
const db = await import("../src/db.js");
const o = await import("../src/outreach.js");
const { saveProfile } = await import("../src/profile.js");
const panel = await import("../src/voice-panel.js");
const lessons = await import("../src/lessons.js");
const { voiceBlock } = await import("../src/voice.js");
const { startServer } = await import("../src/server/http.js");

const ID = "greenhouse:acme:7";
db.upsertJobs([{ id: ID, ats: "greenhouse" as const, boardSlug: "acme", company: "Acme", title: "Forward Deployed Engineer",
  location: "NYC", remote: false, description: "Own customer integrations end to end.", url: "https://x", applyUrl: "https://x" }]);
saveProfile({ firstName: "Jordan", lastName: "Reyes", email: "jordan@example.com", eeo: {}, targets: { titles: [] } } as any);

const GOOD = "Hi Pat, I just applied for the Forward Deployed Engineer role on your team. Any chance you'd share what a good first month looks like in that seat? Regardless, would love to connect.";
const FLAT = "Hi Pat, I applied for the FDE role at Acme and think I'd be a great fit. Would love to connect.";

/** A fake provider: judges score by the message they see, the drafter returns GOOD, the lesson model returns one lesson. */
function fakeDeps(calls: string[] = []) {
  return {
    hasClaude: () => true, env: {},
    stream: async function* (req: any) {
      const sys: string = req.system;
      if (/turn one change the user made/.test(sys)) { calls.push("lesson"); yield '{"lessons": [{"lesson": "Ask one question about their own seat, not about fit", "why": "great fit -> first month"}]}'; return; }
      if (/Reply with JSON only, no prose/.test(sys)) {
        calls.push("judge");
        const msg = /<message>\n([\s\S]*?)\n<\/message>/.exec(req.context)?.[1] ?? "";
        yield msg.includes("first month") ? '{"score": 9, "why": "Plain and easy to answer.", "fixes": []}' : 'Sure. {"score": 6, "why": "Generic.", "fixes": ["Ask about their first month"]}';
        return;
      }
      calls.push("draft");
      yield `Tighter.\n\`\`\`message\n${GOOD}\n\`\`\``;
    },
  };
}

test("rule caps: length, a call ask, a sign-off on a DM, naming the tool, two questions", () => {
  const li = { channel: "LinkedIn", company: "Acme" };
  assert.deepEqual(panel.ruleBreaks(GOOD, li), []);
  assert.ok(panel.ruleBreaks("x".repeat(301), li).some(b => b.cap === 3 && /300/.test(b.rule)));
  assert.ok(panel.ruleBreaks("x".repeat(280), li).some(b => b.cap === 7));
  assert.ok(panel.ruleBreaks("Hi Pat, would you have 15 mins for a quick call?", li).some(b => /call/.test(b.rule)));
  assert.ok(panel.ruleBreaks("Hi Pat, short note.\nBest,\nJordan", li).some(b => /Signed off/.test(b.rule)));
  assert.equal(panel.ruleBreaks("Hi Pat, short note.\nBest,\nJordan", { channel: "email", company: "Acme" }).some(b => /Signed off/.test(b.rule)), false);
  assert.ok(panel.ruleBreaks("I built this with OpenApply.", li).some(b => b.cap === 3));
  assert.ok(panel.ruleBreaks("What is your stack? What is the team like?", li).some(b => /More than one question/.test(b.rule)));
  assert.ok(panel.ruleBreaks("Hi Pat — quick one.", li).some(b => /dash/.test(b.rule)));
});

test("judge replies are read leniently and bad ones dropped", () => {
  assert.deepEqual(panel.parseJudge('Here: {"score": 8.4, "why": "ok", "fixes": ["a", "b", "c"]}'), { score: 8, why: "ok", fixes: ["a", "b"] });
  assert.equal(panel.parseJudge("no json"), undefined);
  assert.equal(panel.parseJudge('{"score": 0}'), undefined);
});

test("grade: five judges, mean, kept with the text until the text changes", async () => {
  const d = o.draftOutreach({ company: "Acme", jobId: ID, person: "Pat", role: "Head of FDE", channel: "LinkedIn", message: FLAT });
  const calls: string[] = [];
  const g = await panel.gradeOutreach(d.id, {}, fakeDeps(calls));
  assert.equal(g.judges.length, 5);
  assert.equal(g.score, 6);
  assert.equal(g.passed, false);
  assert.equal(g.target, 9);
  assert.equal(calls.filter(c => c === "judge").length, 5);
  // the same text is not graded twice
  await panel.gradeOutreach(d.id, {}, fakeDeps(calls));
  assert.equal(calls.filter(c => c === "judge").length, 5);
  assert.equal(panel.withGrades([o.getOutreach(d.id)!])[0].grade?.score, 6);
  o.updateOutreach(d.id, { message: `${FLAT} Thanks.` });
  assert.equal(panel.withGrades([o.getOutreach(d.id)!])[0].grade, undefined);
});

test("revise loop: rewrites against the fixes until it scores 9, saves nothing", async () => {
  const d = o.draftOutreach({ company: "Acme", jobId: ID, person: "Ana", role: "Hiring Manager", channel: "LinkedIn", message: FLAT });
  const steps: string[] = [];
  const r = await panel.reviseOutreach(d.id, { onProgress: p => steps.push(`${p.stage}${p.round}`) }, fakeDeps());
  assert.equal(r.start.grade.score, 6);
  assert.equal(r.best.round, 1);
  assert.equal(r.best.text, GOOD);
  assert.equal(r.reached, true);
  assert.deepEqual(steps, ["grade0", "round0", "revise1", "tried1", "confirm1", "round1"]);
  assert.equal(o.getOutreach(d.id)!.message, FLAT, "nothing saved");
  // saving the panel's version shows its grade at once
  o.updateOutreach(d.id, { message: GOOD });
  assert.equal(panel.withGrades([o.getOutreach(d.id)!])[0].grade?.score, 9);
});

test("lessons: proposed from an edit once, kept only on the user's Keep, then read by every drafter", async () => {
  const calls: string[] = [];
  const change = { about: "LinkedIn to Pat at Acme", before: FLAT, after: GOOD };
  const made = await panel.proposeLessons(change, fakeDeps(calls));
  assert.equal(made.length, 1);
  assert.deepEqual(await panel.proposeLessons(change, fakeDeps(calls)), [], "the same change is not proposed twice");
  assert.equal(calls.filter(c => c === "lesson").length, 1);
  assert.equal(lessons.loadLessons().length, 0, "nothing kept before the user says so");
  assert.equal(voiceBlock("outreach").includes("outreach_lessons"), false);

  const kept = lessons.decideProposal(made[0].id, true, "Ask one question about their own seat");
  assert.deepEqual(kept.lessons, ["Ask one question about their own seat"]);
  assert.ok(existsSync(join(home, "lessons.md")));
  assert.match(readFileSync(join(home, "lessons.md"), "utf8"), /^# Outreach lessons[\s\S]*- Ask one question about their own seat\n$/);
  assert.match(voiceBlock("outreach"), /<outreach_lessons>\n- Ask one question about their own seat/);
  assert.equal(voiceBlock("answer").includes("outreach_lessons"), false);
  assert.deepEqual(o.outreachBrief("Acme").lessons, ["Ask one question about their own seat"]);
  assert.throws(() => lessons.decideProposal(made[0].id, false), /already kept/);

  // a "Not quite" reason teaches too; a duplicate of a kept lesson is not proposed again
  const again = await panel.proposeLessons({ about: "LinkedIn to Sam at Acme", before: FLAT, reason: "too generic" }, {
    ...fakeDeps(), stream: async function* () { yield '{"lessons": [{"lesson": "Ask one question about their own seat."}, {"lesson": "Name the team, not the company"}]}'; },
  });
  assert.deepEqual(again.map(p => p.lesson), ["Name the team, not the company"]);
  lessons.decideProposal(again[0].id, false);
  assert.equal(lessons.listProposals().length, 0);
  assert.deepEqual(lessons.loadLessons(), ["Ask one question about their own seat"]);
});

test("dashboard routes: grade, panel stream, lessons keep/drop, grades on the list", async () => {
  const srv = await startServer(0, { askDeps: fakeDeps() });
  try {
    const d = o.draftOutreach({ company: "Acme", jobId: ID, person: "Kim", role: "Engineering Manager", channel: "LinkedIn", message: FLAT });
    const h = { "content-type": "application/json", "x-openapply": "1" };
    const g = await (await fetch(`${srv.url}/api/outreach/${d.id}/grade`, { method: "POST", headers: h, body: "{}" })).json() as any;
    assert.equal(g.grade.score, 6);
    const list = await (await fetch(`${srv.url}/api/outreach`)).json() as any[];
    assert.equal(list.find(x => x.id === d.id).grade.score, 6);
    const lines = (await (await fetch(`${srv.url}/api/outreach/${d.id}/panel`, { method: "POST", headers: h, body: "{}" })).text()).trim().split("\n").map(l => JSON.parse(l));
    assert.ok(lines.some(l => l.progress));
    assert.equal(lines.at(-1).result.best.text, GOOD);
    const bad = await fetch(`${srv.url}/api/outreach/${d.id}/grade`, { method: "POST", headers: h, body: JSON.stringify({ target: "nudge" }) });
    assert.equal(bad.status, 409);

    // a hand edit proposes lessons in the background
    await fetch(`${srv.url}/api/outreach/${d.id}`, { method: "POST", headers: h, body: JSON.stringify({ message: "Hi Kim, what does your week look like on the FDE team? Would love to connect." }) });
    let ls: any;
    for (let i = 0; i < 50; i++) {
      ls = await (await fetch(`${srv.url}/api/lessons`)).json();
      if (ls.proposals.length) break;
      await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(ls.proposals.length, 1);
    const kept = await (await fetch(`${srv.url}/api/lessons/${ls.proposals[0].id}`, { method: "POST", headers: h, body: JSON.stringify({ keep: true }) })).json() as any;
    assert.equal(kept.status, "kept");
    const twice = await fetch(`${srv.url}/api/lessons/${ls.proposals[0].id}`, { method: "POST", headers: h, body: JSON.stringify({ keep: true }) });
    assert.equal(twice.status, 409);
  } finally { await srv.close(); }
});

test("every judge sees the notes the user marked good, so their own close is not graded as filler", async () => {
  const ok = o.draftOutreach({ company: "Acme", person: "Lou", role: "Recruiter", channel: "LinkedIn", message: GOOD });
  o.rateOutreach(ok.id, "good");
  const d = o.draftOutreach({ company: "Acme", jobId: ID, person: "Rae", role: "Recruiter", channel: "LinkedIn", message: FLAT });
  const seen: Array<{ system: string; context: string }> = [];
  const deps = { ...fakeDeps(), stream: async function* (req: any) { seen.push(req); yield '{"score": 7, "why": "ok", "fixes": []}'; } };
  await panel.gradeOutreach(d.id, {}, deps);
  assert.equal(seen.length, 5);
  for (const r of seen) assert.ok(r.context.includes(GOOD), "approved note in every judge's context");
  assert.equal(seen.filter(r => /never mark it down as stock or filler/.test(r.system)).length, 4, "the judges without the voice block get the rule");
});

test("wrong person: a founder or exec contact is flagged before any grade and caps the score; the rewrite is not asked to fix it", async () => {
  assert.match(panel.contactFlag({ role: "Founder and CEO (confirm spelling)", notes: "" })!.rule, /^Wrong person\? Founder and CEO: /);
  assert.equal(panel.contactFlag({ role: "Co-founder and CEO", notes: "12 employees, no hiring manager listed" }), undefined, "tiny startup");
  assert.equal(panel.contactFlag({ role: "CEO", notes: "He posted this exact role and asked people to DM him." }), undefined);
  assert.equal(panel.contactFlag({ role: "Head of FDE", notes: "" }), undefined);
  assert.equal(panel.contactFlag({ role: "Warm path to the CTO", notes: "" }), undefined);
  const d = o.draftOutreach({ company: "Acme", jobId: ID, person: "Max", role: "Founder and CEO", channel: "LinkedIn", message: GOOD, notes: "Backups: #2 Lee, Head of Solutions" });
  assert.match(panel.withGrades([o.getOutreach(d.id)!])[0].contactFlag!, /Wrong person/);
  const g = await panel.gradeOutreach(d.id, {}, fakeDeps());
  assert.equal(g.mean, 9);
  assert.equal(g.score, 5, "capped: a rewrite cannot fix who it goes to");
  assert.ok(!panel.reviseNotes(g).some(n => /Wrong person|Right person/.test(n)));
  await assert.rejects(panel.reviseOutreach(d.id, {}, fakeDeps()), /Change who it goes to first/);
  // a nudge has no contact judge
  const sent = o.draftOutreach({ company: "Acme", person: "Ivy", role: "CEO", channel: "LinkedIn", message: GOOD });
  o.updateOutreach(sent.id, { status: "sent" });
  o.updateOutreach(sent.id, { nudge: GOOD });
  const calls: string[] = [];
  const n = await panel.gradeOutreach(sent.id, { target: "nudge" }, fakeDeps(calls));
  assert.equal(n.judges.length, 4);
  assert.equal(n.breaks.length, 0);
});

test("rule caps: the job-search tool described in other words, and a mutual connection the notes don't show", () => {
  const li = { channel: "LinkedIn", company: "Acme" };
  assert.ok(panel.ruleBreaks("Hi Pat, I built a pipeline tool that scans my Gmail and nudges me to follow up.", li).some(b => b.cap === 3 && /job-search tool/.test(b.rule)));
  assert.ok(panel.ruleBreaks("Hi Pat, I built a CRM-style pipeline that sends me SMS nudges.", li).some(b => b.cap === 3));
  assert.ok(panel.ruleBreaks("Hi Pat, Eve Miller is a mutual connection.", li).some(b => b.cap === 4 && /mutual/.test(b.rule)));
  assert.equal(panel.ruleBreaks("Hi Pat, Eve Miller is a mutual connection.", { ...li, notes: "Mutual connection: Eve Miller" }).some(b => /mutual/.test(b.rule)), false);
  assert.equal(panel.ruleBreaks("Hi Pat, Eve Miller is a mutual connection.", { ...li, role: "Head of Talent (2nd-degree via Eve Miller)" }).some(b => /mutual/.test(b.rule)), false);
  assert.deepEqual(panel.ruleBreaks(GOOD, li), []);
});

test("Ask AI runs every version it writes through the panel before it is final, with the score on the block", async () => {
  const d = o.draftOutreach({ company: "Acme", jobId: ID, person: "Lee", role: "Engineering Manager", channel: "LinkedIn", message: FLAT });
  const calls: string[] = [];
  const base = fakeDeps(calls);
  let drafts = 0;
  // the first Ask reply offers a flat version and a good one; the panel's rewrite of the flat one comes back good
  const deps = { ...base, stream: async function* (req: any) {
    if (/Reply with JSON only|turn one change/.test(req.system)) { yield* base.stream(req); return; }
    calls.push("draft");
    yield drafts++ === 0 ? `Two takes.\n\`\`\`message\n${FLAT}\n\`\`\`\n\`\`\`message\n${GOOD}\n\`\`\`` : `Tighter.\n\`\`\`message\n${GOOD}\n\`\`\``;
  } };
  const evs: any[] = [];
  for await (const e of panel.askOutreachPanel(d.id, [{ role: "user", content: "Bad message, do better" }], {}, deps as any)) evs.push(e);
  assert.ok(evs.some(e => e.text), "the reply streams first");
  assert.ok(evs.some(e => /panel is checking these 2 versions/.test(e.status ?? "")));
  assert.ok(evs.some(e => /Version 1 is at 6\/10: rewriting/.test(e.status ?? "")));
  const fin = evs.at(-1);
  // both versions end on the same text, so they are shown once
  assert.equal(fin.panel.length, 1);
  assert.deepEqual(fin.panel.map((p: any) => [p.from, p.score, p.rounds, p.passed]), [[6, 9, 1, true]]);
  assert.equal(fin.panel[0].judges.length, 5);
  const blocks = [...fin.final.matchAll(/```message score=([\d.]+)\n([\s\S]*?)\n```/g)];
  assert.deepEqual(blocks.map(m => [m[1], m[2]]), [["9", GOOD]]);
  assert.equal(o.getOutreach(d.id)!.message, FLAT, "nothing saved until the user picks");

  // a note to a flagged contact is graded, never rewritten
  const ceo = o.draftOutreach({ company: "Acme", jobId: ID, person: "Max", role: "Founder and CEO", channel: "LinkedIn", message: FLAT });
  drafts = 0; calls.length = 0;
  const evs2: any[] = [];
  for await (const e of panel.askOutreachPanel(ceo.id, [{ role: "user", content: "again" }], {}, deps as any)) evs2.push(e);
  assert.equal(calls.filter(c => c === "draft").length, 1, "no rewrite rounds");
  assert.ok(evs2.at(-1).panel[0].score <= 5);
  assert.ok(evs2.at(-1).panel[0].breaks.some((b: string) => /Wrong person/.test(b)));

  // the dashboard route streams the same events as ndjson
  const srv = await startServer(0, { askDeps: deps as any });
  try {
    drafts = 0;
    const res = await fetch(`${srv.url}/api/outreach/${d.id}/ask`, { method: "POST", headers: { "content-type": "application/json", "x-openapply": "1" }, body: JSON.stringify({ messages: [{ role: "user", content: "better" }] }) });
    const lines = (await res.text()).trim().split("\n").map(l => JSON.parse(l));
    assert.ok(lines.some(l => l.status));
    assert.ok(lines.find(l => l.final)?.final.includes("score=9"));
    assert.ok(lines.at(-1).done);
  } finally { await srv.close(); }
});

test("rule caps: the job-search tool under another name, and a mutual connection the row's notes never mention", async () => {
  const { ruleBreaks } = await import("../src/voice-panel.js");
  const { OUTREACH_ASK_SYSTEM, NUDGE_ASK_SYSTEM } = await import("../src/ask.js");
  const row = { channel: "LinkedIn", company: "Acme", notes: "Found on the team page." };
  const tool = ruleBreaks("Hi Sam, I built a pipeline tool that scans my Gmail and nudges me. What does your week look like?", row);
  assert.ok(tool.some(b => /job-search tool/.test(b.rule) && b.cap === 3), JSON.stringify(tool));
  const mutual = ruleBreaks("Hi Sam, our mutual connection Eve Miller said you run onboarding. What breaks most?", row);
  assert.ok(mutual.some(b => /mutual connection/.test(b.rule) && b.cap === 4));
  assert.ok(!ruleBreaks("Hi Sam, our mutual connection Eve Miller said you run onboarding. What breaks most?", { ...row, notes: "Mutual: Eve Miller, ask her for the intro." }).some(b => /mutual/.test(b.rule)));
  assert.deepEqual(ruleBreaks("Hi Sam, I just applied for the PM role on your team. Any chance you'd share what a good first month looks like? Regardless, would love to connect.", row), []);
  for (const sys of [OUTREACH_ASK_SYSTEM, NUDGE_ASK_SYSTEM]) assert.match(sys, /Never name a mutual connection[\s\S]*never proof of work/);
});

test("revise loop: a cited fact counts only when it is in the fact bank, and the judges see it", () => {
  const records = "Set up AI intake workflows for a small medical clinic.\nBuilt a multi-model harness.";
  assert.equal(panel.citedFact("```message\nHi\n```\nFact: none", records), undefined);
  assert.equal(panel.citedFact("```message\nHi\n```\nFact: \"Set up AI intake workflows for a small medical clinic.\"", records), "Set up AI intake workflows for a small medical clinic.");
  assert.equal(panel.citedFact("```message\nHi\n```\nFact: Ran AI rollouts at a Fortune 500 bank", records), null);
  assert.equal(panel.citedFact("```message\nHi\n```", records), undefined);
  // a trimmed quote with an id in front still finds its line, in the records' own words
  assert.equal(panel.citedFact("```message\nHi\n```\nFact: c059: set up AI intake workflows for a medical clinic", records), "Set up AI intake workflows for a small medical clinic.");
});

test("revise loop: several tries a round, a made-up fact is not backed, a 9 must hold on a second grade, stops when it stalls", async () => {
  const { writeFileSync } = await import("node:fs");
  const bank = join(home, "facts.md");
  writeFileSync(bank, "Built a multi-model harness that compares answers across models.\n");
  writeFileSync(join(home, "ask.json"), JSON.stringify({ factBank: bank, panelPatience: 2 }));
  try {
    const d = o.draftOutreach({ company: "Acme", jobId: ID, person: "Lee", role: "Deployment Strategist", channel: "email", message: FLAT });
    const asks: string[] = [];
    let judged = 0;
    const deps = {
      hasClaude: () => true, env: {},
      stream: async function* (req: any) {
        if (/Reply with JSON only, no prose/.test(req.system)) {
          const msg = /<message>\n([\s\S]*?)\n<\/message>/.exec(req.context)?.[1] ?? "";
          const sawFact = /<sender_fact>/.test(req.context);
          // the harness version scores 9 the first time and 7 the second: a lucky grade that does not hold
          if (msg.includes("big bank")) { yield sawFact ? '{"score": 10, "why": "?", "fixes": []}' : '{"score": 4, "why": "Claims a bank rollout the materials do not show.", "fixes": ["Cut the bank claim"]}'; return; }
          if (msg.includes("harness")) { judged++; yield `{"score": ${sawFact && judged <= 5 ? 9 : 7}, "why": "ok", "fixes": ["Sharper question"]}`; return; }
          yield msg.includes("week") ? '{"score": 8, "why": "ok", "fixes": ["Add why you"]}' : '{"score": 6, "why": "Generic.", "fixes": ["Ask about their week"]}';
          return;
        }
        const ask = req.messages[0].content as string;
        asks.push(ask);
        if (/reason to answer this sender/.test(ask)) { yield "```message\nHi Lee, I built a multi-model harness and just applied. What does your week look like?\n```\nFact: Built a multi-model harness that compares answers across models."; return; }
        if (/exact seat/.test(ask)) { yield "```message\nHi Lee, I ran AI rollouts at a big bank. What does your week look like?\n```\nFact: Ran AI rollouts at a big bank"; return; }
        yield "```message\nHi Lee, I just applied for the role. What does your week look like?\n```\nFact: none";
      },
    };
    const events: string[] = [];
    const r = await panel.reviseOutreach(d.id, { onProgress: p => events.push(`${p.stage}${p.round}`) }, deps);
    assert.equal(r.start.grade.score, 6);
    // the card hears every graded try and every round's end as it happens
    assert.ok(events.includes("round0") && events.includes("tried1") && events.includes("round1") && events.includes("confirm1"), events.join(" "));
    // proof lines and seat questions are picked once, before the first round
    assert.deepEqual(asks.slice(0, 2).sort(), ["Pick the lines.", "Write the questions."]);
    assert.equal(asks.filter(a => a === "Pick the lines.").length, 1);
    assert.ok(asks.length >= 5 && asks.slice(2, 5).every(a => /This try:/.test(a)), "three angles in the first round");
    assert.ok(asks.some(a => /Versions already tried/.test(a)), "later rounds see what was tried");
    // a fact the bank does not hold is not shown to the judges as backed, so they grade the claim down
    assert.ok(!/big bank/.test(r.best.text), "an unbacked claim never wins");
    // the harness version's first 9 did not hold: averaged with the 7 it is an 8
    const harness = r.rounds.find(x => /harness/.test(x.text));
    assert.equal(harness?.grade.score, 8);
    assert.equal(r.reached, false);
    assert.ok(r.stopped === "stalled" || r.stopped === "no-rewrite", r.stopped);
    assert.ok(r.rounds.length <= 4, `stopped early, not after 8 rounds (${r.rounds.length - 1})`);
    assert.equal(o.getOutreach(d.id)!.message, FLAT, "nothing saved");
  } finally { writeFileSync(join(home, "ask.json"), "{}"); }
});

test("revise loop: web findings on the reader reach the drafter, the question options and the judges", async () => {
  const d = o.draftOutreach({ company: "Acme", jobId: ID, person: "Sam Ortiz", role: "Solutions Architect", channel: "LinkedIn", message: FLAT });
  const seen = { drafter: false, questions: false, judges: false };
  const deps = {
    hasClaude: () => true, env: {},
    stream: async function* (req: any) {
      const hit = /<reader_research>[\s\S]*Acme Pipelines[\s\S]*<\/reader_research>/.test(req.context);
      if (/Reply with JSON only, no prose/.test(req.system)) {
        const msg = /<message>\n([\s\S]*?)\n<\/message>/.exec(req.context)?.[1] ?? "";
        if (msg !== FLAT && hit) seen.judges = true;
        yield msg.includes("Pipelines") ? '{"score": 9, "why": "ok", "fixes": []}' : '{"score": 6, "why": "stock", "fixes": ["Tie it to their seat"]}';
        return;
      }
      const ask = req.messages[0].content as string;
      if (ask.startsWith("Write the questions")) { if (hit) seen.questions = true; yield "- How do you scope an Acme Pipelines rollout for a new data team?"; return; }
      if (ask === "Pick the lines.") { yield ""; return; }
      if (hit && /reader_research holds web findings/.test(ask)) seen.drafter = true;
      yield "```message\nHi Sam, I just applied for the FDE role at Acme. How do you scope an Acme Pipelines rollout for a new data team? Regardless, would love to connect.\n```\nFact: none";
    },
  };
  const research = async () => ({ id: d.id, person: "Sam Ortiz", company: "Acme", fetchedAt: new Date().toISOString(),
    items: [{ title: "Acme launches Acme Pipelines", url: "https://acme.example/news", date: "2026-11-02", text: "Acme Pipelines moves customer data into warehouses.", about: "company" as const }] });
  const steps: string[] = [];
  const r = await panel.reviseOutreach(d.id, { research, onProgress: p => steps.push(p.stage) }, deps);
  assert.ok(steps.includes("research"));
  assert.deepEqual(seen, { drafter: true, questions: true, judges: true });
  assert.equal(r.reached, true);
  assert.match(r.best.text, /Acme Pipelines/);
});

test("panel on every queued draft: saves only a better version, skips flagged contacts, reports why the rest fell short", async () => {
  const { panelAll, panelAllReport } = await import("../src/panel-batch.js");
  const a = o.draftOutreach({ company: "Beta", person: "Ann Lee", role: "Recruiter", channel: "LinkedIn", message: FLAT });
  const b = o.draftOutreach({ company: "Gamma", person: "Bo Kim", role: "Founder and CEO", channel: "LinkedIn", message: FLAT });
  const c = o.draftOutreach({ company: "Delta", person: "Cy Ng", role: "Engineer", channel: "LinkedIn", message: FLAT });
  const grade = (score: number) => ({ score, mean: score, target: 9, passed: score >= 9, judges: [{ id: "reader", name: "The person it's to", score, why: "stock question", fixes: [] }], breaks: [], length: 1, at: "" });
  const revise = (async (id: number) => {
    const start = { round: 0, text: FLAT, grade: grade(6) };
    const best = id === a.id ? { round: 2, text: GOOD, grade: grade(9) } : start;
    return { start, best, rounds: [start, best], reached: best.grade.passed, tried: 6, stopped: id === a.id ? "target" : "stalled" };
  }) as any;
  const rows = await panelAll({ save: true, ids: [a.id, b.id, c.id], revise });
  assert.equal(o.getOutreach(a.id)!.message, GOOD, "the better version is saved");
  assert.equal(o.getOutreach(c.id)!.message, FLAT, "no better version, nothing saved");
  assert.ok(rows.find(r => r.id === b.id)?.skipped, "a founder contact is skipped");
  const md = panelAllReport(rows);
  assert.match(md, /Ann Lee \(Beta\).*6 → 9, saved/);
  assert.match(md, /Cy Ng \(Delta\).*stock question/);
});

test("rule caps: a post nobody saw, a first-month question to a peer, a dropped personal intro", () => {
  const li = { channel: "LinkedIn", company: "Acme" };
  const peer = { ...li, role: "Forward Deployed Engineer", message: "Hi Al, fellow Riverside guy here. I just applied. What does your week look like? Regardless, would love to connect." };
  assert.ok(panel.ruleBreaks("Hi Al, saw your post on the MCP server. I just applied.", peer).some(b => /post of theirs/.test(b.rule)));
  assert.ok(!panel.ruleBreaks("Hi Al, saw your post on the MCP server.", { ...peer, notes: "Posted about the MCP server launch" }).some(b => /post of theirs/.test(b.rule)));
  assert.ok(!panel.ruleBreaks("Hi Al, saw your post on the MCP server.", peer, "message", "- [person] x (https://www.linkedin.com/posts/al-mcp): ...").some(b => /post of theirs/.test(b.rule)));
  assert.ok(panel.ruleBreaks("Any chance you'd share what a good first month looks like?", peer).some(b => /first-month/.test(b.rule)));
  assert.ok(!panel.ruleBreaks("Any chance you'd share what a good first month looks like?", { ...peer, role: "Head of FDE" }).some(b => /first-month/.test(b.rule)));
  assert.ok(panel.ruleBreaks("Hi Al, I just applied. What does your week look like?", peer).some(b => /personal way in/.test(b.rule)));
  assert.ok(!panel.ruleBreaks("Hi Al, fellow Riverside grad. What fills your week?", peer).some(b => /personal way in/.test(b.rule)));
});

test("a personal way in comes from the user's schools and personalTies, not a built-in list", () => {
  const re = panel.personalWayIn({ firstName: "A", lastName: "B", email: "a@b.c", education: [{ school: "University of Riverside" }, { school: "Lakeview College" }], personalTies: ["Go Otters"] } as any);
  for (const t of ["We both went to University of Riverside", "a Riverside grad", "Lakeview alum", "Go Otters!", "class of '19", "fellow engineer"]) assert.match(t, re, t);
  assert.doesNotMatch("Hi Al, I just applied.", re);
  assert.doesNotMatch("Columbia grad here", panel.personalWayIn({ firstName: "A", lastName: "B", email: "a@b.c" } as any), "no school is built in");
});
