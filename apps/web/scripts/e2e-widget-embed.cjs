// Real-stack check of T-308b (embeddable chat widget, ADR-043): a customer's site on another origin, with its own strict
// CSP, embeds the widget from WIDGET_ORIGIN using the snippet copied from Settings (SRI-pinned loader).
// Server env: WIDGET_ORIGIN=http://widget.localhost:3000 TOKEN_ENCRYPTION_KEYS=k1:<base64 32 bytes> (plus the usual).
// Usage: node scripts/e2e-widget-embed.cjs <server-log-path> <screenshot-dir>
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { chromium, BASE, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, signUpWithWorkspace, finish } = createRun(logPath);
const axeSrc = fs.readFileSync(require.resolve("axe-core/axe.min.js", { paths: [__dirname] }), "utf8");
const RUN = Date.now().toString(36);
const WIDGET = "http://widget.localhost:3000";
let snippet = "";
let secret = "";

// The customer's product: strict CSP, the widget origin allowed for scripts and frames only. Its backend signs the user.
const site = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const csp = `default-src 'self'; script-src 'self' ${WIDGET}; frame-src ${WIDGET}; style-src 'self'; object-src 'none'`;
  if (url.pathname === "/settings.js") {
    const user = url.searchParams.get("user");
    const identity = user ? { user_id: user, user_hash: crypto.createHmac("sha256", secret).update(user).digest("hex"), email: `${user}@globex.example`, name: `User ${user}` } : null;
    res.writeHead(200, { "content-type": "text/javascript" });
    return res.end(`window.tickzySettings = ${JSON.stringify({ identity })};`);
  }
  const user = url.searchParams.get("user");
  res.writeHead(200, { "content-type": "text/html", "content-security-policy": csp });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Globex app</title></head><body><main><h1>Globex dashboard</h1>
