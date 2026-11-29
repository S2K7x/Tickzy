import { describe, expect, it } from "vitest";
import { parseMessageDoc, safeHref } from "@tickzy/shared/message-ast";
import { docText, emailHtmlToDoc, formattedEmail } from "./html-ast.ts";

/** T-302b (ADR-035, TM-7, SEC-5): email HTML → allowlisted MessageDoc. */
const doc = (html: string) => emailHtmlToDoc(html).doc;
const json = (html: string) => JSON.stringify(doc(html));

describe("allowlist: nothing executable or styleable survives", () => {
  const vectors: [string, string][] = [
    ["script", `<p>hi</p><script>alert(1)</script>`],
    ["event handler", `<p onclick="alert(1)" onmouseover="alert(2)">hi <b onfocus=alert(3)>x</b></p>`],
    ["img onerror", `<p>hi<img src=x onerror=alert(1)></p>`],
    ["javascript: link", `<p><a href="javascript:alert(1)">click</a></p>`],
    ["entity-encoded scheme", `<p><a href="&#106;avascript&#58;alert(1)">click</a></p>`],
    ["scheme with control chars", `<p><a href="java\tscript:alert(1)">click</a><a href=" javascript:alert(1)">b</a></p>`],
    ["vbscript / data / file", `<p><a href="vbscript:x">a</a><a href="data:text/html,<script>alert(1)</script>">b</a><a href="file:///etc/passwd">c</a></p>`],
    ["protocol-relative / relative", `<p><a href="//evil.example/x">a</a><a href="/admin">b</a></p>`],
    ["svg", `<p>hi</p><svg><script>alert(1)</script><a xlink:href="javascript:alert(1)">x</a></svg>`],
    ["math", `<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>`],
    ["iframe / object / embed", `<iframe src="https://evil"></iframe><object data="x"></object><embed src="y"><p>hi</p>`],
    ["form", `<form action="https://evil"><input name=password value=secret><button>Send</button></form><p>hi</p>`],
    ["style / css", `<style>body{background:url(https://track)}</style><p style="background:url(https://track)">hi</p>`],
    ["meta refresh / base", `<meta http-equiv="refresh" content="0;url=https://evil"><base href="https://evil/"><p>hi</p>`],
    ["template / noscript", `<template><script>alert(1)</script></template><noscript><img src=x onerror=alert(1)></noscript><p>hi</p>`],
    ["mXSS namespace confusion", `<svg></p><style><a id="</style><img src=1 onerror=alert(1)>">`],
  ];
  for (const [name, html] of vectors) {
    it(name, () => {
      const out = json(html);
      expect(out).not.toMatch(/alert|onerror|onclick|javascript|vbscript|script|style|evil|passwd|secret|xlink|data:text/i);
      const d = doc(html);
      if (d) expect(parseMessageDoc(d)).toBe(d); // structurally valid by the shared allowlist
    });
  }

  it("keeps only http(s)/mailto links, normalised", () => {
    expect(safeHref("https://app.example.com/a b")).toBeNull();
    expect(safeHref("HTTPS://App.Example.com/x?y=1")).toBe("https://app.example.com/x?y=1");
    expect(safeHref("mailto:help@example.com")).toBe("mailto:help@example.com");
    expect(safeHref("ftp://x.com")).toBeNull();
    const d = doc(`<p><a href="https://docs.example.com/export">guide</a> and <a href="mailto:ops@globex.com">ops</a></p>`)!;
    expect(JSON.stringify(d)).toContain(`"href":"https://docs.example.com/export"`);
    expect(JSON.stringify(d)).toContain(`"href":"mailto:ops@globex.com"`);
  });
});

describe("structure", () => {
  it("emphasis, headings, lists, quotes, code, rules; layout tables flattened", () => {
    const d = doc(`<table><tr><td><h1>Release <i>notes</i></h1><p>We <strong>fixed</strong> <s>everything</s> <code>export</code>.</p>
      <ul><li>One</li><li>Two<ol><li>Nested</li></ol></li></ul><blockquote>Customer said</blockquote><pre>line 1\n  line 2</pre><hr></td></tr></table>`)!;
    expect(d.blocks.map((b) => b.t)).toEqual(["h", "p", "list", "quote", "pre", "hr"]);
    expect(d.blocks[0]).toEqual({ t: "h", level: 1, c: [{ t: "text", v: "Release " }, { t: "text", v: "notes", m: ["i"] }] });
    expect(d.blocks[4]).toEqual({ t: "pre", v: "line 1\n  line 2" });
    const list = d.blocks[2] as { items: { t: string }[][] };
    expect(list.items[1]!.map((b) => b.t)).toEqual(["p", "list"]);
  });

  it("collapses whitespace, merges adjacent text, drops empty paragraphs and nested link targets", () => {
    const d = doc(`<div>  Hello\n\n   <span>world</span>  </div><div> </div><p><a href="https://a.example/">outer <a href="https://b.example/">inner</a></a></p>`)!;
    expect(d.blocks[0]).toEqual({ t: "p", c: [{ t: "text", v: "Hello world" }] });
    // parse5 closes the outer <a> when the inner one opens (HTML spec): two sibling links, the space kept between them.
    expect(d.blocks[1]).toEqual({ t: "p", c: [{ t: "link", href: "https://a.example/", c: [{ t: "text", v: "outer " }] }, { t: "link", href: "https://b.example/", c: [{ t: "text", v: "inner" }] }] });
    expect(d.blocks).toHaveLength(2);
  });
});

