// Real-stack check of T-303b-1 (custom sending domains, ADR-037): server + worker + Postgres with
// EMAIL_TRANSPORT=postmark and POSTMARK_ACCOUNT_TOKEN, against a fake Postmark (Domains API + Email API) started here.
// Usage: node scripts/e2e-sending-domain.cjs <server-log-path> <screenshot-dir>
// Server env: EMAIL_TRANSPORT=postmark POSTMARK_SERVER_TOKEN=e2e-server-token-0123 POSTMARK_ACCOUNT_TOKEN=e2e-account-token-0123
//   POSTMARK_API_URL=http://127.0.0.1:4599 EMAIL_FROM_ADDRESS=support@mail.e2e.test INBOUND_EMAIL_DOMAIN=inbound.tickzy.test
//   POSTMARK_INBOUND_USER=postmark-inbound POSTMARK_INBOUND_PASSWORD=e2e-webhook-password-0123456789
const fs = require("fs");
const http = require("http");
const path = require("path");
const { chromium, BASE, API, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);
const RUN = Date.now().toString(36);
const DOMAIN = `acme-${RUN}.example`;

const sent = [];
const domains = new Map();
let dnsLive = false;
let n = 0;
const view = (d) => ({ ID: d.ID, Name: d.Name, DKIMVerified: d.v, DKIMHost: d.v ? `2026pm._domainkey.${d.Name}` : "", DKIMTextValue: d.v ? "k=rsa;p=LIVEKEY" : "",
  DKIMPendingHost: d.v ? "" : `2026pm._domainkey.${d.Name}`, DKIMPendingTextValue: d.v ? "" : "k=rsa;p=PENDINGKEY", ReturnPathDomain: `pm-bounces.${d.Name}`,
  ReturnPathDomainCNAMEValue: "pm.mtasv.net", ReturnPathDomainVerified: d.rp });
const fake = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const body = raw ? JSON.parse(raw) : {};
    const reply = (s, j) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(j)); };
    if (req.url === "/email") {
      sent.push(body);
      if (body.Tag === "system") fs.appendFileSync(logPath, `\n[fake-postmark] to=${body.To} ${body.TextBody}\n`);
      return reply(200, { MessageID: `pm-sd-${RUN}-${++n}`, ErrorCode: 0, Message: "OK" });
    }
    if (req.headers["x-postmark-account-token"] !== "e2e-account-token-0123") return reply(401, { ErrorCode: 10, Message: "bad token" });
    const m = /^\/domains(?:\/(\d+))?(?:\/(verifyDkim|verifyReturnPath))?$/.exec(req.url);
    if (req.method === "POST" && m && !m[1]) { const d = { ID: 5000 + domains.size, Name: body.Name, v: false, rp: false }; domains.set(d.ID, d); return reply(200, view(d)); }
    const d = m && domains.get(Number(m[1]));
    if (!d) return reply(422, { ErrorCode: 510, Message: "not found" });
    if (req.method === "DELETE") { domains.delete(d.ID); return reply(200, { ErrorCode: 0 }); }
    if (m[2] === "verifyDkim") d.v ||= dnsLive;
    if (m[2] === "verifyReturnPath") { if (!dnsLive) return reply(422, { ErrorCode: 523, Message: "add a CNAME" }); d.rp = true; }
    return reply(200, view(d));
  });
});