<p>Customer product page.</p></main><script src="/settings.js${user ? `?user=${encodeURIComponent(user)}` : ""}"></script>
${snippet}</body></html>`);
});

(async () => {
  await Promise.all([new Promise((r) => site.listen(4174, "127.0.0.1", r)), new Promise((r) => http.createServer(site.listeners("request")[0]).listen(4175, "127.0.0.1", r))]);
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const app = await ctx.newPage();
  await signUpWithWorkspace(app, `embed-${RUN}@example.com`, "Acme Cloud", `embed-${RUN}`);
  await app.goto(`${BASE}/settings/widget`);
  await app.getByRole("button", { name: "Create chat widget" }).click();
  secret = (await app.getByLabel("Identity secret").textContent()).trim();
  check(await app.getByText(/Add at least one allowed website/).isVisible(), "Settings warns while no website is allowed");
  await app.getByLabel("Greeting").fill("Hi from Acme support!");
  await app.getByLabel(/Allowed websites/).fill("http://localhost:4174");
  await app.getByRole("button", { name: "Save widget" }).click();
  await app.getByText("Widget saved.").waitFor();
  snippet = (await app.getByLabel("Install snippet").textContent()).trim();
  check(/integrity="sha384-[A-Za-z0-9+/=]{64}"/.test(snippet) && snippet.includes(`${WIDGET}/widget/loader.v1.js`), "install snippet carries the loader URL and its SRI hash");

  // Anonymous visitor on the allowed site.
  const host = await ctx.newPage();
  const violations = [];
  host.on("console", (m) => { if (/Content Security Policy|Refused|integrity/i.test(m.text())) violations.push(m.text()); });
  await host.goto("http://localhost:4174/");
  const frame = host.frameLocator('iframe[title="Chat with us"]');
  const launcher = frame.getByRole("button", { name: "Open chat" });
  await launcher.waitFor({ timeout: 15000 });
  check(true, "widget loads on the allowed site (SRI loader + frame)");
  await launcher.click();
  await frame.getByText("Hi from Acme support!").waitFor();
  const box = await host.locator('iframe[title="Chat with us"]').boundingBox();
  check(box.width > 300 && box.height > 400, `opening resizes the frame (${Math.round(box.width)}x${Math.round(box.height)})`);
  check(await frame.getByLabel("Message").evaluate((el) => el === document.activeElement), "opening moves focus to the message box");
  await frame.getByLabel("Message").fill("Embed: billing page is blank");
  await frame.getByLabel("Message").press("Enter");
  await frame.getByRole("log", { name: "Conversation" }).getByText("Embed: billing page is blank").waitFor();
  await app.goto(`${BASE}/inbox`);
  await app.getByText("Embed: billing page is blank").first().click({ timeout: 20000 });
  await app.getByLabel("Reply to the customer").fill("Thanks! Fixing it now.");
  await app.getByRole("button", { name: "Send" }).click();
  await frame.getByText("Thanks! Fixing it now.").waitFor({ timeout: 20000 });
  check(true, "the agent's reply appears in the visitor's widget (polling)");
  await frame.getByLabel("Message").press("Escape");
  check(await launcher.evaluate((el) => el === document.activeElement) && !(await frame.getByRole("dialog").count()), "Escape closes the chat and returns focus to the launcher");
  await launcher.click();
  await host.screenshot({ path: path.join(shots, "widget-embed-1440.png") });
  const f = host.frames().find((x) => x.url().startsWith(`${WIDGET}/widget/frame`));
  async function axeFrame(label) {
    await f.evaluate(axeSrc);
    const v = await f.evaluate(async () => (await window.axe.run()).violations.map((x) => `${x.id}(${x.impact})`));
    check(v.length === 0, `axe ${label} ${v.length ? JSON.stringify(v) : ""}`);
  }
  await axeFrame("widget (light, incl. contrast)");
  await host.emulateMedia({ colorScheme: "dark" });
  await axeFrame("widget (dark, incl. contrast)");
  await host.screenshot({ path: path.join(shots, "widget-embed-dark.png") });
  check(violations.length === 0, `no CSP/SRI errors on the host page or in the frame ${violations.length ? JSON.stringify(violations) : ""}`);

  // A site that is not allowed: the browser refuses to render the frame (frame-ancestors).
  const evil = await ctx.newPage();
  await evil.goto("http://127.0.0.1:4175/");
  await evil.waitForTimeout(3000);
  const evilFrame = evil.frames().find((x) => x.url().startsWith(`${WIDGET}/widget/frame`));
  const rendered = evilFrame ? await evilFrame.locator(".tz-launcher").count().catch(() => 0) : 0;
  check(rendered === 0, "a site that is not allowed cannot show the widget (frame-ancestors)");

  // A verified user keeps one conversation across devices; another user on the same browser does not see it.
  await host.goto("http://localhost:4174/?user=u-7");
  await frame.getByRole("button", { name: "Open chat" }).click();
  await frame.getByLabel("Message").fill("Verified: please export my data");
  await frame.getByLabel("Message").press("Enter");
  await frame.getByRole("log", { name: "Conversation" }).getByText("Verified: please export my data").waitFor();
  const other = await (await browser.newContext()).newPage();
  await other.goto("http://localhost:4174/?user=u-7");
  const of = other.frameLocator('iframe[title="Chat with us"]');
  await of.getByRole("button", { name: "Open chat" }).click();
  await of.getByText("Verified: please export my data").waitFor({ timeout: 10000 });
  check(true, "a verified user sees their conversation on another device");
  await other.evaluate(() => window.Tickzy.reset());
  await other.waitForTimeout(1500);
  check(!(await of.getByText("Verified: please export my data").count()), "after sign-out (Tickzy.reset) the conversation is gone from the widget");
  await host.goto("http://localhost:4174/?user=u-8");
  await frame.getByRole("button", { name: "Open chat" }).click();
  await frame.getByText("Hi from Acme support!").waitFor();
  await host.waitForTimeout(1000);
  check(!(await frame.getByText("Verified: please export my data").count()), "a different user on the same browser does not see it");
  await app.goto(`${BASE}/inbox`);
  await app.getByText("Verified: please export my data").first().click({ timeout: 20000 });
  const named = await app.getByText("Requester: User u-7").filter({ visible: true }).first().waitFor({ timeout: 10000 }).then(() => true, () => false);
  check(named, "the agent sees the verified user under the name the host vouched for");

  // Phone: the open chat fills the screen without overflowing.
  const phone = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })).newPage();
  await phone.goto("http://localhost:4174/");
  const pf = phone.frameLocator('iframe[title="Chat with us"]');
  await pf.getByRole("button", { name: "Open chat" }).click();
  await pf.getByLabel("Message").waitFor();
  const pb = await phone.locator('iframe[title="Chat with us"]').boundingBox();
  check(pb.width === 390 && pb.height >= 800 && pb.height <= 844, `390px: chat fills the screen (${Math.round(pb.width)}x${Math.round(pb.height)})`);
  await phone.screenshot({ path: path.join(shots, "widget-embed-390.png") });
  await browser.close();
  site.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
