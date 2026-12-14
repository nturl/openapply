import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FormField, Profile, Resume } from "../src/types.js";

process.env.OPENAPPLY_HOME = mkdtempSync(join(tmpdir(), "oa-fieldmap-"));
const { suggest, pickOptions, toDate } = await import("../src/apply/fieldmap.js");

// The real option lists from Motive's live Greenhouse form (boards-api.greenhouse.io gomotive/jobs/8693228002?questions=true).
const AI_EXPERIENCE = [
  "I use AI tools daily as part of my professional job duties for my employer, but don't teach others.",
  "I use AI tools daily as part of my professional job duties for my employer, and I teach others.",
  "I do not use AI at work, but I regularly use it in my personal life. I'd love to learn more.",
  "I use AI tools at work, but only occasionally or weekly. I'd love to learn more.",
  "I do not use AI tools in my work or personal life. I am opening to learning",
];
const TANGIBLE = ["Career Growth", "Work-life Balance", "Remote Work", "Leadership", "Compensation", "Benefits", "PTO", "Career Stability", "Culture", "Company Outlook"];
const DEGREES = ["Associate's Degree", "Bachelor's Degree", "Doctor of Medicine (MD)", "Doctor of Philosophy (PhD)", "Engineer's Degree", "High School Diploma", "Juris Doctor (JD)", "Master of Business Administration (MBA)", "Master's Degree", "N/A - Did Not Complete", "Other", "Trade School / Vocational Program"];
const DISCIPLINES = ["Accounting", "Business", "Chemistry", "Computer Science", "Economics", "Engineering", "Information Systems", "Law", "Naval Science", "Political Science", "Science", "Social Science", "Social Sciences", "Statistics & Decision Theory"];

const checkbox = (label: string, options: string[]): FormField => ({ key: "q[]", label, type: "checkbox", required: true, options });
const ask = (f: FormField, answer: string, profile?: Profile) => suggest(f, { answers: { [f.label]: answer }, files: {}, profile })?.value;

test("multi-select: an answer equal to one option picks exactly that option, commas and all", () => {
  const f = checkbox("Which statement best describes your current experience with AI?", AI_EXPERIENCE);
  assert.equal(ask(f, AI_EXPERIENCE[1]), AI_EXPERIENCE[1]);
  assert.equal(ask(f, AI_EXPERIENCE[0]), AI_EXPERIENCE[0]);
  assert.equal(ask(f, AI_EXPERIENCE[3]), AI_EXPERIENCE[3]);
  assert.equal(ask(f, AI_EXPERIENCE[1].replace(/\.$/, "")), AI_EXPERIENCE[1], "punctuation and case do not matter");
  assert.deepEqual(pickOptions(AI_EXPERIENCE, AI_EXPERIENCE[1]), [AI_EXPERIENCE[1]]);
});

test("multi-select: a list picks each option, even when an option contains commas", () => {
  const ai = checkbox("Which statement best describes your current experience with AI?", AI_EXPERIENCE);
  assert.equal(ask(ai, `${AI_EXPERIENCE[1]}, ${AI_EXPERIENCE[3]}`), `${AI_EXPERIENCE[1]}, ${AI_EXPERIENCE[3]}`);
  assert.deepEqual(pickOptions(AI_EXPERIENCE, `${AI_EXPERIENCE[3]} | ${AI_EXPERIENCE[0]}`), [AI_EXPERIENCE[3], AI_EXPERIENCE[0]]);
  const tangible = checkbox("What tangible factors are most important to you when considering a job opportunity?", TANGIBLE);
  assert.equal(ask(tangible, "Career Growth, Compensation, Remote Work"), "Career Growth, Compensation, Remote Work");
  assert.equal(ask(tangible, "remote work; PTO"), "Remote Work, PTO");
  assert.equal(ask(tangible, "Career Growth"), "Career Growth");
});

test("multi-select: a partial piece never picks a different option", () => {
  const f = checkbox("Which statement best describes your current experience with AI?", AI_EXPERIENCE);
  // Half of an option (cut at its comma) fits two options equally: no pick, so the form reports a blank.
  assert.equal(ask(f, "I use AI tools daily as part of my professional job duties for my employer"), undefined);
  assert.equal(ask(f, "I use AI tools"), undefined, "three options start this way");
  assert.deepEqual(pickOptions(AI_EXPERIENCE, "I use AI tools daily as part of my professional job duties for my employer, and I teach others"), [AI_EXPERIENCE[1]]);
});

