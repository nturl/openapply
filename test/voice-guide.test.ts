import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "oa-voice-guide-"));
process.env.OPENAPPLY_HOME = HOME;
delete process.env.OPENAPPLY_VOICE_GUIDE;
const { neverPhrases, neverUsed, voiceFix, voiceGuide } = await import("../src/voice-guide.js");
const { voiceCheck } = await import("../src/truth.js");

const GUIDE = `# How Sam writes

Short. Ask first.

## Never
- "I was wondering if", "circle back"
- Outreach: "acquired by Initrode", "ex-Globex"
- Answers: "wear many hats"
- Semicolons in a short note (no quotes here, so nothing is enforced)

## Golden lines
- "Would you have 15 mins for a quick call?"
`;
const withGuide = (fn: () => void) => { writeFileSync(join(HOME, "voice.md"), GUIDE); try { fn(); } finally { rmSync(join(HOME, "voice.md")); } };

test("never section: quoted phrases only, scoped by the bullet's label, nothing from other sections", () => {
  assert.deepEqual(neverPhrases(GUIDE), [
    { phrase: "I was wondering if" }, { phrase: "circle back" },
    { phrase: "acquired by Initrode", only: "outreach" }, { phrase: "ex-Globex", only: "outreach" },
    { phrase: "wear many hats", only: "answer" },
  ]);
  assert.deepEqual(neverPhrases("# Voice\n- \"quoted but not under Never\""), []);
  assert.deepEqual(neverPhrases(undefined), []);
});

test("neverUsed: whole words, any case, curly quotes, and a scoped phrase only where it applies", () => {
  const list = neverPhrases(GUIDE);
  assert.deepEqual(neverUsed("Hi Dana, I WAS  wondering if you had a minute.", "outreach", list), ["I was wondering if"]);
  assert.deepEqual(neverUsed("I started at Globex (acquired by Initrode).", "outreach", list), ["acquired by Initrode"]);
  assert.deepEqual(neverUsed("I started at Globex (acquired by Initrode).", "answer", list), [], "an outreach-only phrase is fine in a form answer");
  assert.deepEqual(neverUsed("We circled back twice.", "outreach", list), [], "a different word form is not the phrase");
  assert.deepEqual(neverUsed("I like to wear many hats.", "answer", list), ["wear many hats"]);
  assert.deepEqual(neverUsed("I'm ex-Globex.", "outreach", [...list, { phrase: "Globex" }]), ["ex-Globex"], "the longer phrase speaks for the shorter one inside it");
});

test("voiceCheck reads the user's never list from voice.md and says where it came from", () => withGuide(() => {
  assert.ok(voiceGuide()?.includes("How Sam writes"));
  const w = voiceCheck("Hi Dana, I was wondering if you'd chat. I'm ex-Globex.", "Acme", "outreach");
  assert.ok(w.some(x => x.startsWith('Voice: "I was wondering if" is on your never list')), w.join("\n"));
  assert.ok(w.some(x => x.includes('"ex-Globex"')));
  assert.deepEqual(voiceCheck("Yes. I worked at Globex (acquired by Initrode) for two years.", undefined, "answer"), []);
}));

test("voiceCheck: the built-in never list (dashes and exclamation marks in a message, honestly, model phrases, leftovers)", () => {
  const has = (text: string, part: string, use?: "outreach" | "answer" | "letter") =>
    assert.ok(voiceCheck(text, undefined, use).some(x => x.startsWith("Voice:") && x.includes(part)), `${part} in: ${text}`);
  has("Hi Dana — saw your post.", "dash in the message", "outreach");
  has("Saw the launch – congrats.", "dash in the message", "outreach");
  has("Great to meet you! Loved the talk! Let's chat!", "3 exclamation marks", "outreach");
  has("**Why me:** I ship.", "bold or a heading", "outreach");
  has("Honestly, I just like the product.", '"honestly"');
  has("The honest answer is that I like the product.", '"honestly"');
  has("I hope this message finds you well.", "finds you well");
  has("Please find attached my resume.", "Please find attached");
  has("Moreover, I led the launch.", "moreover");
  has("I want to drive impact from day one.", "drive impact");
  has("I'm confident that I can bring value.", "I am confident that I can");
  has("I honed my skills there.", "honed");
  has("Certainly! Here's a draft:\nHi Dana, saw your post.", "from the assistant");
  has("Hi [First Name], saw your post about [CONFIRM: topic].", "placeholder");
  has("I'm truly excited and genuinely impressed.", "2 intensifiers");
  // one soft word is fine, a date range is not a dash, and a pack answer keeps its dash note in truthCheck
  assert.deepEqual(voiceCheck("I truly enjoyed the talk. Could we speak for 15 minutes about the 2022–2024 rollout?", undefined, "outreach"), []);
  assert.deepEqual(voiceCheck("I ran billing — and support.", undefined, "answer"), []);
});

test("voiceFix: a model's dash becomes a comma, a leading Honestly is dropped, the rest is untouched", () => {
  assert.equal(voiceFix("I ran billing — and support."), "I ran billing, and support.");
  assert.equal(voiceFix("I ran billing—and support – for two years."), "I ran billing, and support, for two years.");
  assert.equal(voiceFix("Honestly, the product is why. To be honest, it is the team too."), "The product is why. It is the team too.");
  assert.equal(voiceFix("The honest answer is that I like hard problems."), "I like hard problems.");
  assert.equal(voiceFix("I like it, honestly, a lot. I do, honestly."), "I like it, a lot. I do.");
  assert.equal(voiceFix("Line one —\nline two"), "Line one\nline two");
  const clean = "Hi Dana,\n\nCould we talk for 15 minutes about the 2022–2024 rollout? I built two of these.\n\nBest,\nSam";
  assert.equal(voiceFix(clean), clean);
  assert.deepEqual(voiceCheck(voiceFix("Honestly — I like the product."), undefined, "outreach"), []);
});
