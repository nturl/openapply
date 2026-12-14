import { join } from "node:path";
import * as db from "./db.js";
import { loadProfile, profileStatus } from "./profile.js";
import { pkgRoot } from "./paths.js";

/** kv key set when an agent first calls get_started: the dashboard's "Connect your AI agent" step reads it. */
const AGENT_SEEN = "agentSeenAt";

/** What setup still needs and the next steps. get_started and the dashboard's "Get set up" list both read this. */
export function setupStatus() {
  const status = profileStatus();
  const stats = db.jobStats();
  const hasTargets = !!loadProfile()?.targets?.titles?.length;
  const next: string[] = [];
  if (!status.hasResume) next.push("Ask the user for their resume file path, then call import_resume.");
  // The resume has its own step above, so the profile ask leaves it out.
  const ask = status.missing.filter(k => k !== "resume");
  if (ask.length) next.push(`Ask the user for: ${ask.join(", ")}; save with update_profile.`);
  if (!hasTargets) next.push("Ask what roles, locations and salary they want; save to profile.targets.");
  if (!stats.open) next.push("Run sync_jobs to build the local job index.");
  else next.push("Use list_matches to find roles that fit, or search_jobs for anything specific.");
  return { profile: status, index: stats, hasTargets, next };
}

export function markAgentSeen(): void {
  if (!db.kvGet(AGENT_SEEN)) db.kvSet(AGENT_SEEN, new Date().toISOString());
}

/** Whether an agent has called OpenApply yet, and the command that adds it to Claude Code (as `openapply connect` prints). */
export function agentSetup(): { connected: boolean; command: string } {
  return { connected: !!db.kvGet(AGENT_SEEN), command: `claude mcp add -s user openapply -- node ${join(pkgRoot, "dist", "mcp.js")}` };
}

/** Why list_matches has nothing on a first run (no resume, no target roles, empty index), with the tool to call next; undefined when setup is done. */
export function emptyMatchesNote(): string | undefined {
  const s = setupStatus();
  const why = [
    !s.profile.hasResume && "No resume yet: ask the user for the file path and call import_resume.",
    !s.hasTargets && "No target roles yet: ask what roles they want and save them with update_profile (targets.titles).",
    !s.index.open && "The job index is empty: call sync_jobs.",
  ].filter(Boolean);
  return why.length ? `No matches because setup is not done. ${why.join(" ")}` : undefined;
}
