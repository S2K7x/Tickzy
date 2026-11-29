import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import axe from "axe-core";
import { MessageBody } from "./MessageBody.tsx";

/** ADR-035: formatted bodies rendered from the allowlist; anything invalid falls back to the plain text. */
afterEach(cleanup);

describe("MessageBody", () => {
  it("renders formatting, lists, quotes, code and safe links; flags a link whose text names another domain", async () => {
    const ast = { v: 1, blocks: [
      { t: "h", level: 1, c: [{ t: "text", v: "Export broken" }] },
      { t: "p", c: [{ t: "text", v: "It " }, { t: "text", v: "fails", m: ["b"] }, { t: "text", v: " in " }, { t: "text", v: "prod", m: ["code"] }, { t: "text", v: ". Log in at " },
        { t: "link", href: "https://evil-login.example/paypal", c: [{ t: "text", v: "paypal.com/login" }] }, { t: "text", v: " or see " },
        { t: "link", href: "https://www.globex.com/status", c: [{ t: "text", v: "globex.com/status" }] }] },
      { t: "list", ordered: true, items: [[{ t: "p", c: [{ t: "text", v: "Open export" }] }], [{ t: "p", c: [{ t: "text", v: "Run" }] }]] },
      { t: "quote", c: [{ t: "p", c: [{ t: "text", v: "Earlier note" }] }] },
      { t: "pre", v: "ERROR 504\n  at export()" },
      { t: "p", c: [{ t: "img", cid: "shot@globex", alt: "Error dialog" }] },
    ] };
    const { container } = render(<MessageBody text="plain fallback" ast={ast} />);
    expect(screen.getByRole("heading", { name: "Export broken" })).toBeTruthy();
    expect(screen.getByText("fails").tagName).toBe("STRONG");
    expect(screen.getByText("prod").tagName).toBe("CODE");
    const phish = screen.getByRole("link", { name: "paypal.com/login" });
    expect(phish.getAttribute("href")).toBe("https://evil-login.example/paypal");
    expect(phish.getAttribute("rel")).toBe("noopener noreferrer nofollow ugc");
    expect(phish.getAttribute("target")).toBe("_blank");
    expect(screen.getByText("opens evil-login.example").getAttribute("title")).toMatch(/says paypal\.com, but it opens evil-login\.example/);
    expect(screen.queryByText(/opens globex\.com/)).toBeNull(); // www. and same domain are not a mismatch
    expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Open export", "Run"]);
    expect(container.querySelector("blockquote")?.textContent).toBe("Earlier note");
    expect(container.querySelector("pre")?.textContent).toBe("ERROR 504\n  at export()");
    expect(screen.getByText("Image: Error dialog (not imported yet)")).toBeTruthy();
    expect(screen.queryByText("plain fallback")).toBeNull();
    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });

  it.each([
    ["no tree", null],
    ["unknown node", { v: 1, blocks: [{ t: "html", v: "<img src=x onerror=alert(1)>" }] }],
    ["javascript link", { v: 1, blocks: [{ t: "p", c: [{ t: "link", href: "javascript:alert(1)", c: [{ t: "text", v: "x" }] }] }] }],
  ])("falls back to the plain text for %s", (_n, ast) => {
    const { container } = render(<MessageBody text={"line 1\nline 2"} ast={ast} />);
    expect(container.textContent).toBe("line 1\nline 2");
    expect(container.querySelector("a, img")).toBeNull();
  });
});