test("multi-select: an answer worded differently from the options picks one option only when it is clear, else none", () => {
  const f = checkbox("Which statement best describes your current experience with AI?", AI_EXPERIENCE);
  // the option minus its trailing sentence, or cut off after its first clause, still names exactly one option
  assert.equal(ask(f, "I do not use AI at work, but I regularly use it in my personal life."), AI_EXPERIENCE[2]);
  assert.equal(ask(f, "I do not use AI at work"), AI_EXPERIENCE[2]);
  assert.equal(ask(f, "I use AI tools at work, but only occasionally or weekly."), AI_EXPERIENCE[3]);
  // an option's word inside a sentence is not a pick
  assert.deepEqual(pickOptions(["Other", "Python, Go", "Rust"], "I work in Rust and other things"), []);
  assert.deepEqual(pickOptions(["Other", "Python, Go", "Rust"], "Rust and Other"), ["Rust", "Other"]);
  // the plain option is not ticked when the answer is the longer option reworded
  assert.deepEqual(pickOptions(["Yes", "Yes, and I will relocate", "No"], "Yes, I will relocate"), ["Yes, and I will relocate"]);
});

test("education: school, degree and discipline come from the profile; lists need the exact listed wording", () => {
  const profile: Profile = { firstName: "A", lastName: "B", email: "a@b.c", education: [{ school: "Columbia University", degree: "Bachelor's Degree", discipline: "Information Science", endYear: 2023 }] };
  const ctx = { answers: {}, files: {}, profile };
  const field = (label: string, type: FormField["type"], options?: string[]): FormField => ({ key: label, label, type, required: label !== "Start date year", options });
  const s = (f: FormField, c: typeof ctx = ctx) => suggest(f, c);
  assert.deepEqual(s(field("School", "combobox")), { value: "Columbia University", source: "profile" });
  assert.equal(s(field("Degree", "combobox", DEGREES))?.value, "Bachelor's Degree");
  assert.equal(s(field("End date year", "number"))?.value, "2023");
  assert.equal(s(field("Start date year", "number")), undefined, "no start year, nothing invented");
  // the listed wording, whatever the case, is taken; a different discipline never is
  const withDiscipline = (discipline: string) => ({ ...ctx, profile: { ...profile, education: [{ school: "X", discipline }] } });
  assert.equal(s(field("Discipline", "combobox", DISCIPLINES), withDiscipline("information systems"))?.value, "Information Systems");
  assert.equal(s(field("Discipline", "combobox", DISCIPLINES)), undefined, "Information Science is not Information Systems");
  for (const [list, want] of [[["Biochemistry", "Physics"], "Chemistry"], [["Econometrics", "Physics", "Law"], "Economics"], [["Neuropsychology", "Law"], "Psychology"], [["Mathematical Statistics", "Law"], "Mathematics"]] as const) {
    assert.equal(s(field("Discipline", "combobox", [...list]), withDiscipline(want)), undefined, `${want} is not ${list[0]}`);
  }
  // an unrelated question that merely mentions school is not the education block
  assert.equal(s(field("Why did you leave school?", "textarea")), undefined);
  assert.equal(suggest(field("School", "combobox"), { answers: {}, files: {}, profile: { ...profile, education: undefined } }), undefined);
});

test("education: a year the profile lacks stays blank and never falls through to the notice period", () => {
  const base: Profile = { firstName: "A", lastName: "B", email: "a@b.c", noticePeriod: "1-2 weeks" };
  const year = (label: string): FormField => ({ key: "k", label, type: "number", required: false });
  for (const education of [undefined, [{ school: "X", endYear: 2023 }]]) {
    const ctx = { answers: {}, files: {}, profile: { ...base, education } };
    assert.equal(suggest(year("Start date year"), ctx), undefined);
  }
  assert.equal(suggest(year("End date year"), { answers: {}, files: {}, profile: { ...base, education: [{ school: "X", startYear: 2019 }] } }), undefined);
  assert.equal(suggest({ key: "k", label: "Start date", type: "text", required: false }, { answers: {}, files: {}, profile: base })?.value, "1-2 weeks", "a real start-date question still gets the notice period");
});

