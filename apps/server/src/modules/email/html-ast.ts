import { parse } from "parse5";
import { AST_LIMITS, parseMessageDoc, safeHref, type Block, type Inline, type Mark, type MessageDoc } from "@tickzy/shared/message-ast";
import { MAX_HTML_CHARS } from "./parse.ts";

/**
 * Email HTML → MessageDoc (T-302b, ADR-035; threat model TM-7, SEC-5). An allowlist walk over a spec-compliant parse
 * (parse5): only text, emphasis, links (http/https/mailto), lists, headings, quotes, preformatted text, rules and
 * `cid:` image references survive. Everything else — scripts, styles, event handlers, forms, frames, SVG, CSS,
 * classes, ids — is never copied. Remote and data: images are dropped and counted (tracking pixels, IP leaks).
 * Quoted history and signatures are dropped by their structural markers. Depth and node counts are capped, so the
 * cost is linear in the (already capped) input.
 */
export interface HtmlConversion { doc: MessageDoc | null; imagesBlocked: number; inlineImages: number }

interface P5Node { nodeName: string; tagName?: string; value?: string; attrs?: { name: string; value: string }[]; childNodes?: P5Node[]; content?: P5Node }

const MAX_DEPTH = 100;
const DROP = new Set(["script", "style", "head", "title", "template", "noscript", "svg", "math", "iframe", "frame", "frameset", "object", "embed", "applet", "video", "audio", "canvas", "input", "button", "select", "textarea", "option", "map", "area", "link", "meta", "base"]);
const BLOCK = new Set(["p", "div", "section", "article", "header", "footer", "main", "center", "table", "tbody", "thead", "tfoot", "tr", "td", "th", "caption", "dl", "dt", "dd", "address", "figure", "figcaption", "nav", "aside", "details", "summary", "fieldset", "form", "body", "html", "li"]);
const MARK: Record<string, Mark> = { b: "b", strong: "b", i: "i", em: "i", cite: "i", code: "code", tt: "code", kbd: "code", samp: "code", s: "s", strike: "s", del: "s" };
/** Quoted history / signature containers (Gmail, Yahoo, Thunderbird, Proton) — dropped with their content. */
const QUOTE_CLASSES = ["gmail_quote", "gmail_quote_container", "gmail_extra", "gmail_signature", "yahoo_quoted", "moz-cite-prefix", "moz-signature", "protonmail_quote"];
/** Outlook: these mark the start of the quoted original; it and everything after it is history. */
const HISTORY_IDS = new Set(["divrplyfwdmsg", "appendonsend"]);

const attr = (n: P5Node, name: string) => n.attrs?.find((a) => a.name === name)?.value;

