import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./offline.js";

const home = mkdtempSync(join(tmpdir(), "oa-research-"));
process.env.OPENAPPLY_HOME = home;
const db = await import("../src/db.js");
const { companyResearch, researchSettings, researchSource, researchFile, keepItems, researchBlock, EXA_URL } = await import("../src/research.js");
const { panelDraft, PANEL, researchFor, askStatus, answerContext } = await import("../src/ask.js");
const { saveProfile, saveResume } = await import("../src/profile.js");

const ID = "greenhouse:acmeai:1";
db.upsertJobs([{ id: ID, ats: "greenhouse" as const, boardSlug: "acmeai", company: "Acme AI", title: "Forward Deployed Engineer",
  location: "NYC", remote: false, description: "Own customer deployments end to end.", url: "https://boards.greenhouse.io/acmeai/jobs/1", applyUrl: "https://x" }]);
saveResume({ name: "Jordan Reyes", contact: { email: "jordan@example.com" },
  experience: [{ company: "Globex", title: "Partnerships Lead", start: "2022", end: "2024", bullets: ["Ran 20+ partner integrations"] }], education: [], skills: [] } as any);
saveProfile({ firstName: "Jordan", lastName: "Reyes", avoidNamesInProse: [{ name: "Globex", sayInstead: "my last full-time role" }] } as any);

const exaReply = (results: object[]) => new Response(JSON.stringify({ results }), { status: 200, headers: { "content-type": "application/json" } });
const NOW = Date.parse("2026-12-09T12:00:00Z");

test("Exa research: two searches with the key, job boards and off-topic pages dropped, cached per company", async () => {
  const calls: any[] = [];
  const fetchFake = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, headers: init.headers, body });
    return exaReply(body.startPublishedDate ? [
      { title: "Acme AI raises $40M Series B", url: "https://news.example.com/acme-b", publishedDate: "2026-11-02T00:00:00.000Z", highlights: ["Acme AI raised a $40M Series B led by Example Ventures."] },
      { title: "Forward Deployed Engineer - Acme AI", url: "https://boards.greenhouse.io/acmeai/jobs/1", highlights: ["Acme AI is hiring"] },
      { title: "Unrelated", url: "https://other.example.com/x", highlights: ["Nothing about the company."] },
    ] : [
      { title: "Acme AI | Agents for claims teams", url: "https://acme.ai", highlights: ["Acme AI builds agents that process insurance claims."] },
      { title: "Acme AI raises $40M Series B", url: "https://news.example.com/acme-b", highlights: ["dupe"] },
    ]);
  }) as unknown as typeof fetch;
  const settings = researchSettings({}, { EXA_API_KEY: "exa-test" });
  assert.equal(researchSource(settings, false).source, "exa");
  const r = await companyResearch("Acme AI", { hint: "hiring a Forward Deployed Engineer", settings, canWebSearch: false }, { fetch: fetchFake, now: () => NOW });
  assert.equal(calls.length, 2);
  assert.ok(calls.every(c => c.url === EXA_URL && (c.headers as any)["x-api-key"] === "exa-test" && c.body.contents.highlights === true));
  assert.equal(calls.find(c => c.body.startPublishedDate)!.body.startPublishedDate.slice(0, 10), "2025-12-09");
  assert.equal(r?.source, "exa");
  assert.deepEqual(r!.items.map(i => i.url), ["https://news.example.com/acme-b", "https://acme.ai"]);
  assert.equal(r!.items[0].date, "2026-11-02");
  assert.ok(existsSync(researchFile("Acme AI")));
  // a redraft reuses the cache: no new search
  await companyResearch("Acme AI", { settings, canWebSearch: false }, { fetch: fetchFake, now: () => NOW + 86400e3 });
  assert.equal(calls.length, 2);
  // past researchMaxAgeDays it searches again
  await companyResearch("Acme AI", { settings: { ...settings, maxAgeDays: 1 }, canWebSearch: false }, { fetch: fetchFake, now: () => NOW + 3 * 86400e3 });
  assert.equal(calls.length, 4);
  const blockText = researchBlock(r);
  assert.match(blockText, /<company_research source="exa"[\s\S]*\$40M Series B[\s\S]*https:\/\/news\.example\.com\/acme-b/);
});

