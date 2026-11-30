// Real-stack check of T-302b-2 (attachments, ADR-036): server + worker + Postgres with filesystem storage, a real
// clamd, and FILES_ORIGIN on a different host than the app. Postmark is simulated by POSTing its webhook.
// Usage: node scripts/e2e-attachments.cjs <server-log-path> <screenshot-dir>
// Server env: INBOUND_EMAIL_DOMAIN=inbound.tickzy.test POSTMARK_INBOUND_USER=postmark-inbound
//   POSTMARK_INBOUND_PASSWORD=e2e-webhook-password-0123456789 ATTACHMENT_STORAGE=fs ATTACHMENT_FS_DIR=<dir>
//   ATTACHMENT_SCANNER=clamav CLAMD_PORT=3310 FILES_ORIGIN=http://127.0.0.1:3000 FILES_SIGNING_SECRET=<32+ chars>
// Web preview: TICKZY_FILES_ORIGIN=http://127.0.0.1:3000 (the CSP must allow images from the files origin).
const path = require("path");
const zlib = require("zlib");
const { chromium, BASE, API, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);
const FILES = "http://127.0.0.1:3000";
const auth = `Basic ${Buffer.from("postmark-inbound:e2e-webhook-password-0123456789").toString("base64")}`;
const EICAR = ["X5O!P%@AP[4\\PZX54(P^)7CC)7}$", "EICAR-STANDARD-ANTIVIRUS-", "TEST-FILE!$H+H*"].join("");

/** A real PNG (solid colour) so the browser has something to decode. */
function png(w, h, rgb) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: w }, () => Buffer.from(rgb)))]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))), chunk("IEND", Buffer.alloc(0))]);
}

(async () => {
  const browser = await chromium.launch();
  const stamp = Date.now().toString(36);
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const cspErrors = [];
  page.on("console", (msg) => { if (/Content Security Policy|Refused to/.test(msg.text())) cspErrors.push(msg.text()); });
  await signUpWithWorkspace(page, `files-${stamp}@example.com`, "Files Co", `files-${stamp}`);
  const ws = await page.evaluate(() => localStorage.getItem("tickzy.workspace"));
  const api = (method, url, body) => page.evaluate(async ([m, u, b, w]) => {
    const r = await fetch(u, { method: m, headers: { "content-type": "application/json", "tickzy-workspace": w }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, json: await r.json().catch(() => null) };
  }, [method, url, body, ws]);
  const address = (await api("POST", "/v1/channels/email/addresses", { name: "Support" })).json.address;

  const shot = png(120, 60, [37, 99, 235]);
  const mid = `<files-${stamp}@globex-e2e.com>`;
  const r = await fetch(`${API}/ingest/email`, { method: "POST", headers: { "content-type": "application/json", authorization: auth }, body: JSON.stringify({
    MessageID: `pm-files-${stamp}`, FromFull: { Email: "hank@globex-e2e.com", Name: "Hank Scorpio" }, OriginalRecipient: address, Subject: "Export error with screenshot",
    TextBody: "The export fails, see the screenshot Error dialog and the logs.", HtmlBody: `<p>The export <b>fails</b>, see the screenshot <img src="cid:ii_shot" alt="Error dialog"> and the logs.</p>`,
    Headers: [{ Name: "Message-ID", Value: mid }, { Name: "X-Spam-Tests", Value: "DKIM_VALID_AU" }],
    Attachments: [
      { Name: "screenshot.png", ContentType: "image/png", Content: shot.toString("base64"), ContentLength: shot.length, ContentID: "ii_shot" },
      { Name: "export-logs.zip", ContentType: "application/zip", Content: Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("zip")]).toString("base64"), ContentLength: 7 },
      { Name: "invoice.txt", ContentType: "text/plain", Content: Buffer.from(EICAR).toString("base64"), ContentLength: EICAR.length },
      { Name: "report.html", ContentType: "text/html", Content: Buffer.from("<script>document.title='pwned'</script>").toString("base64"), ContentLength: 40 },
    ],
  }) });
  check(r.status === 200, "Postmark webhook with 4 attachments accepted");
  let issue;
  for (let i = 0; i < 40 && !issue; i++) { await page.waitForTimeout(500); issue = (await api("GET", "/v1/issues?status=triage,waiting_on_us,waiting_on_customer,blocked")).json.data.find((x) => x.title === "Export error with screenshot"); }

  await page.goto(`${BASE}/inbox?issue=${issue.key}`);
  const tl = page.getByRole("list", { name: "Timeline" });
  const list = tl.getByRole("list", { name: "Attachments" });
  // The worker scans asynchronously; realtime refreshes the open timeline (no reload).
  await list.getByText("Blocked: malware detected").waitFor({ timeout: 20000 });
  check(true, "EICAR file blocked after the real ClamAV scan (live update)");
  const img = tl.getByRole("img", { name: "Error dialog" });
  await img.waitFor({ timeout: 10000 });
  await img.scrollIntoViewIfNeeded();
  await page.waitForFunction((el) => el.complete, await img.elementHandle(), { timeout: 10000 });
  const loaded = await img.evaluate((el) => el.naturalWidth === 120 && el.currentSrc);
  check(typeof loaded === "string" && loaded.startsWith(`${FILES}/files/`), `inline image decoded from the files origin (${String(loaded).slice(0, 40)}…)`);
  check(!(await list.getByText("screenshot.png").count()), "an image shown in the text is not repeated in the list");
  const zip = list.getByRole("link", { name: "export-logs.zip" });
  const zipHref = await zip.getAttribute("href");
  check(zipHref.startsWith(`${FILES}/files/f?t=`), "download link points at the separate files origin");
  const res = await page.request.get(zipHref);
  check(res.status() === 200 && /^attachment; filename="export-logs.zip"/.test(res.headers()["content-disposition"]) && res.headers()["content-type"] === "application/octet-stream"
    && res.headers()["content-security-policy"] === "default-src 'none'; sandbox" && res.headers()["x-content-type-options"] === "nosniff", "download is forced (attachment, octet-stream, sandbox, nosniff)");
  const htmlHref = await list.getByRole("link", { name: "report.html" }).getAttribute("href");
  const htmlRes = await page.request.get(htmlHref);
  check(htmlRes.headers()["content-type"] === "application/octet-stream" && /^attachment/.test(htmlRes.headers()["content-disposition"]), "an HTML attachment is never served as a page");
  check((await page.request.get(`${API}${new URL(zipHref).pathname}${new URL(zipHref).search}`)).status() === 404, "the same link on the API host is refused (files only on the files origin)");
  check((await page.request.get(`${FILES}/v1/auth/session`)).status() === 404, "the API is not reachable on the files origin");
  check(!(await list.getByRole("link", { name: "invoice.txt" }).count()), "the infected file has no link");
  check(cspErrors.length === 0, `no CSP violations (${cspErrors.length})`);
  await page.screenshot({ path: path.join(shots, "attachments-1440.png") });
  await axeCheck(page, "attachments (light, incl. contrast)");
  await page.emulateMedia({ colorScheme: "dark" });
  await axeCheck(page, "attachments (dark, incl. contrast)");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  check(await noOverflow(page), "390px: no overflow with attachments and an inline image");
  await page.screenshot({ path: path.join(shots, "attachments-390.png") });
  await browser.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
