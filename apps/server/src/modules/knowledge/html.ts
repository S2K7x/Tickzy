import { parse } from "parse5";
import { line } from "../ai/text.ts";

/**
 * A web page as text for the knowledge base (T-504a, ADR-063): the main content under its headings, without navigation,
 * scripts, forms, or anything the page hides from its readers (hidden text is a way to plant instructions for an AI).
 * Unlike an email (`emailHtmlToDoc`), a page is never shown again, so only text is kept.
 */
export interface Section { heading: string; text: string }
export interface Page { title: string; sections: Section[]; characters: number; links: string[]; noindex: boolean; truncated: boolean }

export const PAGE_LIMITS = { htmlChars: 1_000_000, textChars: 200_000, links: 2_000, depth: 256 };

interface P5Node { nodeName: string; tagName?: string; value?: string; attrs?: { name: string; value: string }[]; childNodes?: P5Node[] }

const DROP = new Set(["script", "style", "head", "title", "template", "noscript", "svg", "math", "iframe", "frame", "frameset", "object", "embed", "applet", "video", "audio", "canvas", "input", "button", "select", "textarea", "dialog", "nav", "aside", "footer"]);
const DROP_ROLES = new Set(["navigation", "banner", "contentinfo", "complementary", "search", "dialog", "alertdialog", "menu", "menubar", "toolbar"]);
const BLOCK = new Set(["p", "div", "section", "article", "header", "main", "center", "table", "tbody", "thead", "tfoot", "caption", "dl", "dt", "dd", "address", "figure", "figcaption", "details", "summary", "fieldset", "form", "body", "ul", "ol", "blockquote", "hr"]);

const attr = (n: P5Node, name: string) => n.attrs?.find((a) => a.name === name)?.value;
const HIDING: Record<string, RegExp> = { display: /^none/, visibility: /^hidden/, "font-size": /^0(?![.\d])/, opacity: /^0(?![.\d]*[1-9])/ };
const hidden = (n: P5Node) => attr(n, "hidden") !== undefined || attr(n, "aria-hidden")?.toLowerCase() === "true"
  || (attr(n, "style") ?? "").toLowerCase().split(";").some((d) => {
    const colon = d.indexOf(":");
    const key = d.slice(0, Math.max(0, colon)).trim();
    return Object.hasOwn(HIDING, key) && HIDING[key]!.test(d.slice(colon + 1).trim());
  });
const dropped = (n: P5Node) => DROP.has(n.tagName!) || DROP_ROLES.has((attr(n, "role") ?? "").toLowerCase()) || hidden(n);

/** Without NUL (refused by PostgreSQL) and what nobody can see: control characters, zero-width, soft hyphen, Unicode tags. */
const visible = (s: string) => wellFormed(s
  .replace(/[\p{Cc}\u00ad\u200b\u2060\ufeff]/gu, (c) => ("\t\n\r".includes(c) ? c : ""))
  .replace(/\p{Cf}/gu, (c) => (c.codePointAt(0)! >= 0xe0000 ? "" : c)));
/** Half of a surrogate pair (a cut emoji) is not text. */
export const wellFormed = (s: string) => s.replace(/\p{Surrogate}/gu, "\ufffd");

function find(n: P5Node, test: (n: P5Node) => boolean, depth = 0): P5Node | null {
  if (n.tagName && test(n)) return n;
  if (depth < PAGE_LIMITS.depth) for (const k of n.childNodes ?? []) { const f = find(k, test, depth + 1); if (f) return f; }
  return null;
}
function rawText(n: P5Node, max: number, depth = 0): string {
  if (n.nodeName === "#text") return (n.value ?? "").slice(0, max);
  if (n.tagName && (n.tagName === "br" || dropped(n))) return n.tagName === "br" ? "\n" : "";
  const parts: string[] = [];
  if (depth < PAGE_LIMITS.depth) for (const k of n.childNodes ?? []) {
    if (max <= 0) break;
    const t = rawText(k, max, depth + 1);
    max -= t.length;
    parts.push(t);
  }
  return parts.join("");
}