describe("quoted history, signatures and images", () => {
  it("drops Gmail, Apple Mail, Thunderbird and Outlook history and signatures", () => {
    expect(docText(doc(`<div dir="ltr">New answer</div><div class="gmail_quote"><div class="gmail_attr">On Tue, Maya wrote:</div><blockquote class="gmail_quote">Old</blockquote></div>`)!)).toBe("New answer");
    expect(docText(doc(`<div>New</div><div><br><blockquote type="cite"><div>Old</div></blockquote></div>`)!)).toBe("New");
    expect(docText(doc(`<p>New</p><div class="moz-cite-prefix">On 1/2 Maya wrote:<br></div><blockquote type="cite">Old</blockquote><pre class="moz-signature">-- Hank</pre>`)!)).toBe("New");
    expect(docText(doc(`<div>New</div><div id="Signature">Hank | Globex</div><div id="appendonsend"></div><hr><div id="divRplyFwdMsg"><b>From:</b> Maya</div><div>Old body</div>`)!)).toBe("New");
    expect(docText(doc(`<div class="WordSection1"><p>New</p><div id="divRplyFwdMsg">From: Maya</div><p>Old</p></div><p>After</p>`)!)).toBe("New"); // everything after Outlook's marker is history
  });

  it("remote and data: images are dropped and counted; cid: images are kept as references", () => {
    const r = emailHtmlToDoc(`<p>See <img src="cid:shot1@globex" alt="Error dialog"><img src="https://t.example/pixel.gif" width=1><img src="data:image/png;base64,AAAA"></p>`);
    expect(r.imagesBlocked).toBe(2);
    expect(r.inlineImages).toBe(1);
    expect(r.doc!.blocks[0]).toEqual({ t: "p", c: [{ t: "text", v: "See " }, { t: "img", cid: "shot1@globex", alt: "Error dialog" }] });
  });
});

describe("formattedEmail: stored only when it adds formatting and agrees with the plain text", () => {
  it("plain HTML → nothing stored (the text is equivalent)", () => {
    expect(formattedEmail(`<div>Hello</div><div>Thanks</div>`, "Hello\nThanks").doc).toBeNull();
    expect(formattedEmail(undefined, "x").doc).toBeNull();
  });
  it("formatted HTML that matches the text is kept", () => {
    expect(formattedEmail(`<p>Export <b>fails</b> after <a href="https://x.example/log">30s</a>.</p>`, "Export fails after 30s.").doc).not.toBeNull();
  });
  it("HTML that kept history the text stripped (or lost what it kept) falls back to the text", () => {
    const longHistory = `<p><b>Short</b> answer</p><div>${"Old quoted history line. ".repeat(80)}</div>`;
    expect(formattedEmail(longHistory, "Short answer").doc).toBeNull();
    expect(formattedEmail(`<p><b>Hi</b></p>`, "Hi — and here is the full forwarded content the text kept. ".repeat(10)).doc).toBeNull();
  });
});

describe("cost stays linear on hostile input", () => {
  const time = (html: string) => { const t = performance.now(); const r = emailHtmlToDoc(html); return { ms: performance.now() - t, r }; };
  it("deep nesting, misnested formatting, link floods, huge paragraphs", () => {
    const cases = {
      deepDivs: "<div>".repeat(100_000) + "x",
      misnested: "<b><i><u><s>x</b></i></u></s>".repeat(20_000),
      links: `<a href="https://e.example/">x</a>`.repeat(15_000),
      paragraphs: "<p>x</p>".repeat(60_000),
      lists: "<ul><li>".repeat(30_000),
      giantText: `<p>${"word ".repeat(100_000)}</p>`,
    };
    for (const [name, html] of Object.entries(cases)) {
      const { ms, r } = time(html);
      expect(ms, name).toBeLessThan(2000);
      if (r.doc) expect(parseMessageDoc(r.doc), name).toBe(r.doc);
      expect(JSON.stringify(r.doc ?? {}).length, name).toBeLessThanOrEqual(256 * 1024);
    }
  });
});