test("date fields: a start-date answer becomes a real YYYY-MM-DD date, anything else waits for the user", () => {
  const wed = new Date(2026, 9, 21); // Wednesday 2026-10-21
  for (const [raw, want] of [
    ["1-2 weeks", "2026-11-04"], ["2 weeks", "2026-11-04"], ["two weeks' notice", "2026-11-04"], ["within 2 weeks", "2026-11-04"],
    ["1 to 2 weeks", "2026-11-04"], ["Immediately", "2026-10-21"], ["ASAP", "2026-10-21"],
    ["3 days", "2026-10-26"], // Saturday 10-24 moves to the Monday
    ["a month", "2026-11-20"],
    ["2026-11-15", "2026-11-15"], ["11/15/2026", "2026-11-15"], ["Nov 15, 2026", "2026-11-15"], ["November 15", "2026-11-15"], // a date given stays, Sunday or not
    ["Jan 5", "2027-01-05"],
  ] as const) assert.equal(toDate(raw, wed), want, raw);
  for (const raw of ["After my notice period", "Flexible", "13/01/2026", "Feb 30, 2027", "", "1-2"]) assert.equal(toDate(raw, wed), undefined, raw);

  const date: FormField = { key: "k", label: "When is the earliest you would want to start working with us?", type: "date", required: true };
  assert.match(ask(date, "1-2 weeks")!, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(ask(date, "1-2 weeks"), toDate("1-2 weeks"));
  assert.equal(ask(date, "After my notice period"), undefined, "a non-date answer is never typed into a date picker");
  const profile: Profile = { firstName: "A", lastName: "B", email: "a@b.c", noticePeriod: "2 weeks" };
  assert.equal(suggest(date, { answers: {}, files: {}, profile })?.value, toDate("2 weeks"), "the profile's notice period too");
});

test("relocation and office-day questions about a place take only a profile or saved answer that covers that place", async () => {
  const { commitmentPlace } = await import("../src/apply/fieldmap.js");
  const SF_OFFICE = "Are you willing to work from our office in San Francisco, California full-time, 3+ days a week?";
  const SF_RELOCATE = "If you are not located near San Francisco, California, are you willing to relocate if offered employment?";
  const NY = "I'm based in New York, so no relocation needed. I prefer hybrid but I'm open to being in person.";
  const yesNo = (label: string): FormField => ({ key: label, label, type: "select", required: true, options: ["Yes", "No"] });
  const text = (label: string): FormField => ({ key: label, label, type: "text", required: true });
  const profile: Profile = { firstName: "A", lastName: "B", email: "a@b.c", location: "New York, NY", savedAnswers: { "Willing to relocate": NY } };
  const ctx = { answers: {}, files: {}, profile };
  const willing = { ...ctx, profile: { ...profile, willingToRelocate: true } };
  // a generic yes or a New York answer never commits to San Francisco
  for (const c of [ctx, willing]) for (const f of [yesNo(SF_OFFICE), yesNo(SF_RELOCATE), text(SF_RELOCATE)]) assert.equal(suggest(f, c), undefined, f.label);
  const commute = { ...ctx, profile: { ...profile, savedAnswers: { "Open to commuting to the office": "Yes" } } };
  assert.equal(suggest(text("Are you open to commuting to our Austin office?"), commute), undefined);
  assert.equal(suggest(text("When can you start in Boston?"), { ...ctx, profile: { ...profile, noticePeriod: "1-2 weeks" } }), undefined);
  // a saved answer that names the place answers it; the New York one still answers New York
  const sf = { ...ctx, profile: { ...profile, savedAnswers: { "Willing to relocate": "Yes, happy to move to San Francisco" } } };
  assert.equal(suggest(yesNo(SF_RELOCATE), sf)?.value, "Yes");
  assert.equal(suggest(text("Are you willing to relocate to New York?"), ctx)?.value, NY);
  // a question that names no place: the job's city is the place, unless the job is remote
  assert.equal(suggest(yesNo("Are you willing to relocate?"), willing)?.value, "Yes");
  assert.equal(suggest(text("Are you willing to relocate?"), { ...ctx, job: { location: "Chicago", remote: false } }), undefined);
  assert.equal(suggest(yesNo("Are you willing to relocate?"), { ...willing, job: { location: "Chicago", remote: false } }), undefined);
  assert.equal(suggest(text("Are you willing to relocate?"), { ...ctx, job: { location: "New York, NY", remote: false } })?.value, NY);
  assert.equal(suggest(text("Are you willing to relocate?"), { ...ctx, job: { location: "United States", remote: true } })?.value, NY);
  assert.equal(suggest(text("Are you willing to relocate?"), { ...ctx, job: { location: "NYC", remote: false } })?.value, NY, "NYC is New York");
  // sponsorship and work authorization are never place commitments, whatever cities or start words they mention
  const auth = { ...ctx, profile: { ...profile, location: "Brooklyn, NY", needsSponsorship: false, workAuthorizedUS: true } };
  assert.equal(suggest(yesNo("Do you now, or will you in the future, require sponsorship for employment visa status (e.g., H-1B visa, etc.) or a visa extension in order to start or continue to work legally for Zyphra in the United States?"), auth)?.value, "No");
  assert.equal(suggest(yesNo("Are you legally authorized to work in the United States for Zyphra?"), auth)?.value, "Yes");
  assert.equal(commitmentPlace("Do you have any experience in mailroom operations, reprographics, imaging services, or other related office support roles?"), undefined, "office work is not an office location");
  // start dates and the user's own pack answers are unchanged
  assert.equal(suggest(text("When can you start working with Zyphra?"), { ...ctx, profile: { ...profile, savedAnswers: { "When can you start": "1-2 weeks" } } })?.value, "1-2 weeks");
  assert.equal(suggest(yesNo(SF_OFFICE), { ...ctx, answers: { [SF_OFFICE]: "Yes" } })?.value, "Yes");
});

test("work authorization: 'without sponsorship' questions, authorization before sponsorship, and other countries go to the user", () => {
  const yesNo = (label: string): FormField => ({ key: label, label, type: "select", required: true, options: ["Yes", "No"] });
  const base: Profile = { firstName: "A", lastName: "B", email: "a@b.c", workAuthorizedUS: true, needsSponsorship: false };
  const ctx = (profile: Profile) => ({ answers: {}, files: {}, profile });
  const WITHOUT = "Are you legally authorized to work in the United States without the need for employer sponsorship?";
  assert.equal(suggest(yesNo(WITHOUT), ctx(base))?.value, "Yes");
  assert.equal(suggest(yesNo(WITHOUT), ctx({ ...base, needsSponsorship: true }))?.value, "No");
  assert.equal(suggest(yesNo(WITHOUT), ctx({ ...base, workAuthorizedUS: false }))?.value, "No");
  assert.equal(suggest(yesNo("Are you authorized to work in the US? (Visa holders included)"), ctx(base))?.value, "Yes");
  // a sponsorship question that mentions work authorization is still about sponsorship
  assert.equal(suggest(yesNo("Will you now or in the future require visa sponsorship to obtain work authorization?"), ctx(base))?.value, "No");
  assert.equal(suggest(yesNo("Will you require sponsorship?"), ctx(base))?.value, "No");
  // the profile is about the US only: another country is the user's question, and a saved US answer does not fill it
  const saved = { ...base, savedAnswers: { "Are you legally authorized to work in the United States?": "Yes" } };
  for (const label of ["Are you legally authorized to work in Canada?", "Are you eligible to work in the United Kingdom?", "Do you have the right to work in the UK?",
    "Are you authorized to work in the EU?", "Will you require visa sponsorship to work in Europe?"]) {
    assert.equal(suggest(yesNo(label), ctx(saved)), undefined, label);
  }
});

test("fields about another person (referrer, emergency contact, reference, manager) never get the user's own details", () => {
  const text = (label: string): FormField => ({ key: label, label, type: "text", required: true });
  const profile: Profile = { firstName: "Jane", lastName: "Doe", email: "jane@example.com", phone: "910-337-5450", linkedin: "https://linkedin.com/in/jane" };
  const ctx = { answers: {}, files: {}, profile };
  for (const label of ["Referrer's email", "Referrer name", "Who referred you? Their email", "Emergency contact phone", "Emergency contact first name",
    "Emergency Contact Name", "Reference 1 email", "Reference phone number", "Manager's name", "Supervisor email", "Current manager LinkedIn"]) {
    assert.equal(suggest(text(label), ctx), undefined, label);
  }
  // how-did-you-hear wins over the LinkedIn profile lookup
  assert.equal(suggest(text("How did you hear about us? (LinkedIn, Twitter, friend)"), ctx)?.value, "Company website");
  const hear: FormField = { key: "h", label: "How did you hear about this job? (e.g. LinkedIn)", type: "select", required: true, options: ["LinkedIn", "Company website", "Friend"] };
  assert.equal(suggest(hear, ctx)?.value, "Company website");
  // the user's own fields still fill
  assert.equal(suggest(text("Email"), ctx)?.value, "jane@example.com");
  assert.equal(suggest(text("Phone"), ctx)?.value, "910-337-5450");
  assert.equal(suggest(text("LinkedIn Profile"), ctx)?.value, "https://linkedin.com/in/jane");
  assert.equal(suggest(text("First Name"), ctx)?.value, "Jane");
});

test("number fields get plain digits or nothing", () => {
  const num = (label: string): FormField => ({ key: label, label, type: "number", required: true });
  const withSalary = (salaryExpectation: string) => ({ answers: {}, files: {}, profile: { firstName: "A", lastName: "B", email: "a@b.c", salaryExpectation } as Profile });
  const SAL = "What are your salary expectations?";
  for (const [raw, want] of [["$180,000", "180000"], ["180k", "180000"], ["$140K-$180K base", "140000"], ["150000", "150000"], ["$1.5M", "1500000"]] as const) {
    assert.equal(suggest(num(SAL), withSalary(raw))?.value, want, raw);
  }
  assert.equal(suggest(num(SAL), withSalary("Open to discussing")), undefined);
  assert.equal(ask(num("Years of experience with Python"), "5+ years"), "5");
  assert.equal(ask(num("Years of experience with Python"), "Yes"), undefined);
});

const RELATIVES = "Do you have any family members or relatives currently employed by Acme? If yes, please provide their name and relationship.";
const NONCOMPETE = "Have you signed a non-compete with your current employer?";
const STREET = "Please provide your current permanent residence street address?";
const screening: Profile = {
  firstName: "Jane", lastName: "Doe", email: "jane@example.com", location: "Brooklyn, NY",
  address: { street: "12 Main St Apt 3", city: "Brooklyn", state: "NY", zip: "11211" }, nonCompete: false, relativesAtEmployers: false,
};
const RESUME = { name: "Jane Doe", contact: {}, education: [], experience: [{ company: "Globex Inc.", title: "PM", bullets: [] }] } as Resume;
const ACME = { company: "Acme", location: "New York, NY", remote: false };

test("routine screening questions answer from the profile: address, non-compete, relatives, worked here before", () => {
  const text = (label: string): FormField => ({ key: label, label, type: "text", required: true });
  const yesNo = (label: string): FormField => ({ key: label, label, type: "select", required: true, options: ["Yes", "No"] });
  const ctx = (profile: Profile, job: { company: string; location: string; remote: boolean } = ACME) => ({ answers: {}, files: {}, profile, resume: RESUME, job });
  assert.equal(suggest(text(STREET), ctx(screening))?.value, "12 Main St Apt 3, Brooklyn, NY 11211");
  assert.equal(suggest(text("Mailing address"), ctx(screening))?.value, "12 Main St Apt 3, Brooklyn, NY 11211");
  assert.equal(suggest(text("Address line 1"), ctx(screening))?.value, "12 Main St Apt 3");
  assert.equal(suggest(text("Zip code"), ctx(screening))?.value, "11211");
  assert.equal(suggest(text("Postal code"), ctx(screening))?.value, "11211");
  assert.equal(suggest(text("State"), ctx(screening))?.value, "NY");
  assert.equal(suggest(text("City"), ctx(screening))?.value, "Brooklyn");
  assert.equal(suggest(yesNo(NONCOMPETE), ctx(screening))?.value, "No");
  assert.equal(suggest(yesNo(NONCOMPETE), ctx({ ...screening, nonCompete: true }))?.value, "Yes");
  assert.equal(suggest(text(RELATIVES), ctx(screening))?.value, "No");
  assert.equal(suggest(text(RELATIVES), ctx({ ...screening, relativesAtEmployers: true })), undefined, "the user names them");
  // unset fields stay with the user, as before
  const bare: Profile = { firstName: "Jane", lastName: "Doe", email: "jane@example.com" };
  for (const label of [STREET, NONCOMPETE, RELATIVES, "Zip code"]) assert.equal(suggest(text(label), ctx(bare)), undefined, label);
  // worked here before: No unless an employer on the master resume is this company
  const BEFORE = "Have you previously worked for Acme?";
  assert.equal(suggest(yesNo(BEFORE), ctx(bare))?.value, "No");
  assert.equal(suggest(yesNo("Have you ever been employed by Acme or any of its subsidiaries?"), ctx(bare))?.value, "No");
  assert.equal(suggest(yesNo("Have you previously worked for this company?"), ctx(bare))?.value, "No");
  assert.equal(suggest(yesNo("Have you previously worked for Globex?"), ctx(bare, { company: "Globex", location: "NYC", remote: false })), undefined);
  assert.equal(suggest(yesNo("Have you previously worked at a startup?"), ctx(bare)), undefined, "not about this company");
  assert.equal(suggest(yesNo(BEFORE), { answers: {}, files: {}, profile: bare, job: ACME }), undefined, "no resume, no answer");
});

test("a saved screening answer covers the same question at every company; why-us and place questions keep their old matching", () => {
  const text = (label: string): FormField => ({ key: label, label, type: "text", required: true });
  const savedAnswers = {
    "Any relatives at Natera?": "No",
    "Are you a former employee of Natera?": "No",
    "Do you have experience with Salesforce?": "Yes",
    "Are you willing to relocate to Natera's San Francisco office?": "Yes",
  };
  const ctx = (job: { company: string; location: string; remote: boolean }) => ({ answers: {}, files: {}, profile: { firstName: "A", lastName: "B", email: "a@b.c", savedAnswers }, job });
  assert.equal(suggest(text("Any relatives at Acme?"), ctx(ACME))?.value, "No");
  assert.equal(suggest(text("Are you a former employee of Acme Labs?"), ctx({ ...ACME, company: "Acme Labs" }))?.value, "No");
  // a company that is also a product does not inherit another product's answer
  assert.equal(suggest(text("Do you have experience with HubSpot?"), ctx({ ...ACME, company: "HubSpot" })), undefined);
  // a place commitment still needs a saved answer that names the place
  assert.equal(suggest(text("Are you willing to relocate to Acme's Austin office?"), ctx({ ...ACME, location: "Austin" })), undefined);
});

test("with the screening fields set, a form asking these three questions seeds no TODO", async () => {
  const db = await import("../src/db.js");
  const profile = await import("../src/profile.js");
  const tailor = await import("../src/tailor.js");
  const job = { id: "greenhouse:acme:1", ats: "greenhouse" as const, boardSlug: "acme", company: "Acme", title: "PM", location: "New York, NY", remote: false, description: "x", url: "u", applyUrl: "u" };
  db.upsertJobs([job]);
  const q = (label: string, name: string) => ({ label, required: true, fields: [{ name, type: "input_text" }] });
  const form = { questions: [q("First Name", "first_name"), q(RELATIVES, "q1"), q(NONCOMPETE, "q2"), q(STREET, "q3")] };
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify(form))) as typeof fetch;
  try {
    profile.saveProfile(screening);
    profile.saveResume(RESUME);
    const brief = await tailor.tailoringBrief(job.id);
    assert.deepEqual(brief.formQuestions!.filter(x => x.needsAnswer).map(x => x.question), []);
    tailor.writePack(job.id, { jobId: job.id, resume: RESUME, answers: {}, warnings: [], createdAt: new Date().toISOString() });
    assert.deepEqual(await tailor.alignPack(job.id), []);
    // without them the three go back to the user as TODOs
    const { writeFileSync } = await import("node:fs");
    const { paths } = await import("../src/paths.js");
    writeFileSync(paths.profile, JSON.stringify({ firstName: "Jane", lastName: "Doe", email: "jane@example.com" }));
    assert.deepEqual((await tailor.alignPack(job.id)).sort(), [NONCOMPETE, RELATIVES, STREET].sort());
  } finally { globalThis.fetch = real; }
});

