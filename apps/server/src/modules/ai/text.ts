/** Small text helpers shared by the AI features. */
/** Cuts a text to a size in bytes as sent (JSON-escaped). */
export function clip(text: string, maxBytes: number): string {
  let used = 0;
  let out = "";
  for (const ch of text.slice(0, maxBytes)) {
    used += Buffer.byteLength(JSON.stringify(ch)) - 2;
    if (used > maxBytes) return `${out}…`;
    out += ch;
  }
  return text.length > maxBytes ? `${out}…` : out;
}
/** Bytes of a text as sent (JSON-escaped). */
export const size = (text: string) => Buffer.byteLength(JSON.stringify(text)) - 2;

/** One line without control characters, cut at a length. */
// eslint-disable-next-line no-control-regex -- removing control characters is the point
export const line = (text: string, max: number) => [...text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim()].slice(0, max).join("").trim();