export function readPage(html: string, url: URL): Page {
  const document = parse(html.slice(0, PAGE_LIMITS.htmlChars)) as unknown as P5Node;
  let base = url;
  let docTitle = "";
  let noindex = false;
  const links = new Set<string>();
  // Links and page settings come from the whole page, navigation included.
  const scan = (n: P5Node, depth: number) => {
    if (n.tagName === "base" && attr(n, "href")) { try { base = new URL(attr(n, "href")!, url); } catch { /* keep the page's own address */ } }
    else if (n.tagName === "title" && !docTitle) docTitle = line(visible((n.childNodes ?? []).map((k) => k.value ?? "").join("")), 300);
    else if (n.tagName === "meta" && ["robots", "tickzy-fetcher"].includes((attr(n, "name") ?? "").toLowerCase())) noindex ||= saysNoindex(attr(n, "content") ?? "");
    else if (n.tagName === "a" && attr(n, "href") && links.size < PAGE_LIMITS.links && !/\bnofollow\b/i.test(attr(n, "rel") ?? "")) {
      try { links.add(new URL(attr(n, "href")!, base).toString()); } catch { /* not an address */ }
    }
    if (n.tagName !== "svg" && depth < PAGE_LIMITS.depth) for (const k of n.childNodes ?? []) scan(k, depth + 1);
  };
  scan(document, 0);

  const body = find(document, (n) => n.tagName === "body") ?? document;
  const isMain = (n: P5Node) => (n.tagName === "main" || (attr(n, "role") ?? "").toLowerCase() === "main") && !hidden(n);
  let read = content(find(body, isMain) ?? find(body, (n) => n.tagName === "article" && !hidden(n)) ?? body);
  if (!read.sections.length) read = content(body);
  return { title: read.h1 || docTitle || line(decodePath(url), 300), sections: read.sections, characters: read.characters, links: [...links], noindex, truncated: read.truncated };
}

/** `noindex` (or `none`) in a robots meta tag or X-Robots-Tag header, for everybody. */
export const saysNoindex = (value: string) => value.toLowerCase().split(",").some((d) => ["noindex", "none"].includes(d.trim()));

const decodePath = (u: URL) => { try { return decodeURIComponent(u.pathname); } catch { return u.pathname; } };

function content(root: P5Node): { sections: Section[]; h1: string; characters: number; truncated: boolean } {
  const sections: Section[] = [];
  const heads: string[] = []; // heads[level - 1]
  let blocks: string[] = [];
  let cur = "";
  let h1 = "";
  let characters = 0;
  let truncated = false;
  let last = ""; // items of a list and rows of a table stay together
  const push = (text: string, kind = "") => {
    if (!text) return;
    const room = PAGE_LIMITS.textChars - characters;
    if (text.length > room) truncated = true;
    const kept = wellFormed(text.slice(0, Math.max(0, room)));
    if (!kept) return;
    if (kind && kind === last && blocks.length) blocks.push(`${blocks.pop()!}\n${kept}`);
    else blocks.push(kept);
    last = kind;
    characters += kept.length;
  };
  const flush = () => {
    if (cur === "- ") return; // the bullet waits for its text (<li><p>…)
    push(visible(cur).split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n"), cur.startsWith("- ") ? "item" : "");
    cur = "";
  };
  const close = () => {
    flush();
    if (blocks.length) sections.push({ heading: wellFormed(heads.filter(Boolean).join(" › ").slice(0, 500)), text: blocks.join("\n\n") });
    blocks = [];
  };
  const walk = (n: P5Node, depth: number) => {
    if (truncated || depth > PAGE_LIMITS.depth) return;
    if (n.nodeName === "#text") { cur += (n.value ?? "").replace(/\s+/g, " "); return; }
    if (n !== root && n.tagName && dropped(n)) return;
    const tag = n.tagName ?? "";
    const each = () => { for (const k of n.childNodes ?? []) walk(k, depth + 1); };
    if (/^h[1-6]$/.test(tag)) {
      // "Install#" / "Install¶": the anchor link documentation sites put next to a heading.
      const text = line(visible(rawText(n, 2000)), 200).replace(/\s*[#¶§]$/, "");
      if (!text) return;
      close();
      const level = Number(tag[1]);
      heads.length = Math.min(heads.length, level - 1);
      while (heads.length < level - 1) heads.push("");
      heads.push(text);
      if (level === 1 && !h1) h1 = text;
      return;
    }
    if (tag === "br") { cur += "\n"; return; }
    if (tag === "pre") {
      flush();
      push(visible(rawText(n, PAGE_LIMITS.textChars + 1).replace(/\r\n?/g, "\n")).replace(/^\n+/, "").trimEnd());
      return;
    }
    if (tag === "li") { flush(); cur = "- "; each(); flush(); cur = ""; return; }
    if (tag === "tr") {
      flush();
      const cells = (n.childNodes ?? []).filter((k) => (k.tagName === "td" || k.tagName === "th") && !dropped(k)).map((k) => line(visible(rawText(k, 4000)), 2000));
      if (cells.some(Boolean)) push(cells.join(" | "), "row");
      return;
    }
    if (BLOCK.has(tag)) { flush(); each(); flush(); return; }
    each();
  };
  walk(root, 0);
  close();
  return { sections, h1, characters, truncated };
}