test("a preferred first name field gets the preferred name; legal name fields keep the legal name", () => {
  const text = (label: string): FormField => ({ key: label, label, type: "text", required: true });
  const profile: Profile = { firstName: "Samuel", lastName: "Rivera", preferredName: "Sam", email: "sam@example.com" };
  const s = (label: string, p: Profile = profile) => suggest(text(label), { answers: {}, files: {}, profile: p })?.value;
  assert.equal(s("Preferred First Name"), "Sam");
  assert.equal(s("Preferred name"), "Sam");
  assert.equal(s("First Name"), "Samuel");
  assert.equal(s("Legal first name"), "Samuel");
  assert.equal(s("Legal Name"), "Samuel Rivera");
  assert.equal(s("Full name"), "Samuel Rivera");
  // no preferred name on the profile: the first name is the name they go by
  assert.equal(s("Preferred First Name", { ...profile, preferredName: undefined }), "Samuel");
});

test("city questions get the city and state questions the state, from the address or else the location", () => {
  const text = (label: string): FormField => ({ key: label, label, type: "text", required: true });
  const CITY = "What city do you currently live in?", STATE = "What state do you currently live in?";
  const noAddress: Profile = { ...screening, address: undefined };
  const s = (label: string, profile: Profile, answers: Record<string, string> = {}) => suggest(text(label), { answers, files: {}, profile })?.value;
  // the pack answered the state question only: the city question must not take its "NY"
  assert.equal(s(CITY, screening, { [STATE]: "NY" }), "Brooklyn");
  assert.equal(s(STATE, screening, { [STATE]: "NY" }), "NY");
  assert.equal(s(CITY, noAddress, { [STATE]: "NY" }), "Brooklyn");
  assert.equal(s(STATE, noAddress), "NY");
  assert.equal(s("City", noAddress), "Brooklyn");
  assert.equal(s("State", noAddress), "NY");
  // the address wins over the location
  assert.equal(s(CITY, { ...screening, location: "Queens, NY" }), "Brooklyn");
  // a location with no state part gives no state
  assert.equal(s(STATE, { ...noAddress, location: "Berlin, Germany" }), undefined);
  // "city and state" still gets the whole location
  assert.equal(s("What city and state do you live in?", noAddress), "Brooklyn, NY");
});