test("research falls back to the claude command's web search, and is off when asked", async () => {
  const settings = researchSettings({}, {});
  assert.equal(researchSource(settings, true).source, "claude-web");
  assert.match(researchSource(settings, false).reason ?? "", /Exa key/);
  assert.equal(researchSource(researchSettings({ research: "off", exaApiKey: "k" }, {}), true).source, undefined);
  assert.match(researchSource(researchSettings({ research: "exa" }, {}), true).reason ?? "", /EXA_API_KEY/);
  let prompt = "";
  const r = await companyResearch("Initech", { settings, canWebSearch: true }, { now: () => NOW, webSearch: async (_s, p) => {
    prompt = p;
    return 'Here you go: {"items":[{"title":"Initech launches TPS Cloud","url":"https://initech.example/blog/tps","date":"2026-10-01","facts":["Initech launched TPS Cloud for mid-market teams."]},{"title":"made up","url":"not a url","facts":["Initech x"]}]}';
  } });
  assert.match(prompt, /Company: Initech/);
  assert.deepEqual(r?.items.map(i => i.url), ["https://initech.example/blog/tps"]);
  assert.equal(r?.source, "claude-web");
  assert.equal(await companyResearch("Hooli", { settings: researchSettings({ research: "off" }, {}), canWebSearch: true }, {}), undefined);
});

test("keepItems keeps only pages about the company", () => {
  const kept = keepItems("Acme AI", [
    { title: "AcmeAI blog", url: "https://acmeai.com/blog", facts: ["New launch"] },
    { title: "Jobs", url: "https://www.linkedin.com/jobs/view/1", facts: ["Acme AI is hiring"] },
    { title: "Acme AI on Lever", url: "https://jobs.lever.co/acme", facts: ["Acme AI"] },
    { title: "Acme AI news", url: "https://n.example/a", facts: [] },
  ]);
  assert.deepEqual(kept.map(k => k.url), ["https://acmeai.com/blog"]);
});

test("the claude-cli web search turns on WebSearch for that run only", async () => {
  writeFileSync(join(home, "ask.json"), JSON.stringify({}));
  const script = `console.log(JSON.stringify({type:"stream_event",event:{type:"content_block_delta",delta:{type:"text_delta",text:'{"items":[{"title":"Umbrella news","url":"https://umbrella.example/n","facts":["Umbrella shipped v2."]}]}'}}}));console.log(JSON.stringify({type:"result"}))`;
  const runs: string[][] = [];
  const deps = { hasClaude: () => true, env: {}, spawn: (_c: string, a: string[], o: object) => { runs.push(a); return spawn(process.execPath, ["-e", script], o); } };
  const r = await researchFor("Umbrella", undefined, deps);
  assert.equal(r?.items[0].url, "https://umbrella.example/n");
  const args = runs[0];
  assert.ok(args[args.indexOf("--tools") + 1].split(",").includes("WebSearch"));
  assert.ok(args[args.indexOf("--allowedTools") + 1].split(",").includes("WebSearch"));
  assert.equal(askStatus(deps).research, "claude-web");
});

