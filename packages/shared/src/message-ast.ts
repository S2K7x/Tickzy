/**
 * Channel-neutral formatted message body (`messages.body_ast`, ADR-035). Channels convert their own formats (email
 * HTML, later Slack mrkdwn/blocks) into this small tree; the web app renders it with React elements from this
 * allowlist only — no HTML string ever reaches the browser. `body_text` stays the canonical plain text (search, AI,
 * notifications); the tree is presentation.
 *
 * Compact keys keep stored rows small: `t` type, `c` children, `v` text value, `m` marks.
 */
export type Mark = "b" | "i" | "code" | "s";
export type Inline =
  | { t: "text"; v: string; m?: Mark[] }
  | { t: "link"; href: string; c: Inline[] }
  | { t: "br" }
  /** An inline image from the message itself (email `cid:`); bytes arrive with attachment import (T-302b). */
  | { t: "img"; cid: string; alt: string };
export type Block =
  | { t: "p"; c: Inline[] }
  | { t: "h"; level: 1 | 2 | 3; c: Inline[] }
  | { t: "list"; ordered: boolean; items: Block[][] }
  | { t: "quote"; c: Block[] }
  | { t: "pre"; v: string }
  | { t: "hr" };
export interface MessageDoc { v: 1; blocks: Block[] }

export const AST_LIMITS = { nodes: 5000, depth: 24, text: 300_000, href: 2048, cid: 200, alt: 300, bytes: 256 * 1024 } as const;
const MARKS = new Set<string>(["b", "i", "code", "s"]);

/** Only web and mail links: no javascript:, data:, file:, relative or protocol-relative URLs. */
export function safeHref(href: string): string | null {
  const h = href.trim();
  if (h.length > AST_LIMITS.href || /\s/.test(h) || [...h].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)) return null;
  if (/^mailto:[^\s<>"]+@[^\s<>"]+$/i.test(h)) return h;
  try {
    const u = new URL(h);
    return (u.protocol === "https:" || u.protocol === "http:") && u.hostname ? u.href : null;
  } catch {
    return null;
  }
}

/**
 * Validates an untrusted value as a MessageDoc (structure, allowlist, limits). Returns null when anything is off —
 * callers then show `body_text`. Used by the server before storing and by the web app before rendering.
 */
export function parseMessageDoc(value: unknown): MessageDoc | null {
  if (!value || typeof value !== "object" || (value as { v?: unknown }).v !== 1) return null;
  let nodes = 0;
  let text = 0;
  const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
  const count = (depth: number) => ++nodes <= AST_LIMITS.nodes && depth <= AST_LIMITS.depth;
  const inline = (x: unknown, depth: number): boolean => {
    if (!isObj(x) || !count(depth)) return false;
    switch (x.t) {
      case "text":
        if (typeof x.v !== "string") return false;
        text += x.v.length;
        return text <= AST_LIMITS.text && (x.m === undefined || (Array.isArray(x.m) && x.m.length <= 4 && x.m.every((m) => typeof m === "string" && MARKS.has(m))));
      case "link":
        return typeof x.href === "string" && safeHref(x.href) === x.href && Array.isArray(x.c) && x.c.every((c) => inline(c, depth + 1) && (c as Inline).t !== "link");
      case "br":
        return true;
      case "img":
        return typeof x.cid === "string" && x.cid.length <= AST_LIMITS.cid && typeof x.alt === "string" && x.alt.length <= AST_LIMITS.alt;
      default:
        return false;
    }
  };
  const block = (x: unknown, depth: number): boolean => {
    if (!isObj(x) || !count(depth)) return false;
    switch (x.t) {
      case "p":
        return Array.isArray(x.c) && x.c.every((c) => inline(c, depth + 1));
      case "h":
        return (x.level === 1 || x.level === 2 || x.level === 3) && Array.isArray(x.c) && x.c.every((c) => inline(c, depth + 1));
      case "list":
        return typeof x.ordered === "boolean" && Array.isArray(x.items) && x.items.every((it) => Array.isArray(it) && it.every((b) => block(b, depth + 1)));
      case "quote":
        return Array.isArray(x.c) && x.c.every((b) => block(b, depth + 1));
      case "pre":
        if (typeof x.v !== "string") return false;
        text += x.v.length;
        return text <= AST_LIMITS.text;
      case "hr":
        return true;
      default:
        return false;
    }
  };
  const blocks = (value as { blocks?: unknown }).blocks;
  return Array.isArray(blocks) && blocks.length > 0 && blocks.every((b) => block(b, 1)) ? (value as MessageDoc) : null;
}

/** Plain text of a doc (whitespace-normalised) — channels use it to check the formatted view says the same as `body_text`. */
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