test("a saved why-us answer fills only the same company's question, never another company's", () => {
  const text = (label: string): FormField => ({ key: label, label, type: "textarea", required: true });
  const s = (savedAnswers: Record<string, string>, label = "Why do you want to work at Acme?") =>
    suggest(text(label), { answers: {}, files: {}, profile: { firstName: "A", lastName: "B", email: "a@b.c", savedAnswers }, job: ACME })?.value;
  assert.equal(s({ "Why do you want to work at Globex?": "Globex builds the tools I already use." }), undefined, "names the wrong company");
  assert.equal(s({ "Why Globex?": "Globex builds the tools I already use." }, "Why Acme?"), undefined);
  assert.equal(s({ "Why do you want to work at Acme?": "Acme ships to hospitals." }), "Acme ships to hospitals.");
  assert.equal(s({ "Why do you want to work at Acme Labs?": "Acme ships to hospitals." }), "Acme ships to hospitals.");
  // a saved question that names no company: fine, unless its answer names a company another saved why-us question names
  assert.equal(s({ "Why do you want to work here?": "I want to build for clinicians." }), "I want to build for clinicians.");
  assert.equal(s({ "Why do you want to work here?": "Globex builds the tools I use.", "Why Globex?": "x" }), undefined);
  // screening answers still cover every company
  assert.equal(s({ "Any relatives at Globex?": "No" }, "Any relatives at Acme?"), "No");
});

