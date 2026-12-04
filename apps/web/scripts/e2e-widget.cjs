// Real-stack check of T-308a (chat widget settings + visitor API, ADR-043). Server needs TOKEN_ENCRYPTION_KEYS and
// WIDGET_ORIGIN=http://widget.localhost:3000 (or set WIDGET_HOST to the widget origin's host).
// Usage: node scripts/e2e-widget.cjs <server-log-path> <screenshot-dir>
const crypto = require("crypto");
const http = require("http");
const path = require("path");
const { chromium, BASE, API, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);
const RUN = Date.now().toString(36);
let n = 0;
// With WIDGET_ORIGIN configured (T-308b) the visitor API is served only on the widget host: address it by Host header.
const WIDGET_HOST = process.env.WIDGET_HOST ?? "widget.localhost:3000";
function visitor(method, url, key, token, body) {
  const api = new URL(API);
  const payload = body ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: api.hostname, port: api.port, path: `/widget/v1${url}`, method,
      headers: { host: WIDGET_HOST, "tickzy-widget-key": key, ...(token ? { authorization: `Visitor ${token}` } : {}), ...(payload ? { "content-type": "application/json" } : {}) } }, (res) => {
      let raw = "";
      res.on("data", (c) => (raw += c));
      res.on("end", () => { let parsed = null; try { parsed = JSON.parse(raw); } catch { /* not JSON */ } resolve({ status: res.statusCode, body: parsed }); });
    });
    req.on("error", reject);
    req.end(payload ?? undefined);
  });
}
const say = (key, token, text) => visitor("POST", "/messages", key, token, { body: text, client_message_id: `e2e${RUN}${++n}` });

(async () => {
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await signUpWithWorkspace(page, `widget-${RUN}@example.com`, "Acme Cloud", `widget-${RUN}`);
  await page.goto(`${BASE}/settings`);
  await page.getByRole("link", { name: "Chat widget" }).click();
  await page.getByRole("button", { name: "Create chat widget" }).click();
  const secret = (await page.getByLabel("Identity secret").textContent()).trim();
  const key = (await page.locator("code").filter({ hasText: /^wk_/ }).textContent()).trim();
  check(/^wk_[a-z2-7]{26}$/.test(key) && secret.length >= 40, "widget created: key and secret shown");
  await page.getByLabel("Greeting").fill("Hi! Ask us anything.");
  await page.getByLabel(/Allowed websites/).fill("https://app.globex.com\nhttp://evil.example.com");
  await page.getByRole("button", { name: "Save widget" }).click();
  await page.getByRole("alert").waitFor();
  check(true, "an http (non-localhost) origin is refused with an error");
  await page.getByLabel(/Allowed websites/).fill("https://app.globex.com");
  await page.getByRole("button", { name: "Save widget" }).click();
  await page.getByText("Widget saved.").waitFor();
  await page.reload();
  await page.getByLabel(/Allowed websites/).waitFor();
  check(await page.getByLabel(/Allowed websites/).inputValue() === "https://app.globex.com" && !(await page.getByLabel("Identity secret").count()), "settings persisted; secret hidden after reload");
  await page.screenshot({ path: path.join(shots, "widget-settings-1440.png") });
  await axeCheck(page, "Chat widget settings (light, incl. contrast)");

  // Visitor API: anonymous visitor writes → issue appears in the inbox live.
  const anon = await visitor("POST", "/session", key, null, {});
  check(anon.status === 200 && anon.body.widget.greeting === "Hi! Ask us anything." && !anon.body.verified, "anonymous session gets the greeting");
  await page.goto(`${BASE}/inbox`);
  await page.getByRole("heading", { name: "Inbox" }).waitFor();
  check((await say(key, anon.body.visitor_token, "Widget: export button does nothing")).status === 201, "visitor message accepted");
  const row = page.getByText("Widget: export button does nothing").first();
  await row.waitFor({ timeout: 20000 });
  check(true, "visitor message became an issue in the inbox (live)");

  // Verified user; agent replies + internal note from the UI; visitor sees only the reply.
  const userHash = crypto.createHmac("sha256", secret).update("user-42").digest("hex");
  const ver = await visitor("POST", "/session", key, null, { identity: { user_id: "user-42", user_hash: userHash, name: "Dana" } });
  check(ver.body.verified === true, "HMAC-signed identity verified");
  await say(key, ver.body.visitor_token, "Verified: SSO loops for me");
  await page.getByText("Verified: SSO loops for me").first().click({ timeout: 20000 });
  await page.getByLabel("Reply to the customer").fill("Looking into SSO now");
  await page.getByRole("button", { name: "Send" }).click();
  const tl = page.getByRole("list", { name: "Timeline" });
  await tl.getByText("Looking into SSO now").waitFor();
  let seen = [];
  for (let i = 0; i < 40 && !seen.includes("Looking into SSO now"); i++) {
    await new Promise((r) => setTimeout(r, 500));
    seen = (await visitor("GET", "/messages", key, ver.body.visitor_token)).body.messages.map((m) => m.body);
  }
  check(seen.join("|") === "Verified: SSO loops for me|Looking into SSO now", `visitor sees the team reply (${seen.join("|")})`);
  const warn = tl.getByText(/Not delivered|Not sent|Sending…/);
  for (let i = 0; i < 20 && (await warn.count()); i++) await page.waitForTimeout(500);
  const left = await warn.allTextContents();
  check(!left.length, `widget reply shows as delivered ${left.length ? JSON.stringify(left) : ""}`);
  const forged = await visitor("POST", "/session", key, null, { identity: { user_id: "user-42", user_hash: "0".repeat(64) } });
  check(forged.body.verified === false && forged.body.messages.length === 0, "forged signature: anonymous, no history");
  await page.emulateMedia({ colorScheme: "dark" });
  await axeCheck(page, "widget issue (dark, incl. contrast)");
  await page.goto(`${BASE}/settings/widget`);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel(/Allowed websites/).waitFor();
  check(await noOverflow(page), "390px: widget settings fit");
  await axeCheck(page, "Chat widget settings (dark, 390px)");
  await page.screenshot({ path: path.join(shots, "widget-settings-390.png") });
  await browser.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
