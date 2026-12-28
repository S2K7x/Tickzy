/**
 * robots.txt (RFC 9309) for the knowledge crawler (T-504a, ADR-063). Patterns are matched by searching for their fixed
 * parts one after the other, never as a regular expression: the file comes from somebody else's server.
 */
export const CRAWLER_TOKEN = "tickzy-fetcher";
/** RFC 9309 asks for at least 500 KiB; anything after this is ignored. */
const MAX_CHARS = 512 * 1024;
const MAX_RULES = 2000;

export interface Robots { allowed(url: URL): boolean; crawlDelayMs: number | null; sitemaps: string[] }
interface Group { agents: string[]; rules: { allow: boolean; pattern: string }[]; delay: number | null }

/** Same spelling as in a parsed URL: characters outside ASCII are percent-encoded, escapes are in upper case. */
const normalize = (s: string) => s.replace(/[^\x21-\x7e]+/g, (c) => encodeURIComponent(c.replace(/\p{Surrogate}/gu, "\ufffd"))).replace(/%[0-9a-f]{2}/gi, (c) => c.toUpperCase());

/** `*` stands for any characters, a final `$` for the end of the path. */
export function robotsMatch(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const parts = (anchored ? pattern.slice(0, -1) : pattern).split("*");
  if (!path.startsWith(parts[0]!)) return false;
  if (parts.length === 1) return !anchored || path.length === parts[0]!.length;
  let at = parts[0]!.length;
  const last = anchored ? parts.pop()! : "";
  for (const part of parts.slice(1)) {
    const found = path.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return !anchored || (path.length - last.length >= at && path.endsWith(last));
}

export function parseRobots(text: string): Robots {
  const groups: Group[] = [];
  const sitemaps: string[] = [];
  let current: Group | null = null;
  let naming = false; // several User-agent lines in a row share one group
  let rules = 0;
  for (const raw of text.slice(0, MAX_CHARS).replace(/^\uFEFF/, "").split(/\r\n|\r|\n/)) {
    const hash = raw.indexOf("#");
    const row = hash >= 0 ? raw.slice(0, hash) : raw;
    const colon = row.indexOf(":");
    if (colon < 0) continue;
    const key = row.slice(0, colon).trim().toLowerCase();
    const value = row.slice(colon + 1).trim();
    if (key === "sitemap") { if (value && sitemaps.length < 20) sitemaps.push(value); continue; }
    if (key === "user-agent") {
      if (!naming || !current) { current = { agents: [], rules: [], delay: null }; groups.push(current); }
      current.agents.push(value.toLowerCase());
      naming = true;
      continue;
    }
    if (!current) continue;
    if (key === "allow" || key === "disallow") {
      naming = false;
      if (value && rules++ < MAX_RULES) current.rules.push({ allow: key === "allow", pattern: normalize(value) });
    } else if (key === "crawl-delay") {
      naming = false;
      const s = Number(value);
      if (value && Number.isFinite(s) && s >= 0) current.delay = s * 1000;
    }
  }
  const ours = groups.filter((g) => g.agents.includes(CRAWLER_TOKEN));
  const apply = ours.length ? ours : groups.filter((g) => g.agents.includes("*"));
  const list = apply.flatMap((g) => g.rules);
  const delays = apply.flatMap((g) => (g.delay === null ? [] : [g.delay]));
  return {
    sitemaps,
    crawlDelayMs: delays.length ? Math.max(...delays) : null,
    allowed(url) {
      const path = normalize(url.pathname + url.search);
      let best: { allow: boolean; pattern: string } | null = null;
      // The most specific (longest) rule wins; between equals, the one that allows.
      for (const r of list) {
        if (best && (r.pattern.length < best.pattern.length || (r.pattern.length === best.pattern.length && !r.allow))) continue;
        if (robotsMatch(r.pattern, path)) best = r;
      }
      return best?.allow ?? true;
    },
  };
}

export const ALLOW_ALL: Robots = { allowed: () => true, crawlDelayMs: null, sitemaps: [] };
