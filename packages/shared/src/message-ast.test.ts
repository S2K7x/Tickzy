import { describe, expect, it } from "vitest";
import { parseMessageDoc } from "./message-ast.ts";

/** ADR-035: the renderer's gatekeeper — anything outside the allowlist or limits → null (show plain text). */
describe("parseMessageDoc", () => {
  const p = (c: unknown[]) => ({ v: 1, blocks: [{ t: "p", c }] });
  it("accepts the allowlisted shapes", () => {
    const d = { v: 1, blocks: [
      { t: "h", level: 2, c: [{ t: "text", v: "Title" }] },
      { t: "p", c: [{ t: "text", v: "a", m: ["b", "i"] }, { t: "br" }, { t: "link", href: "https://x.example/", c: [{ t: "text", v: "x" }] }, { t: "img", cid: "a@b", alt: "" }] },
      { t: "list", ordered: false, items: [[{ t: "p", c: [{ t: "text", v: "i" }] }]] },
      { t: "quote", c: [{ t: "pre", v: "code" }] }, { t: "hr" },
    ] };
    expect(parseMessageDoc(d)).toBe(d);
  });
  it.each([
    ["wrong version", { v: 2, blocks: [] }],
    ["no blocks", { v: 1, blocks: [] }],
    ["unknown block", { v: 1, blocks: [{ t: "html", v: "<b>x</b>" }] }],
    ["unknown inline", p([{ t: "script", v: "x" }])],
    ["unknown mark", p([{ t: "text", v: "x", m: ["style"] }])],
    ["javascript link", p([{ t: "link", href: "javascript:alert(1)", c: [] }])],
    ["unnormalised link", p([{ t: "link", href: "HTTPS://X.example", c: [] }])],
    ["nested link", p([{ t: "link", href: "https://a.example/", c: [{ t: "link", href: "https://b.example/", c: [] }] }])],
    ["heading level 4", { v: 1, blocks: [{ t: "h", level: 4, c: [] }] }],
    ["text not a string", p([{ t: "text", v: 5 }])],
    ["too deep", { v: 1, blocks: [Array.from({ length: 30 }).reduce<unknown>((acc) => ({ t: "quote", c: [acc] }), { t: "hr" })] }],
    ["too many nodes", p(Array.from({ length: 6000 }, () => ({ t: "br" })))],
    ["too much text", p([{ t: "text", v: "x".repeat(300_001) }])],
  ])("rejects %s", (_name, value) => expect(parseMessageDoc(value)).toBeNull());
});
