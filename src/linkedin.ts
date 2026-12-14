import { linkedInJobId } from "./apply/detect.js";
import { LINKEDIN_PREFIX } from "./apply/linkedin-pace.js";
import * as db from "./db.js";
import { priorFields, type PriorApplication } from "./prior.js";
import { detectRemote, parseSalary } from "./text.js";
import type { Application, Job } from "./types.js";

export interface LinkedInJobInput {
  /** The LinkedIn job URL: /jobs/view/<id>, or a search page with currentJobId=<id>. */
  url: string;
  company: string;
  title: string;
  location?: string;
  /** The posting text as shown on LinkedIn, when the agent read it. */
  description?: string;
}

/**
 * Add a LinkedIn posting to OpenApply, so it can get a pack and an Easy Apply fill like any board posting. LinkedIn
 * is not synced (its pages need a signed-in browser), so the agent reads the company, title and text off the page.
 * The job is `other:linkedin:<LinkedIn id>`; adding it again refreshes it. Returns any earlier application to the same
 * company and a similar title (the same role is often posted on LinkedIn and on the company's own board).
 */
export function addLinkedInJob(input: LinkedInJobInput): { job: Job; created: boolean; application?: Application; priorApplications: PriorApplication[]; warning?: string } {
  const nativeId = linkedInJobId(input.url ?? "");
  if (!nativeId) throw new Error(`Not a LinkedIn job URL: ${input.url}. Use the job's page, like https://www.linkedin.com/jobs/view/1234567890/`);
  const company = input.company?.trim(), title = input.title?.trim();
  if (!company || !title) throw new Error("company and title are required (read them off the LinkedIn job page).");
  const id = `${LINKEDIN_PREFIX}${nativeId}`;
  const url = `https://www.linkedin.com/jobs/view/${nativeId}/`;
  const description = (input.description ?? "").trim();
  const location = input.location?.trim() ?? "";
  const salary = description ? parseSalary(description) : undefined;
  const created = db.upsertJobs([{
    id, ats: "other", boardSlug: "linkedin", company, title, location,
    remote: detectRemote(location, description), description, descriptionComplete: true, url, applyUrl: url,
    salaryMin: salary?.min, salaryMax: salary?.max, salaryCurrency: salary?.currency,
  }]) > 0;
  if (description.length > db.SNIPPET_CHARS) db.setFullDescription(id, description);
  const job = db.getJob(id)!;
  const application = db.getApplication(id);
  return { job, created, ...(application ? { application } : {}), ...priorFields(job) };
}
