import { OutboundBlockedError, safeFetch, type SafeFetchOptions, type SafeResponse } from "../../lib/outbound/safe-fetch.ts";
import type { KnowledgeRun } from "@tickzy/db";
import { readPage, saysNoindex, type Page } from "./html.ts";
import { ALLOW_ALL, parseRobots, type Robots } from "./robots.ts";
import { parseSitemap } from "./sitemap.ts";

/**
 * Reads a website page by page (T-504a, ADR-063; threat model §7). It stays on the start address's origin, at or below
 * its path, obeys robots.txt, asks for one page at a time with a pause in between, and stops at fixed limits. Every
 * request goes through `safeFetch`. What becomes of a page is the caller's business (`sync.ts`).
 */
export const CRAWL_LIMITS = {
  pages: 500, timeMs: 10 * 60_000, textChars: 10_000_000, queue: 5_000, sitemaps: 10, problems: 50,
  pauseMs: 250, maxPauseMs: 10_000, pageBytes: 3 * 1024 * 1024, fileBytes: 10 * 1024 * 1024, requestMs: 15_000,
  /** This many pages in a row that could not be fetched: the site is having trouble, leave it alone. */
  failuresInARow: 5,
};
export type CrawlLimits = typeof CRAWL_LIMITS;

export type Fetch = (url: string, opts: SafeFetchOptions) => Promise<SafeResponse>;
/** `temporary`: it may work next time, so what was read before is still the best we have. */
export interface Skip { url: string; reason: string; temporary: boolean }
export interface CrawlHandlers {
  /** The page's text. Returns false to end the run (the source was deleted, or a newer run has started). */
  page(url: string, page: Page): Promise<boolean>;
}
export type CrawlResult =
  | { status: "failed"; reason: string }
  | { status: "aborted" }
  | { status: "done"; run: KnowledgeRun; skipped: Skip[] };

/** Never pages: images, archives, media, code (nor `/cdn-cgi/`, Cloudflare's own addresses). PDFs are not read yet either. */
const FILES = /\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp|pdf|zip|gz|tgz|bz2|xz|7z|rar|dmg|exe|msi|pkg|deb|rpm|apk|iso|jar|mp[34]|m4[av]|mov|avi|webm|wav|ogg|woff2?|ttf|eot|css|m?js|json|xml|rss|atom|csv|xlsx?|docx?|pptx?|ya?ml|txt|md)$/i;

/** One spelling per page: no fragment, and no default port or upper-case host (the URL parser sees to those). */
export function canonical(url: string | URL): URL {
  const u = new URL(url);
  u.hash = "";
  return u;
}

/** The start address sets the limits: `https://acme.com/docs` covers `/docs` and `/docs/…`, not `/docs-old`. */
export function inScope(start: URL, url: URL): boolean {
  if (url.origin !== start.origin || url.username || url.password) return false;
  const dir = start.pathname.endsWith("/") ? start.pathname : `${start.pathname}/`;
  return url.pathname === start.pathname || url.pathname.startsWith(dir) || `${url.pathname}/` === dir;
}

