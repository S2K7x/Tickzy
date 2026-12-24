import { Fragment, type ReactNode } from "react";
import { parseMessageDoc, type Block, type Inline } from "@tickzy/shared/message-ast";
import type { Attachment } from "../lib/issues.ts";

/** Resolves an email's `cid:` image to its imported attachment (ADR-036). */
type Images = (cid: string) => Attachment | undefined;

/**
 * A message body (ADR-035): the formatted tree when the channel provided a valid one, otherwise the plain text.
 * Rendered with React elements from the shared allowlist only — never an HTML string — so the strict CSP holds and
 * nothing in a customer's email can run, style the page or submit anything (threat model TM-7).
 */
export function MessageBody({ text, ast, attachments = [] }: { text: string; ast: unknown; attachments?: Attachment[] }) {
  const doc = parseMessageDoc(ast);
  if (!doc) return <div className="whitespace-pre-wrap">{text}</div>;
  const images: Images = (cid) => attachments.find((a) => a.content_id === cid);
  return <div className="flex flex-col gap-2">{blocks(doc.blocks, images)}</div>;
}

/** The content ids an email body shows as images (so the attachment list does not repeat them). */
export function shownImageIds(ast: unknown, attachments: Attachment[]): Set<string> {
  const doc = parseMessageDoc(ast);
  const ids = new Set<string>();
  if (!doc) return ids;
  const walkInline = (l: Inline[]) => l.forEach((n) => { if (n.t === "img" && attachments.some((a) => a.content_id === n.cid && a.inline_url)) ids.add(n.cid); else if (n.t === "link") walkInline(n.c); });
  const walk = (l: Block[]) => l.forEach((b) => { if (b.t === "p" || b.t === "h") walkInline(b.c); else if (b.t === "list") b.items.forEach(walk); else if (b.t === "quote") walk(b.c); });
  walk(doc.blocks);
  return ids;
}

function blocks(list: Block[], img: Images): ReactNode {
  return list.map((b, i) => {
    switch (b.t) {
      case "p": return <p key={i}>{inlines(b.c, img)}</p>;
      case "h": return <p key={i} className={`font-semibold ${b.level === 1 ? "text-base" : ""}`} role="heading" aria-level={b.level + 2}>{inlines(b.c, img)}</p>;
      case "list": {
        const items = b.items.map((it, j) => <li key={j} className="[&>div]:mt-1">{it.length === 1 && it[0]!.t === "p" ? inlines(it[0]!.c, img) : <div className="flex flex-col gap-1">{blocks(it, img)}</div>}</li>);
        return b.ordered ? <ol key={i} className="list-decimal pl-5">{items}</ol> : <ul key={i} className="list-disc pl-5">{items}</ul>;
      }
      case "quote": return <blockquote key={i} className="flex flex-col gap-2 border-l-2 border-current/30 pl-3 opacity-80">{blocks(b.c, img)}</blockquote>;
      // Focusable so keyboard users can scroll wide logs (WCAG 2.1.1, axe scrollable-region-focusable).
      case "pre": return <pre key={i} tabIndex={0} role="region" aria-label="Preformatted text" className="overflow-x-auto whitespace-pre rounded-md bg-bg px-2.5 py-2 font-mono text-[13px] text-fg focus-visible:outline-2 focus-visible:outline-primary">{b.v}</pre>;
      case "hr": return <hr key={i} className="border-line" />;
    }
  });
}

function inlines(list: Inline[], img: Images): ReactNode {
  return list.map((n, i) => {
    switch (n.t) {
      case "text": return <Fragment key={i}>{marked(n.v, n.m ?? [])}</Fragment>;
      case "br": return <br key={i} />;
      case "img": {
        const a = img(n.cid);
        // Only byte-verified, virus-scanned images from the files origin are displayed (ADR-036).
        if (a?.inline_url) return <img key={i} src={a.inline_url} alt={n.alt || a.name} className="my-1 block h-auto max-w-full rounded-md border border-line" loading="lazy" referrerPolicy="no-referrer" />;
        return (
          <span key={i} className="mx-0.5 inline-block rounded border border-line px-1.5 text-[12px] text-muted">
            Image{n.alt ? `: ${n.alt}` : ""} ({a ? IMAGE_STATE[a.state] : "not imported"})
          </span>
        );
      }
      case "link": return <SafeLink key={i} href={n.href}>{inlines(n.c, img)}</SafeLink>;
    }
  });
}

const IMAGE_STATE: Record<Attachment["state"], string> = {
  importing: "importing…",
  pending: "scanning for viruses…", clean: "not displayable", unscanned: "not displayable", infected: "blocked: malware detected",
  error: "not available: could not be scanned", not_stored: "not imported",
};

function marked(v: string, m: string[]): ReactNode {
  let node: ReactNode = v;
  if (m.includes("code")) node = <code className="rounded bg-bg px-1 font-mono text-[0.9em] text-fg">{node}</code>;
  if (m.includes("b")) node = <strong>{node}</strong>;
  if (m.includes("i")) node = <em>{node}</em>;
  if (m.includes("s")) node = <s>{node}</s>;
  return node;
}

const bareHost = (h: string) => h.toLowerCase().replace(/^www\./, "");

/** The domain a link's visible text claims, if it names one ("paypal.com/login", "https://bank.example"). */
function claimedHost(text: string): string | null {
  for (const token of text.slice(0, 300).split(/[\s()<>]+/)) {
    const host = token.replace(/^https?:\/\//i, "").split(/[/:?#]/)[0]!.toLowerCase();
    const labels = host.split(".");
    if (labels.length >= 2 && labels.every((l) => /^[a-z0-9-]+$/.test(l)) && /^[a-z]{2,}$/.test(labels.at(-1)!)) return bareHost(host);
  }
  return null;
}

/**
 * External link: new tab, no opener, no referrer. The real destination is in the tooltip, and when the link's text
 * names a different domain than where it goes (a classic phishing trick) the real domain is shown next to it.
 */
function SafeLink({ href, children }: { href: string; children: ReactNode }) {
  const isWeb = href.startsWith("http");
  const host = isWeb ? bareHost(new URL(href).hostname) : null;
  const text = plain(children);
  const claimed = host ? claimedHost(text) : null;
  const mismatch = !!(host && claimed && claimed !== host && !host.endsWith(`.${claimed}`));
  return (
    <>
      <a href={href} target="_blank" rel="noopener noreferrer nofollow ugc" title={href} className="font-medium underline underline-offset-2 [overflow-wrap:anywhere]">{children}</a>
      {mismatch && <span className="ml-1 inline-block max-w-full rounded bg-warn-soft px-1 text-[11px] font-semibold text-warn" title={`The link text says ${claimed}, but it opens ${host}.`}>opens {host}</span>}
    </>
  );
}

function plain(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(plain).join("");
  if (node && typeof node === "object" && "props" in node) return plain((node.props as { children?: ReactNode }).children);
  return "";
}