export function emailHtmlToDoc(html: string): HtmlConversion {
  let imagesBlocked = 0;
  let inlineImages = 0;
  let budget = AST_LIMITS.nodes;
  const document = parse(html.slice(0, MAX_HTML_CHARS)) as unknown as P5Node;
  const htmlEl = document.childNodes?.find((n) => n.nodeName === "html");
  const body = htmlEl?.childNodes?.find((n) => n.nodeName === "body");
  if (!body) return { doc: null, imagesBlocked, inlineImages };

  const isQuote = (n: P5Node, tag: string) => {
    if (tag === "blockquote" && (attr(n, "type") ?? "").toLowerCase() === "cite") return true;
    const cls = ` ${(attr(n, "class") ?? "").toLowerCase()} `;
    if (QUOTE_CLASSES.some((c) => cls.includes(` ${c} `))) return true;
    return (attr(n, "id") ?? "").toLowerCase() === "signature";
  };

  /** Converts a list of sibling nodes into blocks (a container's content). */
  function blocks(children: P5Node[] | undefined, marks: Mark[], depth: number): Block[] {
    const out: Block[] = [];
    let cur: Inline[] = [];
    const flush = () => {
      const c = trimInline(cur);
      if (c.length && budget-- > 0) out.push({ t: "p", c });
      cur = [];
    };
    const pushText = (v: string, m: Mark[], href: string | null) => {
      if (!v || budget <= 0) return;
      const target = href ? linkChildren(cur, href) : cur;
      const last = target.at(-1);
      if (last?.t === "text" && sameMarks(last.m, m)) { last.v += v; return; }
      if (budget-- <= 0) return;
      target.push(m.length ? { t: "text", v, m: [...m] } : { t: "text", v });
    };
    const linkChildren = (list: Inline[], href: string): Inline[] => {
      const last = list.at(-1);
      if (last?.t === "link" && last.href === href) return last.c;
      const link: Inline = { t: "link", href, c: [] };
      list.push(link);
      budget--;
      return link.c;
    };
    const walk = (n: P5Node, m: Mark[], href: string | null, d: number): "stop" | void => {
      if (d > MAX_DEPTH || budget <= 0) return;
      if (n.nodeName === "#text") return pushText((n.value ?? "").replace(/\s+/g, " "), m, href);
      if (!n.tagName) return;
      const tag = n.tagName.toLowerCase();
      if (HISTORY_IDS.has((attr(n, "id") ?? "").toLowerCase())) return "stop";
      if (DROP.has(tag) || isQuote(n, tag)) return;
      const kids = (n.childNodes ?? []) as P5Node[];
      const each = (mm: Mark[], hh: string | null) => { for (const k of kids) if (walk(k, mm, hh, d + 1) === "stop") return "stop"; };
      switch (tag) {
        case "br":
          if (budget-- > 0) (href ? linkChildren(cur, href) : cur).push({ t: "br" });
          return;
        case "img": {
          const src = (attr(n, "src") ?? "").trim();
          if (/^cid:/i.test(src) && budget-- > 0) {
            inlineImages++;
            cur.push({ t: "img", cid: src.slice(4, 4 + AST_LIMITS.cid), alt: (attr(n, "alt") ?? "").replace(/\s+/g, " ").trim().slice(0, AST_LIMITS.alt) });
          } else if (src) imagesBlocked++;
          return;
        }
        case "a": {
          const h = href ?? safeHref(attr(n, "href") ?? "");
          return each(m, h);
        }
        case "h1": case "h2": case "h3": case "h4": case "h5": case "h6": {
          flush();
          const saved = cur;
          cur = [];
          const r = each(m, href);
          const c = trimInline(cur);
          cur = saved;
          if (c.length && budget-- > 0) out.push({ t: "h", level: Math.min(3, Number(tag[1])) as 1 | 2 | 3, c });
          return r;
        }
        case "ul": case "ol": {
          flush();
          const items: Block[][] = [];
          for (const k of kids) {
            if (k.nodeName === "#text" && !(k.value ?? "").trim()) continue;
            const item = blocks(k.tagName?.toLowerCase() === "li" ? k.childNodes : [k], m, d + 1);
            if (item.length) items.push(item);
          }
          if (items.length && budget-- > 0) out.push({ t: "list", ordered: tag === "ol", items });
          return;
        }
        case "blockquote": {
          flush();
          const c = blocks(kids, m, d + 1);
          if (c.length && budget-- > 0) out.push({ t: "quote", c });
          return;
        }
        case "pre": {
          flush();
          const v = textContent(n, 0).replace(/^\n/, "").replace(/\s+$/, "");
          if (v && budget-- > 0) out.push({ t: "pre", v });
          return;
        }
        case "hr":
          flush();
          if (budget-- > 0) out.push({ t: "hr" });
          return;
        default: {
          const mark = MARK[tag];
          if (mark) return each(m.includes(mark) ? m : [...m, mark], href);
          if (BLOCK.has(tag)) {
            flush();
            const r = each(m, href);
            flush();
            return r;
          }
          return each(m, href); // span, font, u, small, sup, label, unknown: transparent
        }
      }
    };
    for (const k of children ?? []) if (walk(k, marks, null, depth) === "stop") break;
    flush();
    return out;
  }

  const result = blocks(body.childNodes, [], 1);
  const doc = result.length ? parseMessageDoc({ v: 1, blocks: result }) : null;
  return { doc: doc && JSON.stringify(doc).length <= AST_LIMITS.bytes ? doc : null, imagesBlocked, inlineImages };
}

