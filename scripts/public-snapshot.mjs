#!/usr/bin/env node
// Make the public snapshot: copy every file this repo ships, minus the private ones in .publicignore, into a checkout
// of the public repo, then run release-check on it. It never commits or pushes: review `git status` there and push
// yourself. Usage, from this repo's root: node scripts/public-snapshot.mjs <path-to-public-checkout> [--dry-run]
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const dest = process.argv[2];
const dry = process.argv.includes("--dry-run");
if (!dest || dest.startsWith("--")) { console.error("Usage: node scripts/public-snapshot.mjs <public-checkout> [--dry-run]"); process.exit(2); }
if (!existsSync(join(dest, ".git"))) { console.error(`${dest} is not a git checkout of the public repo`); process.exit(2); }

const lines = (f) => existsSync(f) ? readFileSync(f, "utf8").split("\n").map(l => l.trim()).filter(l => l && !l.startsWith("#")) : [];
const priv = lines(".publicignore");
const isPrivate = (p) => priv.some(x => x.endsWith("/") ? p.startsWith(x) : p === x);
const ship = execFileSync("git", ["ls-files"], { encoding: "utf8" }).split("\n").filter(f => f && !isPrivate(f));
const keep = new Set(ship);

// Files in the public checkout that this repo no longer ships are removed (its .git stays).
const stale = [];
const walk = (d) => {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    if (e.name === ".git" || e.name === "node_modules" || e.name === "dist") continue;
    const p = join(d, e.name);
    if (e.isDirectory()) walk(p); else if (!keep.has(relative(dest, p))) stale.push(relative(dest, p));
  }
};
walk(dest);

console.log(`${ship.length} files to copy, ${stale.length} to remove, ${priv.length} private paths held back`);
if (dry) { for (const s of stale) console.log(`  remove ${s}`); process.exit(0); }
for (const f of ship) { mkdirSync(dirname(join(dest, f)), { recursive: true }); copyFileSync(f, join(dest, f)); }
for (const s of stale) rmSync(join(dest, s));
execFileSync(process.execPath, [join(process.cwd(), "scripts", "release-check.mjs"), relative(process.cwd(), dest) || dest], { stdio: "inherit" });
console.log(`Done. Review it: git -C ${dest} status`);
