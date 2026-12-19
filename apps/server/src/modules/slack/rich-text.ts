import { AST_LIMITS, docText, isPlainDoc, parseMessageDoc, safeHref, type Block, type Inline, type Mark, type MessageDoc } from "@tickzy/shared/message-ast";
import { MAX_SLACK_TEXT } from "./text.ts";

/**
 * Slack rich text → MessageDoc (T-305b-2, ADR-035/039 amendment; threat model §6.2, TM-7).
 *
 * The Slack client sends every human message with a `rich_text` block — Slack's own structured form of what the
 * user typed (sections, bullet/numbered lists with indent levels, code blocks, quotes; inline text with
 * bold/italic/strike/code, links, mentions, emoji). We read that tree instead of re-parsing mrkdwn, so there is no
 * markup parser to fool.
 *
 * Two steps, because user names need Slack lookups that only happen in the worker:
 *  - `trimRichText` (ingest, before the event is stored): keeps only known element types and fields, with caps on
 *    counts and string lengths — everything else (other block types, attachments, URLs we do not render) is dropped.
 *  - `richTextToDoc` (worker): converts the trimmed tree; links go through `safeHref` (http/https/mailto only);
 *    the result is validated with `parseMessageDoc` and the byte limit. Anything unexpected → null → plain text.
 */

export interface RichInline {
  type: "text" | "link" | "emoji" | "user" | "channel" | "usergroup" | "broadcast" | "date";
  text?: string; url?: string; name?: string; unicode?: string; id?: string; range?: string; fallback?: string; timestamp?: number;
  style?: { bold?: boolean; italic?: boolean; strike?: boolean; code?: boolean };
}
export interface RichBlock {
  type: "section" | "list" | "preformatted" | "quote";
  /** section/preformatted/quote: inline elements; list: each item's inline elements. */
  elements?: RichInline[]; items?: RichInline[][];
  ordered?: boolean; indent?: number;
}

const MAX_BLOCKS = 200;
const MAX_INLINES = 2000;
const MAX_STR = 4000;
const MAX_INDENT = 8;
const ID_RE = /^[A-Z0-9]{2,40}$/;

const str = (v: unknown, max = MAX_STR) => (typeof v === "string" ? v.slice(0, max) : undefined);

/** Keeps only what `richTextToDoc` reads, from an untrusted `blocks` array. Returns undefined when nothing is left. */
export function trimRichText(blocks: unknown): RichBlock[] | undefined {
  if (!Array.isArray(blocks)) return undefined;
  let inlines = 0;
  const out: RichBlock[] = [];
  const inline = (x: unknown): RichInline | null => {
    if (!x || typeof x !== "object" || ++inlines > MAX_INLINES) return null;
    const e = x as Record<string, unknown>;
    const s = e.style && typeof e.style === "object" ? e.style as Record<string, unknown> : undefined;
    const style = s ? { bold: s.bold === true, italic: s.italic === true, strike: s.strike === true, code: s.code === true } : undefined;
    switch (e.type) {
      case "text": return typeof e.text === "string" ? { type: "text", text: str(e.text), style } : null;
      case "link": return typeof e.url === "string" ? { type: "link", url: str(e.url, AST_LIMITS.href + 1), text: str(e.text), style } : null;
      case "emoji": return typeof e.name === "string" ? { type: "emoji", name: str(e.name, 100), unicode: str(e.unicode, 100) } : null;
      case "user": return typeof e.user_id === "string" && ID_RE.test(e.user_id) ? { type: "user", id: e.user_id } : null;
      case "channel": return typeof e.channel_id === "string" && ID_RE.test(e.channel_id) ? { type: "channel", id: e.channel_id } : null;
      case "usergroup": return typeof e.usergroup_id === "string" && ID_RE.test(e.usergroup_id) ? { type: "usergroup", id: e.usergroup_id } : null;
      case "broadcast": return e.range === "here" || e.range === "channel" || e.range === "everyone" ? { type: "broadcast", range: e.range } : null;
      case "date": return typeof e.timestamp === "number" && Number.isFinite(e.timestamp) ? { type: "date", timestamp: e.timestamp, fallback: str(e.fallback, 200) } : null;
      default: return null;
    }
  };
  const inlinesOf = (x: unknown) => (Array.isArray(x) ? x.slice(0, MAX_INLINES).map(inline).filter((i): i is RichInline => !!i) : []);
  for (const block of blocks.slice(0, 50)) {
    if (!block || typeof block !== "object" || (block as { type?: unknown }).type !== "rich_text") continue;
    const elements = (block as { elements?: unknown }).elements;
    if (!Array.isArray(elements)) continue;
    for (const el of elements.slice(0, MAX_BLOCKS)) {
      if (out.length >= MAX_BLOCKS || !el || typeof el !== "object") break;
      const e = el as Record<string, unknown>;
      if (e.type === "rich_text_section") out.push({ type: "section", elements: inlinesOf(e.elements) });
      else if (e.type === "rich_text_preformatted") out.push({ type: "preformatted", elements: inlinesOf(e.elements) });
      else if (e.type === "rich_text_quote") out.push({ type: "quote", elements: inlinesOf(e.elements) });
      else if (e.type === "rich_text_list" && Array.isArray(e.elements)) {
        const indent = Number.isInteger(e.indent) ? Math.min(Math.max(e.indent as number, 0), MAX_INDENT) : 0;
        const items = e.elements.slice(0, MAX_BLOCKS).filter((i) => i && typeof i === "object" && (i as { type?: unknown }).type === "rich_text_section")
          .map((i) => inlinesOf((i as { elements?: unknown }).elements));
        if (items.length) out.push({ type: "list", ordered: e.style === "ordered", indent, items });
      }
    }
  }
  return out.length ? out : undefined;
}

