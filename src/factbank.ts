import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { home } from "./paths.js";

/**
 * The user's audited fact bank (ask.json factBank: one path or a list, absolute or ~): the text the truth guard also
 * accepts numbers from in answers and the cover letter. The resume still has to match the master resume.
 */
export function factBankText(max = 200_000): string {
  const file = join(home(), "ask.json");
  if (!existsSync(file)) return "";
  let fb: unknown;
  try { fb = JSON.parse(readFileSync(file, "utf8"))?.factBank; } catch { return ""; }
  const list = fb === undefined ? [] : Array.isArray(fb) ? fb : [fb];
  let out = "";
  for (const p of list.map(x => String(x).trim().replace(/^~(?=[\\/]|$)/, homedir()))) {
    if (!isAbsolute(p) || out.length >= max) continue;
    try { out += `${readFileSync(p, "utf8").slice(0, max - out.length)}\n`; } catch { /* unreadable: left out */ }
  }
  return out;
}
