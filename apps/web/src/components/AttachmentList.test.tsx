import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { AttachmentList, formatSize } from "./AttachmentList.tsx";
import { MessageBody, shownImageIds } from "./MessageBody.tsx";
import type { Attachment } from "../lib/issues.ts";

/** T-302b-2b (ADR-036): every file says what happened to it; only served-safe files link, and only to the files origin. */
afterEach(cleanup);
const file = (over: Partial<Attachment>): Attachment => ({
  id: `att_${Math.random()}`, name: "f.bin", size: 2048, declared_type: "application/octet-stream", inline: false, content_id: null,
  state: "clean", detail: null, download_url: null, inline_url: null, ...over,
});

describe("AttachmentList", () => {
  it("links clean files and labels every other state", async () => {
    const { container } = render(<AttachmentList files={[
      file({ name: "logs.zip", download_url: "https://files.example/files/f?t=abc" }),
      file({ name: "scan.pdf", state: "pending" }),
      file({ name: "slack.csv", state: "importing" }),
      file({ name: "invoice.exe", state: "infected", detail: "Malware detected: Win.Trojan" }),
      file({ name: "big.iso", state: "not_stored", detail: "Larger than 25 MB.", size: 0 }),
      file({ name: "odd.bin", state: "error" }),
      file({ name: "dev.txt", state: "unscanned", download_url: "https://files.example/files/f?t=dev" }),
    ]} />);
    const items = within(screen.getByRole("list", { name: "Attachments" })).getAllByRole("listitem");
    expect(items.map((li) => li.textContent)).toEqual([
      "logs.zip2 KB", "scan.pdf2 KBScanning for viruses…", "slack.csv2 KBImporting from Slack…", "invoice.exe2 KBBlocked: malware detected", "big.isoNot imported: Larger than 25 MB.",
      "odd.bin2 KBNot available: could not be virus-scanned", "dev.txt2 KBNot virus-scanned",
    ]);
    expect(screen.getByRole("link", { name: "logs.zip" }).getAttribute("href")).toBe("https://files.example/files/f?t=abc");
    expect(screen.queryByRole("link", { name: "invoice.exe" })).toBeNull();
    expect(screen.getByText("Blocked: malware detected").getAttribute("title")).toBe("Malware detected: Win.Trojan");
    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(results.violations.map((v) => v.id)).toEqual([]);
    expect([formatSize(10), formatSize(4096), formatSize(3.5 * 1024 * 1024)]).toEqual(["10 B", "4 KB", "3.5 MB"]);
  });
});

describe("inline images in a formatted email", () => {
  const ast = { v: 1, blocks: [{ t: "p", c: [{ t: "text", v: "See " }, { t: "img", cid: "ii_1", alt: "Error dialog" }, { t: "img", cid: "ii_2", alt: "Second" }] }] };
  it("verified images show from the files origin; others say why they are not shown; shown ones leave the list", () => {
    const files = [
      file({ name: "shot.png", inline: true, content_id: "ii_1", inline_url: "https://files.example/files/f?t=img", download_url: "https://files.example/files/f?t=dl" }),
      file({ name: "two.png", inline: true, content_id: "ii_2", state: "pending" }),
    ];
    render(<MessageBody text="See" ast={ast} attachments={files} />);
    const img = screen.getByRole("img", { name: "Error dialog" });
    expect(img.getAttribute("src")).toBe("https://files.example/files/f?t=img");
    expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(screen.getByText("Image: Second (scanning for viruses…)")).toBeTruthy();
    expect([...shownImageIds(ast, files)]).toEqual(["ii_1"]);
  });
});
