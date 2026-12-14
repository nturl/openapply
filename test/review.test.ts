import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewAnswers } from "../src/review.js";

const PROMPT_Q = "Prompt Engineering: How comfortable are you with writing prompts to get predictable, structured results from an AI model?";
const PAY_Q = "What is your target compensation (USD/Year)?";
const AGENTS_Q = "Workflow & Agent Building: How would you describe your experience building automated workflows or AI agents?";
const PROMPT_A = "Very comfortable. I write prompts for work that has to come out the same way each time, like lookups and code edits. I tested this directly. In a 380-run test, Claude Haiku 5.5 matched Sonnet 5.5 on 100/100 lookups and 60/60 edits, so I moved those tasks to the cheaper model. I only trust a prompt once it passes a test like that.";
const AGENTS_A = "I build these for my own work every day. I run a multi-model harness under Claude Code. A rules-based router sends each task to the right model by task type. At Globex I replaced 4+ hours a week of manual reporting with Metabase dashboards. I also set up Claude workflows for small-business clients.";
const profile = {
  avoidClaims: ["4+ hours", "small-business clients"],
  avoidNamesInProse: [{ name: "Globex", sayInstead: "my last full-time role" }],
} as any;

test("an answer shifted into the next field is caught, both where it sits and that the pay field has no answer", () => {
  const p = reviewAnswers({ "Full Legal Name": "Jane Q. Doe", [PAY_Q]: PROMPT_A, [PROMPT_Q]: "TODO (you): answer this form question" }, "Loadsmart");
  const pay = p.filter(x => x.question === PAY_Q).map(x => x.problem);
  assert.equal(pay.length, 1);
  assert.match(pay[0], /reads like the answer to "Prompt Engineering/);
  assert.equal(p.some(x => x.question === "Full Legal Name"), false);
});

test("a pay answer without a figure and a start answer without a time are problems; good ones are not", () => {
  const p = reviewAnswers({ [PAY_Q]: "Happy to talk about it", "When can you start?": "Whenever works" }, "Acme");
  assert.equal(p.length, 2);
  assert.deepEqual(reviewAnswers({ [PAY_Q]: "$140K-$180K base", "When can you start?": "In two weeks" }, "Acme"), []);
});

test("avoid-list claims and names kept out of prose are problems", () => {
  const p = reviewAnswers({ [AGENTS_Q]: AGENTS_A, [PROMPT_Q]: PROMPT_A }, "Loadsmart", profile).map(x => x.problem);
  assert.ok(p.some(x => /"4\+ hours" is on your avoid list/.test(x)));
  assert.ok(p.some(x => /"small-business clients" is on your avoid list/.test(x)));
  assert.ok(p.some(x => /Names Globex: say "my last full-time role"/.test(x)));
  assert.equal(p.filter(x => /reads like/.test(x)).length, 0, "answers in the right fields are not flagged as shifted");
});

test("a figure the user saved as their own answer (a pay range) is not an avoid-list problem", () => {
  const p = reviewAnswers({ "What are your salary expectations?": "$140K-$180K base" }, "Acme",
    { avoidClaims: ["$180K"], savedAnswers: { "What are your salary expectations?": "$140K-$180K base" } } as any);
  assert.deepEqual(p, []);
});

test("no false alarms: a values story next to an in-office yes/no, and Globex in a list of employers", () => {
  const values = "Please give an example from your professional experience that aligns with one or more of our cultural values:";
  const office = "Are you able and excited to join us for in person, collaborative working sessions in office 3 days / week?";
  const story = "Own: This year I ran a hands-on AI setup session for a posture-therapy clinic. We set up Granola for their meeting notes and the director rebuilt it alone the next day, working from a blank PC.";
  assert.deepEqual(reviewAnswers({ [values]: story, [office]: "Yes" }, "Writer"), []);
  assert.deepEqual(reviewAnswers({ "Optional: Headline companies you've worked for": "Initech (acquired by Hooli), Globex" }, "Omnea", profile), []);
});