/** Text of a response in the charset it names (header, else a meta tag near the top), UTF-8 otherwise. */
export function decodeHtml(res: Pick<SafeResponse, "body" | "headers">): string {
  const named = /charset\s*=\s*["']?([\w:-]{1,40})/i;
  const label = named.exec(res.headers["content-type"] ?? "")?.[1] ?? named.exec(res.body.subarray(0, 2048).toString("latin1"))?.[1] ?? "utf-8";
  try { return new TextDecoder(label).decode(res.body); } catch { return res.body.toString("utf8"); }
}

/** Our word for why a request got no answer. The site's own words are never kept. */
function failure(err: unknown): { reason: string; temporary: boolean } {
  if (!(err instanceof OutboundBlockedError)) return { reason: "unreachable", temporary: true };
  if (err.reason === "timeout" || err.reason === "dns") return { reason: err.reason === "dns" ? "unreachable" : "timeout", temporary: true };
  return { reason: err.reason === "too_large" || err.reason === "too_many_redirects" ? err.reason : "blocked_address", temporary: false };
}
const temporaryStatus = (s: number) => s === 408 || s === 425 || s === 429 || s >= 500;

export async function crawlSite(o: {
  start: string; handlers: CrawlHandlers; fetch?: Fetch; limits?: Partial<CrawlLimits>;
  sleep?: (ms: number) => Promise<void>; now?: () => number; allowHttp?: boolean;
}): Promise<CrawlResult> {
  const limits = { ...CRAWL_LIMITS, ...o.limits };
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms); }));
  const deadline = now() + limits.timeMs;
  const start = canonical(o.start);
  let requests = 0;
  let pause = limits.pauseMs;
  const get = async (url: string, maxBytes: number) => {
    if (requests++) await sleep(pause);
    return (o.fetch ?? safeFetch)(url, { maxBytes, timeoutMs: limits.requestMs, headers: { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.1" }, ...(o.allowHttp ? { allowHttp: true } : {}) });
  };

  // robots.txt: missing (4xx) means no rules; unreachable or a server error means we may not know them (RFC 9309 §2.3.1).
  let robots: Robots = ALLOW_ALL;
  try {
    const res = await get(new URL("/robots.txt", start).toString(), limits.fileBytes);
    if (res.status === 429 || res.status >= 500) return { status: "failed", reason: "site_unavailable" };
    if (res.status >= 200 && res.status < 300) robots = parseRobots(res.body.toString("utf8"));
  } catch (err) {
    const f = failure(err);
    return { status: "failed", reason: f.reason };
  }
  pause = Math.min(limits.maxPauseMs, Math.max(limits.pauseMs, robots.crawlDelayMs ?? 0));

  const queue: string[] = [];
  const seen = new Set<string>();
  let overflow = false;
  const add = (raw: string, listed: boolean) => {
    let u: URL;
    try { u = canonical(raw); } catch { return; }
    // Links with a query are mostly the same page again (sorting, tracking, calendars without end). If the site lists
    // such an address in its sitemap, it is a page.
    if (!inScope(start, u) || FILES.test(u.pathname) || u.pathname.startsWith("/cdn-cgi/") || (u.search && !listed) || u.href.length > 2000 || seen.has(u.href)) return;
    if (queue.length >= limits.queue) { overflow = true; return; }
    seen.add(u.href);
    queue.push(u.href);
  };
  add(start.href, true);
  // A start address that looks like a file is still what the person asked for.
  if (!queue.length) { seen.add(start.href); queue.push(start.href); }

  // Sitemaps of this site: those robots.txt names, else the usual place. An index is followed one level down.
  const maps = [...new Set(robots.sitemaps.length ? robots.sitemaps : [new URL("/sitemap.xml", start).href])];
  const own = (u: string) => { try { return new URL(u).origin === start.origin; } catch { return false; } };
  let readMaps = 0;
  for (let i = 0; i < maps.length && readMaps < limits.sitemaps && now() < deadline; i++) {
    if (!own(maps[i]!)) continue;
    readMaps++;
    try {
      const res = await get(maps[i]!, limits.fileBytes);
      if (res.status !== 200) continue;
      const map = parseSitemap(res.body.toString("utf8"), 50_000);
      if (map.index) maps.push(...map.urls.slice(0, limits.sitemaps).filter((u) => !maps.includes(u)));
      else for (const u of map.urls) add(u, true);
    } catch { /* without a sitemap, links lead the way */ }
  }

  const run: KnowledgeRun = { pages_read: 0, pages_skipped: 0, stopped: null, problems: [] };
  const skipped: Skip[] = [];
  const skip = (url: string, reason: string, temporary = false) => {
    skipped.push({ url, reason, temporary });
    run.pages_skipped++;
    if (run.problems.length < limits.problems) run.problems.push({ url, reason });
  };
  let characters = 0;
  let inARow = 0;
  for (let i = 0; i < queue.length; i++) {
    if (run.pages_read >= limits.pages) { run.stopped = "page_limit"; break; }
    if (now() >= deadline) { run.stopped = "time_limit"; break; }
    if (characters >= limits.textChars) { run.stopped = "text_limit"; break; }
    if (inARow >= limits.failuresInARow) { run.stopped = "site_unavailable"; break; }
    const url = queue[i]!;
    if (!robots.allowed(new URL(url))) { skip(url, "robots"); continue; }
    let res: SafeResponse;
    try {
      res = await get(url, limits.pageBytes);
    } catch (err) {
      const f = failure(err);
      skip(url, f.reason, f.temporary);
      inARow = f.temporary ? inARow + 1 : 0;
      continue;
    }
    if (temporaryStatus(res.status)) { skip(url, `http_${res.status}`, true); inARow++; continue; }
    inARow = 0;
    if (res.status !== 200) { skip(url, `http_${res.status}`); continue; }
    const at = canonical(res.url);
    if (at.href !== url) {
      if (!inScope(start, at)) { skip(url, "redirected_away"); continue; }
      // The address moved: what was read under the old one goes; the new one is read once.
      skipped.push({ url, reason: "moved", temporary: false });
      if (seen.has(at.href)) continue;
      seen.add(at.href);
      if (!robots.allowed(at)) { skip(at.href, "robots"); continue; }
    }
    const type = (res.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    if (type !== "text/html" && type !== "application/xhtml+xml") { skip(at.href, "not_html"); continue; }
    const page = readPage(decodeHtml(res), at);
    for (const link of page.links) add(link, false);
    if (page.noindex || [res.headers["x-robots-tag"]].flat().some((v) => saysNoindex(v ?? ""))) { skip(at.href, "noindex"); continue; }
    if (!page.characters) { skip(at.href, "no_text"); continue; }
    if (page.truncated && run.problems.length < limits.problems) run.problems.push({ url: at.href, reason: "cut" });
    if (!(await o.handlers.page(at.href, page))) return { status: "aborted" };
    run.pages_read++;
    characters += page.characters;
  }
  if (!run.stopped && inARow >= limits.failuresInARow) run.stopped = "site_unavailable";
  if (!run.stopped && overflow) run.stopped = "page_limit";
  // Nothing at all: the reason is that of the first page.
  if (!run.pages_read) return { status: "failed", reason: run.stopped === "site_unavailable" ? "site_unavailable" : skipped.find((s) => s.reason !== "moved")?.reason ?? "no_text" };
  return { status: "done", run, skipped };
}