test("a state list matches the state either way: NY picks New York, New York picks NY", () => {
  const select = (options: string[]): FormField => ({ key: "s", label: "What state do you currently live in?", type: "select", required: true, options });
  assert.equal(ask(select(["New Jersey", "New York", "Pennsylvania"]), "NY"), "New York");
  assert.equal(ask(select(["NJ", "NY", "PA"]), "New York"), "NY");
  assert.equal(ask(select(["NJ", "NY", "PA"]), "NY"), "NY");
  assert.equal(ask(select(["New Jersey", "Pennsylvania"]), "NY"), undefined, "never a neighbouring state");
});

test("employment block: the newest job fills company, title and dates; it never takes education, nor education work history", () => {
  const MONTH_LIST = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const resume = { name: "Sam Rivera", contact: {}, education: [], experience: [
    { company: "Globex", title: "Solutions Engineer", start: "2019-03", end: "01/2022", bullets: [] },
    { company: "Initech", title: "Forward Deployed Engineer", start: "Feb 2022", end: "Nov 2024", bullets: [] },
  ] } as Resume;
  const profile: Profile = { firstName: "Sam", lastName: "Rivera", email: "s@example.com", noticePeriod: "2 weeks", education: [{ school: "Example State University", startYear: 2012, endYear: 2016 }] };
  const f = (label: string, section?: FormField["section"], type: FormField["type"] = "text", options?: string[]): FormField => ({ key: label, label, type, required: true, section, options });
  const s = (field: FormField, r: Resume | undefined = resume) => suggest(field, { answers: {}, files: {}, profile, resume: r })?.value;
  assert.equal(s(f("Company name", "employment")), "Initech");
  assert.equal(s(f("Title", "employment")), "Forward Deployed Engineer");
  assert.equal(s(f("Start date month", "employment", "combobox", MONTH_LIST)), "February");
  assert.equal(s(f("Start date year", "employment")), "2022");
  assert.equal(s(f("End date month", "employment", "combobox", MONTH_LIST)), "November");
  assert.equal(s(f("End date year", "employment")), "2024");
  assert.equal(s(f("Current role", "employment", "checkbox", ["Current role"])), undefined, "an ended job is not current");
  // an open job: the current-role box, no end date
  const open = { ...resume, experience: [{ ...resume.experience[1], end: "Present" }, resume.experience[0]] } as Resume;
  assert.equal(s(f("Current role", "employment", "checkbox", ["Current role"]), open), "Yes");
  assert.equal(s(f("End date year", "employment"), open), undefined);
  assert.equal(s(f("Company name", "employment"), open), "Initech");
  // no work history: nothing, never the school's years or the notice period
  for (const l of ["End date year", "Start date year", "Start date month", "Company name"]) assert.equal(s(f(l, "employment"), { ...resume, experience: [] }), undefined, l);
  // the education block never takes work history or the notice period
  assert.equal(s(f("End date year", "education")), "2016");
  assert.equal(s(f("Start date year", "education")), "2012");
  assert.equal(s(f("Start date month", "education", "combobox", MONTH_LIST)), undefined);
  assert.equal(s(f("Company name", "education")), undefined);
});

