import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { getDb } from "./db.js";
import { home } from "./paths.js";

/** Default backup root: beside the data folder, not inside it, so deleting ~/.openapply leaves the backups. */
export function backupRoot(): string {
  return process.env.OPENAPPLY_BACKUP_DIR || join(homedir(), ".openapply-backups");
}

/** Left out of a backup: the live database files (copied safely below), the browser profile (cookies, large) and temp files. */
const SKIP = new Set(["openapply.db", "openapply.db-wal", "openapply.db-shm", "browser-profile"]);

export interface BackupResult { dir: string; db: string; files: number; bytes: number; pruned: string[] }

/**
 * Copy everything OpenApply keeps into a new dated folder: the database through SQLite's VACUUM INTO (a consistent
 * snapshot even while the dashboard or a sync is writing), then the profile, resume, packs, screenshots and config
 * files. Run it on the machine that holds the data folder: SQLite in WAL mode is only safe from that machine.
 * Keeps the newest `keep` backups under the default root and removes older ones; a `dir` you name is never pruned.
 */
export function backup(opts: { dir?: string; keep?: number } = {}): BackupResult {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace(/-\d{3}Z$/, "Z");
  const root = opts.dir ?? backupRoot();
  const dir = join(root, stamp);
  if (existsSync(dir)) throw new Error(`Backup folder already exists: ${dir}`);
  const src = home();
  if (dir === src || dir.startsWith(src + sep)) throw new Error("Put backups outside the data folder");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = join(dir, "openapply.db");
  getDb().prepare("VACUUM INTO ?").run(db);
  let files = 1, bytes = statSync(db).size;
  for (const name of existsSync(src) ? readdirSync(src) : []) {
    if (SKIP.has(name) || name.endsWith(".tmp")) continue;
    cpSync(join(src, name), join(dir, name), { recursive: true, filter: (p) => !p.endsWith(".tmp") });
  }
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p); else if (p !== db) { files++; bytes += statSync(p).size; }
    }
  };
  walk(dir);
  const pruned: string[] = [];
  const keep = opts.keep ?? 5;
  if (!opts.dir && keep > 0) {
    const old = readdirSync(root).filter(n => /^\d{4}-\d{2}-\d{2}T/.test(n)).sort().reverse().slice(keep);
    for (const n of old) { rmSync(join(root, n), { recursive: true, force: true }); pruned.push(n); }
  }
  return { dir, db, files, bytes, pruned };
}

/** What a restore takes, in words: OpenApply never overwrites a live data folder by itself. */
export function restoreHelp(dir: string): string {
  const rel = relative(homedir(), home()) || basename(home());
  return `To restore: quit the dashboard and any agent using OpenApply, move ~/${rel} aside, then copy ${dir} to ~/${rel}. The browser profile is not in backups; you sign in to ATS sites again.`;
}