function textContent(n: P5Node, depth: number): string {
  if (n.nodeName === "#text") return n.value ?? "";
  if (depth > MAX_DEPTH || !n.childNodes) return "";
  if (n.tagName === "br") return "\n";
  let s = "";
  for (const k of n.childNodes) {
    s += textContent(k, depth + 1);
    if (s.length > AST_LIMITS.text) break;
  }
  return s.slice(0, AST_LIMITS.text);
}

function sameMarks(a: Mark[] | undefined, b: Mark[]): boolean {
  const x = a ?? [];
  return x.length === b.length && x.every((m) => b.includes(m));
}

/** Trims whitespace at paragraph edges and around line breaks (also inside a link at an edge); drops empty texts/links. */
function trimInline(list: Inline[]): Inline[] {
  // The first/last text of a node list, looking into links at the edge.
  const edgeText = (l: Inline[], side: "start" | "end"): Extract<Inline, { t: "text" }> | null => {
    const n = side === "start" ? l[0] : l.at(-1);
    if (n?.t === "text") return n;
    return n?.t === "link" ? edgeText(n.c, side) : null;
  };
  for (let i = 0; i < list.length; i++) {
    const n = list[i]!;
    if (i === 0 || list[i - 1]!.t === "br") { const e = edgeText([n], "start"); if (e) e.v = e.v.trimStart(); }
    if (i === list.length - 1 || list[i + 1]!.t === "br") { const e = edgeText([n], "end"); if (e) e.v = e.v.trimEnd(); }
  }
  const clean = (l: Inline[]): Inline[] => l.flatMap((n): Inline[] => {
    if (n.t === "text") return n.v.length ? [n] : [];
    if (n.t === "link") { const c = clean(n.c); return c.length ? [{ ...n, c }] : []; }
    return [n];
  });
  const kept = clean(list);
  while (kept[0]?.t === "br") kept.shift();
  while (kept.at(-1)?.t === "br") kept.pop();
  return kept.some((n) => n.t !== "br") ? kept : [];
}

/** Plain text of a doc (whitespace-normalised) — used to check the formatted view says the same as `body_text`. */
export function docText(doc: MessageDoc): string {
  const parts: string[] = [];
  const inl = (list: Inline[]) => { for (const n of list) { if (n.t === "text") parts.push(n.v); else if (n.t === "link") inl(n.c); else if (n.t === "img") parts.push(n.alt); else parts.push(" "); } };
  const blk = (list: Block[]) => {
    for (const b of list) {
      if (b.t === "p" || b.t === "h") inl(b.c);
      else if (b.t === "list") b.items.forEach(blk);
      else if (b.t === "quote") blk(b.c);
      else if (b.t === "pre") parts.push(b.v);
      parts.push(" ");
    }
  };
  blk(doc.blocks);
  return parts.join("").replace(/\s+/g, " ").trim();
}

/** True when the doc is only plain paragraphs — rendering `body_text` is then equivalent, so nothing is stored. */
export function isPlainDoc(doc: MessageDoc): boolean {
  return doc.blocks.every((b) => b.t === "p" && b.c.every((n) => n.t === "br" || (n.t === "text" && !n.m)));
}

/**
 * The formatted body stored with an inbound email (or null → the UI shows `body_text`). Kept only when it adds
 * formatting and says materially the same as the stripped plain text: if HTML quote detection kept history that the
 * text stripping removed (or lost content the text kept), the plain text wins.
 */
export function formattedEmail(html: string | undefined, bodyText: string): HtmlConversion {
  if (!html?.trim()) return { doc: null, imagesBlocked: 0, inlineImages: 0 };
  const conv = emailHtmlToDoc(html);
  if (!conv.doc || isPlainDoc(conv.doc)) return { ...conv, doc: null };
  const a = docText(conv.doc).length;
  const b = bodyText.replace(/\s+/g, " ").trim().length;
  return a < b * 0.6 - 20 || a > b * 1.5 + 200 ? { ...conv, doc: null } : conv;
}