(async () => {
  await new Promise((r) => fake.listen(4599, "127.0.0.1", r));
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await signUpWithWorkspace(page, `domain-${RUN}@example.com`, "Acme Cloud", `domain-${RUN}`);
  await page.goto(`${BASE}/settings/email`);
  await page.getByRole("heading", { name: "Email" }).waitFor();
  check(await page.getByRole("link", { name: "Email" }).getAttribute("aria-current") === "page", "Settings nav shows Email");
  await page.getByLabel("Label").fill("Support");
  await page.getByRole("button", { name: "Create address" }).click();
  const addrEl = page.getByText(/@inbound\.tickzy\.test$/);
  await addrEl.waitFor();
  const address = (await addrEl.textContent()).trim();
  check(/^domain-.+@inbound\.tickzy\.test$/.test(address), `forwarding address created in the UI (${address})`);

  await page.getByLabel("Send as").fill("help");
  await page.getByLabel("Your domain").fill(DOMAIN);
  await page.getByRole("button", { name: "Add domain" }).click();
  const records = page.getByRole("list", { name: "DNS records" });
  await records.waitFor();
  check(await records.getByText(`2026pm._domainkey.${DOMAIN}`).isVisible() && await records.getByText("k=rsa;p=PENDINGKEY").isVisible(), "DKIM TXT record to publish is shown");
  check(await records.getByText(`pm-bounces.${DOMAIN}`).isVisible() && await records.getByText("pm.mtasv.net").isVisible(), "Return-Path CNAME record is shown");
  check(await page.getByText("Waiting for DNS").isVisible(), "status: waiting for DNS");
  await page.screenshot({ path: path.join(shots, "sending-domain-pending-1440.png") });
  await axeCheck(page, "email settings, pending (light, incl. contrast)");

  await page.getByRole("button", { name: "Check DNS records" }).click();
  await page.getByText(/Not verified yet\. DNS changes can take up to 48 hours/).waitFor();
  check(true, "checking before DNS is published says not verified yet");

  // Before verification a reply still comes from the default sender.
  const auth = `Basic ${Buffer.from("postmark-inbound:e2e-webhook-password-0123456789").toString("base64")}`;
  const inbound = (i) => fetch(`${API}/ingest/email`, { method: "POST", headers: { "content-type": "application/json", authorization: auth }, body: JSON.stringify({
    MessageID: `pm-in-${RUN}-${i}`, FromFull: { Email: "hank@globex-e2e.com", Name: "Hank" }, OriginalRecipient: address, Subject: `Domain test ${i}`, TextBody: "Hello",
    Headers: [{ Name: "Message-ID", Value: `<sd-${RUN}-${i}@globex-e2e.com>` }, { Name: "X-Spam-Tests", Value: "DKIM_VALID_AU" }] }) });
  const ws = await page.evaluate(() => localStorage.getItem("tickzy.workspace"));
  const issueFor = async (subject) => {
    for (let i = 0; i < 40; i++) {
      const r = await page.evaluate(async ([w]) => (await fetch("/v1/issues?status=triage,waiting_on_us,waiting_on_customer,blocked", { headers: { "tickzy-workspace": w } })).json(), [ws]);
      const hit = r.data.find((x) => x.title === subject);
      if (hit) return hit;
      await page.waitForTimeout(500);
    }
    throw new Error(`no issue ${subject}`);
  };
  const replyFromUi = async (i, text) => {
    await inbound(i);
    const issue = await issueFor(`Domain test ${i}`);
    await page.goto(`${BASE}/inbox?issue=${issue.key}`);
    await page.getByLabel("Reply to the customer").fill(text);
    await page.getByRole("button", { name: "Send" }).click();
    for (let k = 0; k < 60; k++) { const s = sent.find((x) => x.TextBody === text); if (s) return s; await page.waitForTimeout(250); }
    throw new Error("reply not sent");
  };
  const before = await replyFromUi(1, "Reply before verification");
  check(/<support@mail\.e2e\.test>$/.test(before.From), `unverified domain is not used (${before.From})`);

  dnsLive = true;
  await page.goto(`${BASE}/settings/email`);
  await page.getByRole("button", { name: "Check DNS records" }).click();
  await page.getByText("Verified: replies now come from your domain.").waitFor();
  check(await page.getByText("Verified", { exact: true }).first().isVisible() && await page.getByText(`help@${DOMAIN}`).isVisible(), "verified; shows the address replies come from");
  await page.screenshot({ path: path.join(shots, "sending-domain-verified-1440.png") });

  const after = await replyFromUi(2, "Reply after verification");
  const mid = after.Headers.find((h) => h.Name === "Message-ID").Value;
  check(after.From.endsWith(`<help@${DOMAIN}>`) && mid.endsWith(`@${DOMAIN}>`), `reply comes from the verified domain (${after.From}, ${mid})`);

  await page.goto(`${BASE}/settings/email`);
  await page.getByRole("list", { name: "DNS records" }).waitFor();
  await page.emulateMedia({ colorScheme: "dark" });
  await axeCheck(page, "email settings, verified (dark, incl. contrast)");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  check(await noOverflow(page), "390px: long DNS values wrap, no overflow");
  await page.screenshot({ path: path.join(shots, "sending-domain-390.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("button", { name: "Remove domain" }).click();
  await page.getByRole("button", { name: "Confirm remove" }).click();
  await page.getByText("Removed. Replies are sent from Tickzy's address again.").waitFor();
  check(domains.size === 0 && await page.getByLabel("Your domain").isVisible(), "removing deletes it at the provider and offers to add one again");

  await browser.close();
  fake.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
