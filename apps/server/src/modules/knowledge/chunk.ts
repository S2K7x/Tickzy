import type { Section } from "./html.ts";

/**
 * Cuts a page into passages (T-504a, ADR-063): small enough to quote as a source, large enough to make sense alone. A
 * passage never spans two headings; it ends between paragraphs, else between sentences, else between words.
 */
export const CHUNK = { target: 1200, max: 2000, perDocument: 1000 };
export interface Chunk { heading: string; text: string }

/** Cuts a text that is longer than a passage. Nothing but white space at the cuts is lost. */
function cut(text: string): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > CHUNK.max) {
    const head = rest.slice(0, CHUNK.max);
    const half = CHUNK.max / 2;
    const at = [head.lastIndexOf("\n"), Math.max(head.lastIndexOf(". "), head.lastIndexOf("? "), head.lastIndexOf("! ")) + 1, head.lastIndexOf(" ")].find((i) => i >= half)
      // No place to cut (a long token): never inside a surrogate pair.
      ?? (/[\ud800-\udbff]$/.test(head) ? CHUNK.max - 1 : CHUNK.max);
    out.push(rest.slice(0, at).trimEnd());
    // Indentation of the next line of code stays.
    rest = rest.slice(at).replace(/^(?: +(?=\S)|\n)/, "");
  }
  if (rest.trim()) out.push(rest);
  return out.filter((t) => t.trim());
}

export function chunkPage(sections: Section[]): { chunks: Chunk[]; truncated: boolean } {
  const out: Chunk[] = [];
  for (const { heading, text } of sections) {
    let cur = "";
    const flush = () => { if (cur) out.push({ heading, text: cur }); cur = ""; };
    for (const block of text.split("\n\n").flatMap((b) => (b.length > CHUNK.max ? cut(b) : [b]))) {
      if (cur && cur.length + 2 + block.length > CHUNK.target) flush();
      cur = cur ? `${cur}\n\n${block}` : block;
    }
    flush();
  }
  return { chunks: out.slice(0, CHUNK.perDocument), truncated: out.length > CHUNK.perDocument };
}
