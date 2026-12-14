/** Text helpers shared by every source: HTML to plain text, remote detection, salary parsing. */

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "-", mdash: "-", hellip: "...",
  lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"', bull: "-", middot: "-", copy: "(c)", reg: "(r)",
  trade: "(tm)", eacute: "é", egrave: "è", agrave: "à", aacute: "á", uuml: "ü", ouml: "ö", auml: "ä",
  szlig: "ß", ntilde: "ñ", ccedil: "ç", euro: "€", pound: "£", times: "x", rarr: "->", larr: "<-",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(code); } catch { return m; }
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

/** Strip tags, decode entities, keep paragraph and list breaks, collapse the rest of the whitespace. */
export function htmlToText(html: string): string {
  if (!html) return "";
  let s = html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/(p|div|h[1-6]|ul|ol|tr|table|section|blockquote)>/gi, "\n\n")
    .replace(/<[^>]+>/g, "");
  s = decodeEntities(s);
  return s
    .replace(/ /g, " ")
    .replace(/[ \t\f\v\r]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Board sources store this much text per posting; the DB keeps less (SNIPPET_CHARS), the rest is fetched on demand. */
export const LIST_CHARS = 1000;

/** Cut `text` to about `max` chars at a word boundary and mark the cut with "...". Shorter text passes through. */
export function truncateWords(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const sp = cut.search(/\s\S*$/);
  return (sp > max * 0.6 ? cut.slice(0, sp) : cut).trimEnd() + "...";
}

/**
 * Text of roughly the first `maxChars` characters of an HTML string without converting the rest.
 * Converts a growing prefix (4x maxChars of markup, doubling) until enough text came out, so a long
 * posting costs one small pass instead of a full decode + strip. `escaped` = the HTML is entity-escaped
 * (Greenhouse). The result is only shorter than `maxChars` when the whole input is.
 */
export function htmlSnippet(html: string, maxChars: number, escaped = false): string {
  if (!html) return "";
  let n = Math.max(maxChars * 4, 512);
  for (;;) {
    const whole = n >= html.length;
    let head = whole ? html : html.slice(0, n).replace(/&[#a-z0-9]{0,9}$/i, "");
    if (escaped) head = decodeEntities(head);
    if (!whole) head = head.replace(/<[^>]*$/, "");
    const text = htmlToText(head);
    if (whole || text.length >= maxChars) return truncateWords(text, maxChars);
    n *= 2;
  }
}

/** Greenhouse ships its content HTML-escaped: decode once, then strip. */
export function escapedHtmlToText(escaped: string): string {
  return htmlToText(decodeEntities(escaped ?? ""));
}

const REMOTE_LOC = /\b(remote|anywhere|work from home|wfh|distributed|worldwide)\b/i;
const REMOTE_TEXT = /\b(fully remote|100% remote|remote[- ]first|remote[- ]friendly|work(?:ing)? remotely|remote position|remote role|this is a remote)\b/i;

/** Remote when any location segment ("NYC (Hybrid) or Remote (US)", "London; Remote") is remote without hybrid. */
export function detectRemote(location: string, text = ""): boolean {
  if (location.split(/;|\/|\||\bor\b/i).some(seg => REMOTE_LOC.test(seg) && !/\bhybrid\b/i.test(seg))) return true;
  if (/\bhybrid\b/i.test(location)) return false;
  if (/\b(not|non)[- ]remote\b/i.test(text)) return false;
  return REMOTE_TEXT.test(text.slice(0, 4000));
}

const CURRENCY: Record<string, string> = { "$": "USD", "€": "EUR", "£": "GBP", USD: "USD", EUR: "EUR", GBP: "GBP", CAD: "CAD", AUD: "AUD", CHF: "CHF" };
const NUM = String.raw`(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?:\s?([kK])(?![a-zA-Z]))?`;
const CUR = String.raw`(\$|€|£|USD|EUR|GBP|CAD|AUD|CHF)`;
/** "$150,000 USD": a code after the figure repeats the currency, skip it. */
const CODE = String.raw`(?:\s*(?:USD|EUR|GBP|CAD|AUD|CHF)\b)?`;
const RANGE = new RegExp(String.raw`(?:between\s+)?${CUR}\s*${NUM}${CODE}\s*(?:-|–|—|to|and)\s*${CUR}?\s*${NUM}${CODE}`, "gi");
const SINGLE = new RegExp(String.raw`${CUR}\s*${NUM}`, "gi");

const num = (v: string, k?: string) => Math.round(parseFloat(v.replace(/,/g, "")) * (k ? 1000 : 1));
/** Reject hourly rates and "$5 million" style amounts that only look like pay. */
const badTail = (s: string) => /^\s*(?:\/\s*h|per\s*h|an\s*h|hr\b|hour|m\b|mm\b|million|billion|bn\b|b\b|%)/i.test(s);
/** Monthly pay is annualized (x12) so it compares with the annual figures everywhere else. */
const monthly = (s: string) => /^\s*(?:\/\s*mo|per\s*mo|a\s*month|monthly)/i.test(s);

/** First plausible annual pay figure in free text: "$150,000 - $190,000", "$150K–$190K", "USD 120k", "between $144,000 and $200,000". */
export function parseSalary(text: string): { min?: number; max?: number; currency?: string } | undefined {
  if (!text) return undefined;
  for (const m of text.matchAll(RANGE)) {
    if (/\band\b/i.test(m[0]) && !/^between/i.test(m[0])) continue; // "and" joins a range only after "between"
    // "$150-190K": the trailing k applies to both ends
    const k1 = m[3] ?? (num(m[2]) < 1000 ? m[6] : undefined);
    const min = num(m[2], k1);
    const max = num(m[5], m[6]);
    const tail = text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 14);
    if (min >= 1000 && max >= min && !badTail(tail)) {
      const x = monthly(tail) ? 12 : 1;
      return { min: min * x, max: max * x, currency: CURRENCY[m[1].toUpperCase()] ?? CURRENCY[m[1]] };
    }
  }
  for (const m of text.matchAll(SINGLE)) {
    const v = num(m[2], m[3]);
    const tail = text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 14);
    if (v >= 1000 && !badTail(tail)) return { min: v * (monthly(tail) ? 12 : 1), currency: CURRENCY[m[1].toUpperCase()] ?? CURRENCY[m[1]] };
  }
  return undefined;
}

/** Salary taken from a long description: only trust a full range, to avoid "$5,000 bonus" noise. */
export function salaryFromDescription(text: string): { min?: number; max?: number; currency?: string } | undefined {
  const s = parseSalary(text);
  return s && s.min && s.max && s.min >= 15000 && s.max <= 3_000_000 ? s : undefined;
}

/**
 * Salary from a whole posting's HTML, which usually states pay near the end, past the stored snippet.
 * Tags are dropped by regex: cheap enough for every job at sync. Plain text passes through unchanged.
 */
export function salaryFromHtml(html: string): { min?: number; max?: number; currency?: string } | undefined {
  return salaryFromDescription(decodeEntities(html.replace(/<[^>]*>/g, " ")));
}

/** Spread into a NormalizedJob. */
export function salaryProps(s?: { min?: number; max?: number; currency?: string }) {
  return s ? { salaryMin: s.min, salaryMax: s.max, salaryCurrency: s.currency } : {};
}

/** Any date-ish input to ISO 8601, or undefined if it does not parse. Numbers below 1e12 are seconds. */
export function toIso(v: unknown): string | undefined {
  if (v == null || v === "") return undefined;
  let d: Date;
  if (typeof v === "number") d = new Date(v < 1e12 ? v * 1000 : v);
  else if (typeof v === "string") {
    const s = v.trim().replace(/ UTC$/, "Z").replace(/^(\d{4}-\d\d-\d\d) (\d)/, "$1T$2");
    d = new Date(/^\d{4}-\d\d-\d\dT[\d:.]+$/.test(s) ? s + "Z" : s);
  } else return undefined;
  return isNaN(d.getTime()) ? undefined : d.toISOString();
}

export function titleCase(slug: string): string {
  return slug.split(/[-_]+/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(" ");
}

/** A slug's last word that is not part of the name, as its own hyphen-delimited token: "acme-careers", "acme-inc" (never "resilinc"). */
const TAIL_WORD = /^(.+?)[-_](?:inc|hq|jobs|careers)$/i;
/** A glued tail: "ironcladhq", "foundationhealthcareers", "scribdinc". */
const TAIL_GLUED = /^(\p{L}{3,})(hq|careers|jobs|inc)$/iu;
/** A duplicate board's number ("miteksystems-2"). A number glued to the name stays ("five9"). */
const TAIL_NUMBER = /^(.+?)[-_][1-9]$/;
/** A name never ends in a preposition or article: "energy-by-5" is never "Energy By". */
const DANGLING = /(?:^|[-_])(?:by|of|the|and|for)$/i;
const letters = (s: string) => s.replace(/[^\p{L}]/gu, "").length;
/** The postings name `base` as a whole word, any case, spaces allowed between its letters ("Foundation Health"). */
const named = (base: string, texts: string[]) => {
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${[...base].map(c => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(" ?")}(?![\\p{L}\\p{N}])`, "iu");
  return texts.some(t => re.test(t));
};

/**
 * The part of a board slug that is the name: the slug minus a tail word when 4 or more letters remain ("acme-inc", never
 * "agi-inc"); a glued hq, careers or jobs when 5 or more letters remain ("ironcladhq"); any glued tail, inc too, when the
 * postings name what is left ("scribdinc" with "Scribd", never "resilinc"); then a duplicate board's number. The whole
 * slug when what is left would end in by, of, the, and, for. The last fallback for a board's name (boardCompany).
 */
export function slugBase(slug: string, texts: string[] = []): string {
  const word = TAIL_WORD.exec(slug), glued = TAIL_GLUED.exec(slug);
  let base = slug;
  if (word && letters(word[1]) >= 4) base = word[1];
  else if (glued && ((glued[2].toLowerCase() !== "inc" && letters(glued[1]) >= 5) || named(glued[1], texts))) base = glued[1];
  base = TAIL_NUMBER.exec(base)?.[1] ?? base;
  return DANGLING.test(base) ? slug : base;
}

/**
 * Company name made from a board slug alone: slugBase, written the way the postings write it ("airops" -> "AirOps"
 * when the text says "AirOps"; all-caps headings and lowercase URLs do not count), else title case. A trailing "-ai"
 * part may be absent from the text ("raylu-ai" -> "Raylu"). In title case, SLUG_ACRONYMS are upper-cased.
 */
export function companyFromSlug(slug: string, texts: string[] = []): string {
  return companyFromBase(slugBase(slug, texts), texts);
}

/** True when `name` is only the board slug, ignoring case, spaces, hyphens and underscores ("Miteksystems 2" for miteksystems-2). */
export const slugName = (name: string, slug: string) => name.toLowerCase().replace(/[\s_-]+/g, "") === slug.toLowerCase().replace(/[\s_-]+/g, "");

/**
 * A board's company name: the board list's name when it is curated (not only the slug), else the name the ATS gave (or a
 * sync stored) unless it is the bare slug or its plain title case ("Ironcladhq", "Miteksystems 2"): word breaks or casing
 * the slug lacks ("Andromeda Surgical", "ARQ") make it better. Else companyFromSlug.
 */
export function boardCompany(slug: string, listed: string | undefined, given: string | undefined, texts: string[] = []): string {
  if (listed && !slugName(listed, slug)) return listed;
  if (given && given !== slug && given !== titleCase(slug)) return given;
  return companyFromSlug(slug, texts);
}

/** companyFromSlug for a base already cut from its slug. */
export function companyFromBase(base: string, texts: string[] = []): string {
  const parts = base.split(/[-_]+/).filter(Boolean);
  const tries = parts.length > 1 && /^ai$/i.test(parts[parts.length - 1]) ? [parts, parts.slice(0, -1)] : [parts];
  for (const p of tries) {
    const letters = [...p.join("")];
    // "Jumpapp" for "jump-app" says less than the title case "Jump App"
    const plain = p.length > 1 ? letters.join("").replace(/^./, c => c.toUpperCase()) : undefined;
    if (letters.length < 4) continue;
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${letters.map(c => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(" ?")}(?![\\p{L}\\p{N}])`, "giu");
    const seen = new Map<string, number>();
    for (const t of texts) for (const m of t.matchAll(re)) {
      if (m[0] !== m[0].toLowerCase() && m[0] !== m[0].toUpperCase() && m[0] !== plain) seen.set(m[0], (seen.get(m[0]) ?? 0) + 1);
    }
    const best = [...seen].sort((a, b) => b[1] - a[1])[0];
    if (best) return best[0];
  }
  return titleCase(base).replace(SLUG_ACRONYMS, w => w.toUpperCase());
}

/** Short acronyms a title-cased slug word stands for ("titan-msp" is "Titan MSP"); whole words only. */
const SLUG_ACRONYMS = /\b(?:Ai|Ml|Hr|Msp|Crm|Erp|Api)\b/g;
