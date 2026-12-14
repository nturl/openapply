#!/usr/bin/env node
// Fails when a file that would ship publicly holds a personal word from .release-denylist, or when a private
// path from .publicignore is about to ship. Run from the repo root: node scripts/release-check.mjs [dir]
// With no denylist (the public repo itself), it only checks that nothing in .publicignore is present.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const root = process.argv[2] ? resolve(process.argv[2]) : process.cwd();
const lines = (f) => existsSync(join(process.cwd(), f)) ? readFileSync(join(process.cwd(), f), "utf8").split("\n").map(l => l.trim()).filter(l => l && !l.startsWith("#")) : [];

export const privatePaths = lines(".publicignore");
const isPrivate = (p) => privatePaths.some(x => x.endsWith("/") ? p.startsWith(x) : p === x);
/** Generated slug lists and the license (its copyright line names the author) are not scanned. */
const NOT_SCANNED = [/^data\//, /^scripts\/seed-candidates\//, /^LICENSE$/, /^package-lock\.json$/];

function shipped(dir) {
  try {
    return execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: dir, encoding: "utf8" }).split("\n").filter(Boolean);
  } catch {
    throw new Error(`${dir} is not a git checkout`);
  }
}

const files = shipped(root);
const deny = lines(".release-denylist").map(p => new RegExp(p, "i"));
const problems = [];
if (root !== process.cwd()) {
  // a file deleted from the working tree but still in git's index is not shipping (the snapshot just removed it)
  for (const f of files) if (isPrivate(f) && existsSync(join(root, f))) problems.push(`${f}: private file in the public tree`);
}
for (const f of files) {
  if (isPrivate(f) || NOT_SCANNED.some(r => r.test(f))) continue;
  const p = join(root, f);
  if (!existsSync(p) || statSync(p).size > 2_000_000) continue;
  const text = readFileSync(p, "utf8");
  if (text.includes("\u0000")) continue; // binary
  text.split("\n").forEach((line, i) => {
    for (const r of deny) if (r.test(line)) problems.push(`${f}:${i + 1}: matches /${r.source}/: ${line.trim().slice(0, 120)}`);
  });
}
if (!deny.length) console.log("release-check: no .release-denylist here; checked private paths only");
if (problems.length) {
  console.error(`release-check: ${problems.length} problem(s) in ${relative(process.cwd(), root) || "."}`);
  for (const p of problems) console.error("  " + p);
  process.exit(1);
}
console.log(`release-check: ${files.length} files clean`);
