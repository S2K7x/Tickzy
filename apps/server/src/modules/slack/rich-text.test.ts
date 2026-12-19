import { describe, expect, it } from "vitest";
import { parseMessageDoc } from "@tickzy/shared/message-ast";
import { formattedSlack, richTextToDoc, slackLabels, trimRichText } from "./rich-text.ts";

/** T-305b-2: Slack rich text → the ADR-035 tree. Shapes follow Slack's `rich_text` block as sent by the client. */
const rt = (...elements: unknown[]) => [{ type: "rich_text", block_id: "b1", elements }];
const section = (...elements: unknown[]) => ({ type: "rich_text_section", elements });
const text = (t: string, style?: Record<string, boolean>) => ({ type: "text", text: t, ...(style ? { style } : {}) });
const names = { user: (id: string) => ({ U0MAYA: "Maya" } as Record<string, string>)[id], label: (id: string) => ({ C0SUP: "support", S0ON: "oncall" } as Record<string, string>)[id] };
const convert = (blocks: unknown) => richTextToDoc(trimRichText(blocks), names);

describe("Slack rich text → formatted tree", () => {
  it("styles, links, mentions, emoji, broadcasts and line breaks", () => {
    const doc = convert(rt(section(
      text("Hi "), { type: "user", user_id: "U0MAYA" }, text(", export is "), text("broken", { bold: true, italic: true }), text(" since "), text("v2.1", { code: true }),
      text(" "), text("old", { strike: true }), text("\nsee "), { type: "link", url: "https://status.globex.com/x", text: "status" }, text(" in "), { type: "channel", channel_id: "C0SUP" },
      text(" "), { type: "broadcast", range: "here" }, text(" "), { type: "usergroup", usergroup_id: "S0ON" }, text(" "), { type: "emoji", name: "thumbsup", unicode: "1f44d" },
      { type: "emoji", name: "party_parrot" }, { type: "user", user_id: "U0UNKNOWN" },
    )));
    expect(doc).toEqual({ v: 1, blocks: [{ t: "p", c: [
      { t: "text", v: "Hi @Maya, export is " }, { t: "text", v: "broken", m: ["b", "i"] }, { t: "text", v: " since " }, { t: "text", v: "v2.1", m: ["code"] },
      { t: "text", v: " " }, { t: "text", v: "old", m: ["s"] }, { t: "br" }, { t: "text", v: "see " }, { t: "link", href: "https://status.globex.com/x", c: [{ t: "text", v: "status" }] },
      { t: "text", v: " in #support @here @oncall 👍:party_parrot:@U0UNKNOWN" },
    ] }] });
    expect(parseMessageDoc(doc)).not.toBeNull();
  });

  it("blank lines split paragraphs; quotes and code blocks", () => {
    const doc = convert(rt(
      section(text("First line\nsecond line\n\nNew paragraph\n")),
      { type: "rich_text_quote", elements: [text("They said "), text("no", { bold: true })] },
      { type: "rich_text_preformatted", elements: [text("SELECT *\n  FROM t; -- <b>"), { type: "link", url: "https://x.io", text: "x" }], border: 0 },
    ));
    expect(doc!.blocks).toEqual([
      { t: "p", c: [{ t: "text", v: "First line" }, { t: "br" }, { t: "text", v: "second line" }] },
      { t: "p", c: [{ t: "text", v: "New paragraph" }] },
      { t: "quote", c: [{ t: "p", c: [{ t: "text", v: "They said " }, { t: "text", v: "no", m: ["b"] }] }] },
      { t: "pre", v: "SELECT *\n  FROM t; -- <b>x" },
    ]);
  });

  it("bullet and numbered lists, nested by indent", () => {
    const list = (style: string, indent: number, ...items: string[]) => ({ type: "rich_text_list", style, indent, border: 0, elements: items.map((i) => section(text(i))) });
    const doc = convert(rt(section(text("Steps:")), list("ordered", 0, "Open settings", "Click export"), list("bullet", 1, "CSV", "XLSX"), list("ordered", 0, "Wait")));
    const p = (v: string) => ({ t: "p", c: [{ t: "text", v }] });
    expect(doc!.blocks).toEqual([
      p("Steps:"),
      { t: "list", ordered: true, items: [[p("Open settings")], [p("Click export"), { t: "list", ordered: false, items: [[p("CSV")], [p("XLSX")]] }]] },
      { t: "list", ordered: true, items: [[p("Wait")]] },
    ]);
    expect(parseMessageDoc(doc)).not.toBeNull();
  });

  it("unsafe links become text; unknown elements, block types and fields are dropped at ingest", () => {
    const trimmed = trimRichText([
      { type: "section", text: { type: "mrkdwn", text: "*not rich text*" } },
      { type: "rich_text", elements: [section(
        { type: "link", url: "javascript:alert(1)", text: "click" }, text(" "), { type: "link", url: "data:text/html,<script>x</script>" },
        { type: "image", image_url: "https://tracker.example/p.gif" }, { type: "user", user_id: "<script>" }, text("ok", { bold: true, color: true } as never),
      ), { type: "rich_text_unknown", elements: [text("x")] }] },
    ]);
    expect(JSON.stringify(trimmed)).not.toContain("tracker");
    expect(JSON.stringify(trimmed)).not.toContain("not rich text");
    expect(richTextToDoc(trimmed, names)!.blocks).toEqual([{ t: "p", c: [{ t: "text", v: "click data:text/html,<script>x</script>" }, { t: "text", v: "ok", m: ["b"] }] }]);
    expect(trimRichText("x")).toBeUndefined();
    expect(trimRichText([{ type: "rich_text", elements: [] }])).toBeUndefined();
    expect(convert(rt(section(text("\n\n"))))).toBeNull();
  });

  it("emoji code points are validated (no surrogates or control characters)", () => {
    const emoji = (unicode: string) => JSON.stringify(convert(rt(section(text("a"), { type: "emoji", name: "x", unicode }))));
    expect(emoji("1f469-200d-1f4bb")).toContain("👩‍💻");
    expect(emoji("d800")).toContain(":x:");
    expect(emoji("0")).toContain(":x:");
    expect(emoji("110000")).toContain(":x:");
    expect(emoji("1f44d;alert")).toContain(":x:");
  });

  it("labels for channels and user groups come from Slack's text", () => {
    expect([...slackLabels("in <#C0SUP|support> ping <!subteam^S0ON|@oncall> <#C0NOLABEL>")]).toEqual([["C0SUP", "support"], ["S0ON", "oncall"]]);
  });

  it("stored only when it adds formatting and agrees with the plain text; caps keep hostile input bounded", () => {
    const plain = rt(section(text("Just text")));
    expect(formattedSlack(trimRichText(plain), "Just text", names)).toBeNull();
    const bold = rt(section(text("Export "), text("fails", { bold: true })));
    expect(formattedSlack(trimRichText(bold), "Export *fails*", names)).not.toBeNull();
    expect(formattedSlack(trimRichText(bold), "Something completely different and much longer than the rich text says, so it must not show", names)).toBeNull();
    expect(formattedSlack(undefined, "x", names)).toBeNull();
    const huge = rt(...Array.from({ length: 5000 }, () => section(...Array.from({ length: 50 }, () => text("y".repeat(10_000), { bold: true })))));
    const t0 = performance.now();
    const trimmed = trimRichText(huge)!;
    expect(trimmed.length).toBeLessThanOrEqual(200);
    expect(trimmed.flatMap((b) => b.elements ?? []).length).toBeLessThanOrEqual(2000);
    richTextToDoc(trimmed, names); // over the byte limit → null, but bounded
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});
