import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./offline.js";

process.env.OPENAPPLY_HOME = mkdtempSync(join(tmpdir(), "oa-build-"));
const { startServer } = await import("../src/server/http.js");

test("an open dashboard can tell the server was restarted, and its files are re-checked on load", async () => {
  const a = await startServer(0);
  const b1 = (await (await fetch(`${a.url}/api/build`)).json()).build;
  assert.ok(b1);
  const js = await fetch(`${a.url}/app.js`);
  assert.equal(js.headers.get("cache-control"), "no-cache");
  await a.close();
  await new Promise(r => setTimeout(r, 5));
  const b = await startServer(0);
  const b2 = (await (await fetch(`${b.url}/api/build`)).json()).build;
  assert.notEqual(b1, b2);
  await b.close();
});