test("a Draft researches the company first, gives the drafter the research and the names to keep out, and returns the sources", async () => {
  const Q = "Why do you want to work at Acme AI?";
  db.kvSetJson(`formq:${ID}`, { at: Date.now(), fields: [] });
  const research = { company: "Acme AI", source: "exa" as const, fetchedAt: "2026-12-09T00:00:00.000Z",
    items: [{ title: "Acme AI raises $40M Series B", url: "https://news.example.com/acme-b", date: "2026-11-02", facts: ["Acme AI raised a $40M Series B."] }] };
  const contexts: string[] = [];
  const asked: string[] = [];
  const deps = { hasClaude: () => true, env: {}, research: async (c: string, hint?: string) => { asked.push(`${c}|${hint}`); return research; },
    stream: async function* (req: any) {
      const who = PANEL.find(p => req.system.startsWith(p.system))?.id ?? "drafter";
      if (who === "drafter") { contexts.push(req.context); yield "```answer\nAcme AI just raised a Series B to grow claims agents, and I want to help customers put those agents into production.\n```"; return; }
      yield "NO CHANGES";
    } };
  const seen: any[] = [];
  const r = await panelDraft(ID, Q, { rounds: 1, onProgress: p => seen.push(p) }, deps);
  assert.deepEqual(asked, ["Acme AI|hiring a Forward Deployed Engineer"]);
  assert.deepEqual(seen.slice(0, 2).map(p => p.stage), ["research", "draft"]);
  assert.match(contexts[0], /<company_research source="exa"[\s\S]*Series B/);
  assert.match(contexts[0], /<names_to_keep_out>[\s\S]*Never write "Globex"[\s\S]*my last full-time role/);
  assert.deepEqual(r.research?.items.map(i => i.url), ["https://news.example.com/acme-b"]);
  // research off: no research step, no block
  const off = await panelDraft(ID, Q, { rounds: 1 }, { ...deps, research: false as const });
  assert.equal(off.research, undefined);
  assert.doesNotMatch(await answerContext(ID, Q, { hasClaude: () => true, env: {} }), /company_research/);
});

test("a drafter that keeps naming a kept-out employer is caught: revised away, or flagged in the result", async () => {
  const Q = "Tell us about a time you shipped something customers relied on.";
  db.kvSetJson(`formq:${ID}`, { at: Date.now(), fields: [] });
  const named = "At Globex I ran 20+ partner integrations from discovery to production for customers.";
  const fixed = "In my last full-time role I ran 20+ partner integrations from discovery to production for customers.";
  const stream = (stubborn: boolean) => async function* (req: any) {
    const who = PANEL.find(p => req.system.startsWith(p.system))?.id ?? "drafter";
    if (who !== "drafter") { yield "NO CHANGES"; return; }
    const told = /Review check: Names Globex/.test(req.messages[0].content);
    yield "```answer\n" + (told && !stubborn ? fixed : named) + "\n```";
  };
  const good = await panelDraft(ID, Q, { rounds: 1 }, { hasClaude: () => true, env: {}, research: false as const, stream: stream(false) });
  assert.equal(good.answer, fixed);
  assert.deepEqual(good.problems, []);
  const bad = await panelDraft(ID, Q, { rounds: 1 }, { hasClaude: () => true, env: {}, research: false as const, stream: stream(true) });
  assert.match(bad.answer!, /Globex/);
  assert.match(bad.missing ?? "", /Names Globex: say "my last full-time role" instead/);
  assert.ok(readFileSync(join(home, "profile.json"), "utf8").includes("avoidNamesInProse"));
});

test("numbers from the fact bank pass in answers and the cover letter, never in resume bullets", async () => {
  const { truthCheck } = await import("../src/truth.js");
  const master = { name: "Jordan Reyes", experience: [{ company: "Globex", title: "Lead", start: "2022", end: "2024", bullets: ["Ran 20+ integrations"] }], education: [], skills: [] } as any;
  const tailored = { ...master, experience: [{ ...master.experience[0], bullets: ["Cut map requests 79%"] }] };
  const answers = { "What is an example of outstanding work?": "A $97.99 bill showed up; I cut those requests 79%. It got 3 of 10 on triage." };
  const facts = "Side project: first-month maps bill $97.99, Directions requests cut 79%. Haiku eval: 3 of 10 on inbox triage.";
  const without = truthCheck(master, "", tailored, undefined, answers, "", "");
  assert.ok(without.some(w => /New number "\$97\.99" in the answer/.test(w)));
  const withFacts = truthCheck(master, "", tailored, "My bill was $97.99.", answers, "", facts);
  assert.deepEqual(withFacts.filter(w => /in the answer|in the cover letter/.test(w)), []);
  assert.ok(withFacts.some(w => /New number "79%" in Globex bullet 1 is not in your master resume$/.test(w)), "the resume still answers to the master");
});

