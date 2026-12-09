import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import "./offline.js";
import type { HistoryRecord, TrackerHistoryRecord } from "../src/history.js";

const home = mkdtempSync(join(tmpdir(), "oa-export-"));
process.env.OPENAPPLY_HOME = home;
const db = await import("../src/db.js");
const { exportHistory, importHistory } = await import("../src/history.js");

const makeJob = (id: string, url = `https://jobs.example/${id}`) => ({
  id, ats: "greenhouse" as const, boardSlug: "example", company: "Example Corp", title: `Role ${id}`,
  location: "Remote", remote: true, description: "Private description", url, applyUrl: `${url}/apply`,
});
const date = "2026-11-01";
db.upsertJobs([makeJob("submitted"), makeJob("interview"), makeJob("offer"), makeJob("rejected"), makeJob("withdrawn"), makeJob("ghosted"),
  makeJob("draft"), makeJob("undated"), makeJob("unsafe", "https://jobs.example/posting?token=private"), makeJob("missing-date")]);
for (const status of ["submitted", "interview", "offer", "rejected", "withdrawn", "ghosted"] as const) {
  db.setApplication(status, { status, submittedAt: date, notes: "Private note", confirmationCode: "private-code" });
}
db.setApplication("draft", { status: "drafted", submittedAt: date });
db.setApplication("undated", { status: "submitted" });
db.setApplication("missing-date", { status: "submitted", submittedAt: "not a date" });
db.setApplication("unsafe", { status: "submitted", submittedAt: date });
importHistory([{ company: "History Corp", title: "Prior role", appliedAt: date, status: "rejected" }]);

test("default export is stable, minimally scoped and compatible with history import", () => {
  const before = db.listApplications();
  const first = exportHistory();
  assert.deepEqual(exportHistory(), first);
  assert.deepEqual(db.listApplications(), before);
  const rows = first.records as HistoryRecord[];
  assert.equal(rows.length, 8);
  assert.deepEqual(new Set(Object.keys(rows.find(r => r.title === "Role submitted")!)), new Set(["company", "title", "appliedAt", "status", "url"]));
  assert.equal(rows.find(r => r.title === "Role unsafe")!.url, undefined);
  assert.ok(rows.some(r => r.company === "History Corp"));
  assert.ok(!JSON.stringify(first).includes("Private"));
  assert.ok(!JSON.stringify(first).includes("private-code"));
  assert.ok(!JSON.stringify(first).includes("token="));
  // Re-import to the same DB cannot downgrade an already recorded application.
  assert.deepEqual(importHistory(rows), { created: 0, attached: 0, unchanged: 8 });
});

test("tracker fields use stable external IDs and preserve unmapped source statuses", () => {
  const result = exportHistory("tracker");
  assert.ok("schema_version" in result);
  assert.equal(result.schema_version, 1);
  assert.equal(result.source, "openapply");
  const rows = result.records as TrackerHistoryRecord[];
  assert.equal(rows.length, 8);
  assert.equal(new Set(rows.map(r => r.external_id)).size, rows.length);
  const submitted = rows.find(r => r.job_title === "Role submitted")!;
  assert.equal(submitted.status, "applied");
  assert.equal(submitted.source_status, "submitted");
  assert.equal(submitted.date_applied, "2026-11-01T00:00:00.000Z");
  assert.equal(submitted.job_link, "https://jobs.example/submitted");
  assert.equal(rows.find(r => r.job_title === "Role withdrawn")!.status, null);
  assert.equal(rows.find(r => r.job_title === "Role ghosted")!.source_status, "ghosted");
  assert.equal(rows.find(r => r.job_title === "Role unsafe")!.job_link, undefined);
  for (const status of ["interview", "offer", "rejected"]) {
    assert.equal(rows.find(r => r.job_title === `Role ${status}`)!.status, status);
  }
  db.setApplication("submitted", { status: "interview" });
  const changed = (exportHistory("tracker").records as TrackerHistoryRecord[]).find(r => r.job_title === "Role submitted")!;
  assert.equal(changed.external_id, submitted.external_id);
  assert.equal(changed.status, "interview");
  assert.throws(() => exportHistory("invalid" as never), /Unknown history export format/);
});

test("CLI and MCP expose identical JSON without network or private fields", async () => {
  const env = { ...process.env, OPENAPPLY_HOME: home } as Record<string, string>;
  const cli = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "export-history", ...args], { env, encoding: "utf8" });
  for (const format of ["history", "tracker"] as const) {
    const result = cli("--format", format);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), exportHistory(format));
  }
  assert.notEqual(cli("--format", "broken").status, 0);
  const client = new Client({ name: "history-export-test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", "src/mcp.ts"], env }));
  try {
    const { tools } = await client.listTools();
    const tool = tools.find(t => t.name === "export_history");
    assert.equal(tool?.annotations?.readOnlyHint, true);
    assert.equal(tool?.annotations?.openWorldHint, false);
    for (const format of ["history", "tracker"] as const) {
      const result = await client.callTool({ name: "export_history", arguments: { format } });
      assert.ok(!result.isError);
      const content = result.content as Array<{ type: string; text: string }>;
      assert.deepEqual(JSON.parse(content[0].text), exportHistory(format));
    }
  } finally { await client.close(); }
});

test("history export can be imported into a fresh database and replayed", () => {
  const record = exportHistory().records as HistoryRecord[];
  db.closeDb();
  const fresh = mkdtempSync(join(tmpdir(), "oa-export-import-"));
  process.env.OPENAPPLY_HOME = fresh;
  try {
    assert.deepEqual(importHistory(record), { created: 8, attached: 0, unchanged: 0 });
    assert.deepEqual(importHistory(record), { created: 0, attached: 0, unchanged: 8 });
    const ordered = (rows: HistoryRecord[]) => rows.sort((a, b) => a.title.localeCompare(b.title));
    assert.deepEqual(ordered(exportHistory().records as HistoryRecord[]), ordered(record));
  } finally {
    db.closeDb();
    process.env.OPENAPPLY_HOME = home;
  }
});