test("saved answers cover start-date, pay-expectation and relocation questions in any of their usual wordings", () => {
  const savedAnswers = { "When can you start": "1-2 weeks", "Salary expectations": "$140K-$180K base",
    "Willing to relocate": "I'm based in New York, so no relocation needed." };
  const ctx = { answers: {}, files: {}, profile: { firstName: "A", lastName: "B", email: "a@b.c", savedAnswers }, job: { location: "New York, NY", remote: false } };
  const f = (label: string, type: FormField["type"] = "text", section?: FormField["section"]): FormField => ({ key: label, label, type, required: true, section });
  const s = (field: FormField) => suggest(field, ctx)?.value;
  for (const l of ["Earliest start date", "Start date", "If offered a position, what is your ideal start-date?"]) {
    assert.equal(s(f(l)), "1-2 weeks", l);
    assert.match(s(f(l, "date")) ?? "", /^\d{4}-\d{2}-\d{2}$/, `${l} as a date picker`);
  }
  for (const l of ["Compensation Requirements", "Do you have any initial compensation expectations?", "Salary expectations in $"]) assert.equal(s(f(l)), "$140K-$180K base", l);
  assert.equal(s(f("Are you willing to relocate?")), savedAnswers["Willing to relocate"]);
  // a number field keeps the digits rule; a pay question in another currency never takes a dollar answer
  assert.equal(s(f("Salary expectations in $", "number")), "140000");
  assert.equal(s(f("Expected salary (gross, in EUR)", "number")), undefined);
  assert.equal(s(f("Expected salary (gross, in EUR)")), undefined);
  // the Employment block's own start date is the resume's, never the notice period
  assert.equal(s(f("Start date month", "text", "employment")), undefined);
  assert.equal(s(f("Start date year")), undefined);
});