test("splitTodos keeps the text around TODO lines and the suggestion after 'Suggested:'", async () => {
  const { splitTodos } = await import("../src/ask.js");
  const a = splitTodos("Built it alone.\n\nTODO (Jordan): one sentence on what you learned from users.\n\nSecond one: the eval.");
  assert.equal(a.text, "Built it alone.\n\nSecond one: the eval.");
  assert.deepEqual(a.todos, ["one sentence on what you learned from users"]);
  const b = splitTodos("TODO (Jordan): confirm or replace with your own reason. Suggested: The context tax line. I run most work through Claude Code.");
  assert.equal(b.text, "The context tax line. I run most work through Claude Code.");
  assert.deepEqual(b.todos, ["confirm or replace with your own reason"]);
  assert.deepEqual(splitTodos("Plain answer."), { text: "Plain answer.", todos: [] });
});

test("a rewrite keeps the text around a TODO and passes the TODO on as something to fill", async () => {
  const { draftAnswer } = await import("../src/ask.js");
  let content = "";
  await draftAnswer(ID, "What is an example of outstanding work you've done?", { current: "Route Planner.\n\nTODO (Jordan): what you learned from users." },
    { hasClaude: () => true, env: {}, stream: async function* (req: any) { content = req.messages[0].content; yield "```answer\nx\n```"; } });
  assert.match(content, /My answer as it stands:\n"""\nRoute Planner\.\n"""/);
  assert.match(content, /- what you learned from users/);
  assert.doesNotMatch(content, /TODO \(Jordan\)/);
});

test("the voice panel's fact checker and its reviser see the company research Ask AI drafted with", async () => {
  const outreach = await import("../src/outreach.js");
  const panel = await import("../src/voice-panel.js");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(home, "research"), { recursive: true });
  const research = { company: "Acme AI", source: "exa" as const, fetchedAt: new Date().toISOString(),
    items: [{ title: "Acme AI raises $40M Series B", url: "https://news.example.com/acme-b", date: "2026-11-02", facts: ["Acme AI raised a $40M Series B."] }] };
  writeFileSync(researchFile("Acme AI"), JSON.stringify(research));
  const d = outreach.draftOutreach({ company: "Acme AI", jobId: ID, person: "Pat", role: "Head of Solutions", channel: "LinkedIn",
    message: "Hi Pat, I applied for the Forward Deployed Engineer role. Would love to connect." });
  const judged: Record<string, string> = {};
  const drafted: string[] = [];
  const deps = { hasClaude: () => true, env: {}, research: async () => research, stream: async function* (req: any) {
    const judge = panel.JUDGES.find(j => req.system.startsWith(j.system));
    if (judge) { judged[judge.id] = req.context; yield '{"score": 6, "why": "Generic.", "fixes": ["Ask about their own week"]}'; return; }
    drafted.push(req.context);
    yield "```message\nHi Pat, saw the Series B news. I applied for the Forward Deployed Engineer role: what does your team's week look like?\n```";
  } };
  await panel.reviseOutreach(d.id, { rounds: 1 }, deps);
  assert.match(judged.fit, /<company_research source="exa"[\s\S]*Series B/);
  assert.doesNotMatch(judged.slop, /company_research/, "judges that don't check facts don't need it");
  assert.match(drafted[0], /<company_research source="exa"[\s\S]*Series B/);
});
