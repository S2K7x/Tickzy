import { Fragment, type ReactNode } from "react";
import { parseMessageDoc, type Block, type Inline } from "@tickzy/shared/message-ast";

/**
 * A message body (ADR-035): the formatted tree when the channel provided a valid one, otherwise the plain text.
 * Rendered with React elements from the shared allowlist only — never an HTML string — so the strict CSP holds and
 * nothing in a customer's email can run, style the page or submit anything (threat model TM-7).
 */
export function MessageBody({ text, ast }: { text: string; ast: unknown }) {
  const doc = parseMessageDoc(ast);
  if (!doc) return <div className="whitespace-pre-wrap">{text}</div>;
  return <div className="flex flex-col gap-2">{blocks(doc.blocks)}</div>;
}

function blocks(list: Block[]): ReactNode {
  return list.map((b, i) => {
    switch (b.t) {
      case "p": return <p key={i}>{inlines(b.c)}</p>;
      case "h": return <p key={i} className={`font-semibold ${b.level === 1 ? "text-base" : ""}`} role="heading" aria-level={b.level + 2}>{inlines(b.c)}</p>;
      case "list": {
        const items = b.items.map((it, j) => <li key={j} className="[&>div]:mt-1">{it.length === 1 && it[0]!.t === "p" ? inlines(it[0]!.c) : <div className="flex flex-col gap-1">{blocks(it)}</div>}</li>);
        return b.ordered ? <ol key={i} className="list-decimal pl-5">{items}</ol> : <ul key={i} className="list-disc pl-5">{items}</ul>;
      }
      case "quote": return <blockquote key={i} className="flex flex-col gap-2 border-l-2 border-line pl-3 text-muted">{blocks(b.c)}</blockquote>;
      // Focusable so keyboard users can scroll wide logs (WCAG 2.1.1, axe scrollable-region-focusable).
      case "pre": return <pre key={i} tabIndex={0} role="region" aria-label="Preformatted text" className="overflow-x-auto whitespace-pre rounded-md bg-bg px-2.5 py-2 font-mono text-[13px] focus-visible:outline-2 focus-visible:outline-primary">{b.v}</pre>;
      case "hr": return <hr key={i} className="border-line" />;
    }
  });
}

function inlines(list: Inline[]): ReactNode {
  return list.map((n, i) => {
    switch (n.t) {
      case "text": return <Fragment key={i}>{marked(n.v, n.m ?? [])}</Fragment>;
      case "br": return <br key={i} />;
      case "img":
        return (
          <span key={i} className="mx-0.5 inline-block rounded border border-line px-1.5 text-[12px] text-muted" title="Images inside emails are not imported yet.">
            Image{n.alt ? `: ${n.alt}` : ""} (not imported yet)
          </span>
        );
      case "link": return <SafeLink key={i} href={n.href}>{inlines(n.c)}</SafeLink>;
    }
  });
}

function marked(v: string, m: string[]): ReactNode {
  let node: ReactNode = v;
  if (m.includes("code")) node = <code className="rounded bg-bg px-1 font-mono text-[0.9em]">{node}</code>;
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