test("a yes/no 'are you located in <place>' question is never answered with the profile location", () => {
  const ctx = { profile: { firstName: "N", lastName: "T", email: "e", location: "New York, NY" } as any, answers: {}, files: {} };
  for (const label of ["Are you currently located in the Chicagoland area?", "Are you located in the Chicagoland area?"])
    assert.equal(suggest({ key: label, label, type: "text", required: true }, ctx), undefined, label);
  assert.equal(suggest({ key: "w", label: "Where are you currently located?", type: "text", required: true }, ctx)?.value, "New York, NY");
});

test("a question only for recent graduates gets N/A when the latest school end is more than N years back; unknown or recent stays open", () => {
  const GPA = "If you're less than 3 years out of school, what is your undergraduate GPA?";
  const f: FormField = { key: "q1", label: GPA, type: "text", required: true };
  const p = { firstName: "Jane", lastName: "Doe", email: "j@x.com" } as Profile;
  const r = (...ends: Array<string | undefined>) => ({ name: "Jane Doe", contact: {}, experience: [], education: ends.map(end => ({ school: "State U", end })) }) as Resume;
  const go = (field: FormField, resume?: Resume, profile: Profile = p) => suggest(field, { answers: {}, files: {}, profile, resume })?.value;
  assert.equal(go(f, r("May 2012")), "N/A");
  assert.equal(go(f, r("2010", "2012")), "N/A");
  assert.equal(go({ ...f, label: "If you graduated within the last 2 years, what was your GPA?" }, r("2012")), "N/A");
  assert.equal(go(f, r("2010", "2099")), undefined, "the latest school end is recent");
  assert.equal(go(f, r("Present")), undefined, "still in school");
  assert.equal(go(f, r(undefined)), undefined, "end date unknown: the user answers");
  assert.equal(go(f, undefined), undefined, "no resume: the user answers");
  assert.equal(go(f, r(), { ...p, education: [{ school: "State U", endYear: 2012 }] }), "N/A", "the profile's education block counts too");
  assert.equal(go({ ...f, label: "What is your undergraduate GPA?" }, r("2012")), undefined, "not conditional: never N/A");
});
