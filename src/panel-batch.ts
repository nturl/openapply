/**
 * Run the voice panel's revise loop on every unsent outreach draft and keep the better versions: the user's ask was
 * "run the panel on every note until it hits 9". A version is saved only when the panel scored it higher than the
 * draft it replaces. Saves go straight to the row, so they are never logged as the user's own voice. A note to a
 * flagged contact (a founder or exec) is left alone and listed: it needs a new person, not a rewrite.
 */
import { listOutreach, updateOutreach } from "./outreach.js";
import { contactFlag, reviseOutreach } from "./voice-panel.js";
import type { AskDeps } from "./ask.js";

export interface PanelAllRow {
  id: number; person: string; company: string;
  start?: number; best?: number; reached: boolean; saved: boolean;
  stopped?: string; text?: string; why?: string; skipped?: string; error?: string;
}

export async function panelAll(opts: { save?: boolean; ids?: number[]; concurrency?: number; signal?: AbortSignal; onRow?: (r: PanelAllRow) => void; revise?: typeof reviseOutreach } = {}, deps: AskDeps = {}): Promise<PanelAllRow[]> {
  const revise = opts.revise ?? reviseOutreach;
  const rows = listOutreach({ status: "draft" }).filter(o => o.message?.trim() && (!opts.ids || opts.ids.includes(o.id)));
  const out: PanelAllRow[] = [];
  let next = 0;
  const one = async () => {
    while (next < rows.length) {
      if (opts.signal?.aborted) return;
      const o = rows[next++];
      const row: PanelAllRow = { id: o.id, person: o.person, company: o.company, reached: false, saved: false };
      const flag = contactFlag(o);
      if (flag) row.skipped = flag.rule;
      else {
        try {
          const r = await revise(o.id, { signal: opts.signal }, deps);
          const g = r.best.grade;
          Object.assign(row, { start: r.start.grade.score, best: g.score, reached: r.reached, stopped: r.stopped, text: r.best.text });
          if (!r.reached) {
            const low = [...g.judges].filter(j => j.id !== "contact").sort((a, b) => a.score - b.score)[0];
            row.why = [...g.breaks.map(b => b.rule), low ? `${low.name} ${low.score}/10: ${low.why}` : ""].filter(Boolean).join(" · ");
          }
          if (opts.save && r.best.round > 0 && g.score > r.start.grade.score) { updateOutreach(o.id, { message: r.best.text }); row.saved = true; }
        } catch (e) { row.error = e instanceof Error ? e.message : String(e); }
      }
      out.push(row);
      opts.onRow?.(row);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(4, opts.concurrency ?? 2)) }, one));
  return out.sort((a, b) => a.id - b.id);
}

/** The run as a short markdown report: what reached 9, what was saved, and why the rest fell short. */
export function panelAllReport(rows: PanelAllRow[]): string {
  const f = (x?: number) => x == null ? "–" : String(Math.round(x * 10) / 10);
  const reached = rows.filter(r => r.reached), short = rows.filter(r => !r.reached && !r.skipped && !r.error);
  const lines = [
    `# Voice panel on every queued note`, ``,
    `${rows.length} drafts: ${reached.length} at 9+, ${short.length} short of 9, ${rows.filter(r => r.skipped).length} skipped (wrong person), ${rows.filter(r => r.error).length} errors. ${rows.filter(r => r.saved).length} better versions saved.`, ``,
    `## Reached 9+`, ...reached.map(r => `- ${r.person} (${r.company}), #${r.id}: ${f(r.start)} → ${f(r.best)}${r.saved ? ", saved" : ", already there"}`), ``,
    `## Short of 9`, ...short.map(r => `- ${r.person} (${r.company}), #${r.id}: ${f(r.start)} → ${f(r.best)}${r.saved ? " (better version saved)" : ""}. ${r.why ?? ""}`), ``,
    `## Skipped`, ...rows.filter(r => r.skipped || r.error).map(r => `- ${r.person} (${r.company}), #${r.id}: ${r.skipped ?? r.error}`),
  ];
  return lines.join("\n") + "\n";
}
