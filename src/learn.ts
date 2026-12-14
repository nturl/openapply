/**
 * Learning from results: how applications did, split by where they went and how. Read-only, deterministic, no
 * model calls. A rate needs enough sends to mean anything, so small groups carry counts only.
 */
import { basename } from "node:path";
import { listApplications, listEvents } from "./db.js";
import { roleFamily } from "./intel.js";
import { listOutreach } from "./outreach.js";
import { isApplied, sameCompany } from "./prior.js";
import { outreachSent } from "./scoreboard.js";
import { loadPack } from "./tailor.js";
import type { ApplicationStatus } from "./types.js";

/** Fewer sends than this and a rate is noise. */
export const MIN_SENT_FOR_RATE = 10;

export interface OutcomeGroup {
  label: string;
  /** Applications that went in (prior.ts isApplied). */
  sent: number;
  /** Reached interview or offer. */
  heardBack: number;
  rejected: number;
  /** Sent with no interview, offer or rejection (still waiting, ghosted, withdrawn). */
  silent: number;
  /** heardBack / sent, two decimals; null below MIN_SENT_FOR_RATE sends. */
  rate: number | null;
  note?: "counts only";
}

export interface OutcomeReport {
  generatedAt: string;
  totalSent: number;
  minSentForRate: number;
  dimensions: { board: OutcomeGroup[]; roleFamily: OutcomeGroup[]; outreach: OutcomeGroup[]; resume: OutcomeGroup[] };
}

const HEARD: ApplicationStatus[] = ["interview", "offer"];

export function outcomeReport(now: Date = new Date()): OutcomeReport {
  const apps = listApplications().filter(a => a.job && isApplied(a));
  const all = listOutreach();
  const events = listEvents(undefined, Number.MAX_SAFE_INTEGER);
  const reached = [...new Set(all.filter(o => outreachSent(o, events, all)).map(o => o.company))];

  const dims = { board: new Map<string, OutcomeGroup>(), roleFamily: new Map<string, OutcomeGroup>(), outreach: new Map<string, OutcomeGroup>(), resume: new Map<string, OutcomeGroup>() };
  const add = (m: Map<string, OutcomeGroup>, label: string, status: ApplicationStatus) => {
    const g = m.get(label) ?? { label, sent: 0, heardBack: 0, rejected: 0, silent: 0, rate: null };
    g.sent++;
    if (HEARD.includes(status)) g.heardBack++;
    else if (status === "rejected") g.rejected++;
    else g.silent++;
    m.set(label, g);
  };

  for (const a of apps) {
    const job = a.job!;
    add(dims.board, a.jobId.startsWith("history:") ? "imported, no board" : job.ats, a.status);
    add(dims.roleFamily, roleFamily(job.title), a.status);
    add(dims.outreach, reached.some(c => sameCompany(c, job.company)) ? "outreach sent" : "no outreach", a.status);
    const pdf = loadPack(a.jobId)?.resumePdf;
    add(dims.resume, pdf ? basename(pdf) : "no resume file", a.status);
  }

  const finish = (m: Map<string, OutcomeGroup>): OutcomeGroup[] => [...m.values()]
    .map(g => g.sent >= MIN_SENT_FOR_RATE ? { ...g, rate: Math.round((g.heardBack / g.sent) * 100) / 100 } : { ...g, rate: null, note: "counts only" as const })
    .sort((x, y) => y.sent - x.sent || x.label.localeCompare(y.label));

  return {
    generatedAt: now.toISOString(),
    totalSent: apps.length,
    minSentForRate: MIN_SENT_FOR_RATE,
    dimensions: { board: finish(dims.board), roleFamily: finish(dims.roleFamily), outreach: finish(dims.outreach), resume: finish(dims.resume) },
  };
}