/** Names for ids the rich text mentions: users (looked up), channels and user groups (labels from the message text). */
export interface RichNames { user: (id: string) => string | undefined; label: (id: string) => string | undefined }

/** `<#C123|name>` and `<!subteam^S123|@team>` in Slack's text carry the labels that rich text elements lack. */
export function slackLabels(text: string): Map<string, string> {
  const labels = new Map<string, string>();
  for (const m of text.slice(0, MAX_SLACK_TEXT).matchAll(/<(?:#|!subteam\^)([A-Z0-9]{2,40})\|([^<>|\n]{1,200})>/g)) {
    if (labels.size < 100) labels.set(m[1]!, m[2]!.replace(/^@/, ""));
  }
  return labels;
}

/** Emoji: Slack's `unicode` is hex code points joined by `-` ("1f44d", "1f469-200d-1f4bb"); otherwise `:name:`. */
function emojiText(name: string | undefined, unicode: string | undefined): string {
  const parts = unicode?.split("-") ?? [];
  if (parts.length >= 1 && parts.length <= 10 && parts.every((h) => /^[0-9a-f]{1,6}$/i.test(h))) {
    const points = parts.map((h) => parseInt(h, 16));
    if (points.every((p) => p > 0x1f && p <= 0x10ffff && (p < 0xd800 || p > 0xdfff))) return String.fromCodePoint(...points);
  }
  return `:${name ?? "emoji"}:`;
}

function marksOf(style: RichInline["style"]): Mark[] | undefined {
  if (!style) return undefined;
  const m: Mark[] = [];
  if (style.bold) m.push("b");
  if (style.italic) m.push("i");
  if (style.strike) m.push("s");
  if (style.code) m.push("code");
  return m.length ? m : undefined;
}

/** Text with Slack's `\n` line breaks → text + br inlines (adjacent runs with the same marks merge). */
function pushText(out: Inline[], value: string, m: Mark[] | undefined) {
  value.split("\n").forEach((part, i) => {
    if (i > 0) out.push({ t: "br" });
    if (!part) return;
    const prev = out.at(-1);
    if (prev?.t === "text" && (prev.m ?? []).join() === (m ?? []).join()) prev.v += part;
    else out.push(m ? { t: "text", v: part, m } : { t: "text", v: part });
  });
}

function inlinesToDoc(elements: RichInline[], names: RichNames): Inline[] {
  const out: Inline[] = [];
  for (const e of elements) {
    switch (e.type) {
      case "text": pushText(out, e.text ?? "", marksOf(e.style)); break;
      case "link": {
        const href = safeHref(e.url ?? "");
        const label = e.text || e.url || "";
        if (!href) { pushText(out, label, marksOf(e.style)); break; }
        const c: Inline[] = [];
        pushText(c, label.replace(/\n/g, " "), marksOf(e.style));
        out.push({ t: "link", href, c: c.length ? c : [{ t: "text", v: href }] });
        break;
      }
      case "emoji": pushText(out, emojiText(e.name, e.unicode), undefined); break;
      case "user": pushText(out, `@${names.user(e.id!) ?? e.id}`, undefined); break;
      case "channel": pushText(out, `#${names.label(e.id!) ?? e.id}`, undefined); break;
      case "usergroup": pushText(out, `@${names.label(e.id!) ?? "team"}`, undefined); break;
      case "broadcast": pushText(out, `@${e.range}`, undefined); break;
      case "date": pushText(out, e.fallback || new Date(e.timestamp! * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC", undefined); break;
    }
  }
  while (out[0]?.t === "br") out.shift();
  while (out.at(-1)?.t === "br") out.pop();
  return out;
}

/** Plain text of inline elements, for code blocks (`pre` holds a string). */
function inlinesText(elements: RichInline[], names: RichNames): string {
  return inlinesToDoc(elements, names).map((n) => (n.t === "text" ? n.v : n.t === "br" ? "\n" : n.t === "link" ? n.c.map((c) => (c.t === "text" ? c.v : "")).join("") : "")).join("");
}

/** Paragraphs from a section: blank lines (`\n\n`) split paragraphs, single line breaks stay `br`. */
function paragraphs(inl: Inline[]): Block[] {
  const blocks: Block[] = [];
  let cur: Inline[] = [];
  for (let i = 0; i < inl.length; i++) {
    const n = inl[i]!;
    if (n.t === "br" && inl[i + 1]?.t === "br") {
      if (cur.length) blocks.push({ t: "p", c: cur });
      cur = [];
      while (inl[i + 1]?.t === "br") i++;
      continue;
    }
    cur.push(n);
  }
  if (cur.length) blocks.push({ t: "p", c: cur });
  return blocks;
}

export function richTextToDoc(rich: RichBlock[] | undefined, names: RichNames): MessageDoc | null {
  if (!rich?.length) return null;
  const blocks: Block[] = [];
  // Open lists by indent level; Slack sends nested lists as consecutive list elements with a larger `indent`.
  let stack: { indent: number; list: Extract<Block, { t: "list" }> }[] = [];
  for (const b of rich) {
    if (b.type !== "list") stack = [];
    if (b.type === "section") blocks.push(...paragraphs(inlinesToDoc(b.elements ?? [], names)));
    else if (b.type === "quote") { const c = paragraphs(inlinesToDoc(b.elements ?? [], names)); if (c.length) blocks.push({ t: "quote", c }); }
    else if (b.type === "preformatted") { const v = inlinesText(b.elements ?? [], names); if (v.trim()) blocks.push({ t: "pre", v }); }
    else if (b.type === "list") {
      const indent = b.indent ?? 0;
      const items = (b.items ?? []).map((i) => { const c = inlinesToDoc(i, names); return c.length ? [{ t: "p", c } as Block] : []; });
      const list: Extract<Block, { t: "list" }> = { t: "list", ordered: !!b.ordered, items };
      while (stack.length && stack.at(-1)!.indent >= indent) stack.pop();
      const parent = stack.at(-1);
      const lastItem = parent?.list.items.at(-1);
      if (parent && lastItem) lastItem.push(list);
      else { blocks.push(list); stack = []; }
      stack.push({ indent, list });
    }
  }
  if (!blocks.length) return null;
  const doc: MessageDoc = { v: 1, blocks };
  return parseMessageDoc(doc) && JSON.stringify(doc).length <= AST_LIMITS.bytes ? doc : null;
}

/**
 * The formatted body stored with a Slack message (or null → the UI shows `body_text`): only when it adds formatting
 * and says materially the same as the plain text (same tolerance as email, ADR-035) — Slack sends both forms, and
 * if they disagree the plain text wins.
 */
export function formattedSlack(rich: RichBlock[] | undefined, bodyText: string, names: RichNames): MessageDoc | null {
  const doc = richTextToDoc(rich, names);
  if (!doc || isPlainDoc(doc)) return null;
  const a = docText(doc).length;
  const b = bodyText.replace(/\s+/g, " ").trim().length;
  return a < b * 0.6 - 20 || a > b * 1.5 + 200 ? null : doc;
}
