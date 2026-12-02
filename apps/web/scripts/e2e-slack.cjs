// Real-stack check of T-304a (Slack install, ADR-038): web build + server + Postgres; Slack's Web API is a fake
// started here (SLACK_API_URL=http://127.0.0.1:4600) and Slack's authorize page is intercepted by the browser,
// answering like an admin who clicked "Allow" (a redirect back with ?code&state).
// Usage: node scripts/e2e-slack.cjs <server-log-path> <screenshot-dir>
// Server env: SLACK_CLIENT_ID=1111.2222 SLACK_CLIENT_SECRET=slack-client-secret-0123 SLACK_API_URL=http://127.0.0.1:4600
//   TOKEN_ENCRYPTION_KEYS=k1:<base64 32 bytes>
const http = require("http");
const path = require("path");
const { chromium, BASE, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);
const RUN = Date.now().toString(36);
const TEAM = `T${RUN.toUpperCase()}`;

const calls = [];
const fake = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const method = req.url.split("?")[0].replace("/api/", "");
    calls.push({ method, auth: req.headers.authorization, form: Object.fromEntries(new URLSearchParams(raw)) });
    res.writeHead(200, { "content-type": "application/json" });
    if (method === "oauth.v2.access") {
      res.end(JSON.stringify({ ok: true, access_token: `xoxb-e2e-${RUN}`, token_type: "bot", scope: "channels:read,chat:write", bot_user_id: "U0BOT", app_id: "A0APP", team: { id: TEAM, name: "Acme Corp (Slack)" }, enterprise: null }));
    } else res.end(JSON.stringify({ ok: true }));
  });
});

(async () => {
  await new Promise((r) => fake.listen(4600, "127.0.0.1", r));
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  let authorizeUrl = null;
  await page.route("https://slack.com/oauth/v2/authorize**", (route) => {
    authorizeUrl = new URL(route.request().url());
    const back = new URL(authorizeUrl.searchParams.get("redirect_uri"));
    back.searchParams.set("code", `code-${RUN}`);
    back.searchParams.set("state", authorizeUrl.searchParams.get("state"));
    return route.fulfill({ status: 302, headers: { location: back.href } });
  });
  await signUpWithWorkspace(page, `slack-${RUN}@example.com`, "Acme Cloud", `slack-${RUN}`);
  await page.goto(`${BASE}/settings/slack`);
  await page.getByRole("button", { name: "Connect Slack" }).click();
  await page.getByText("Slack is connected.").waitFor({ timeout: 15000 });
  check(true, "Connect → Slack → back: connected");
  check(authorizeUrl && authorizeUrl.searchParams.get("client_id") === "1111.2222" && authorizeUrl.searchParams.get("redirect_uri") === `${BASE}/v1/channels/slack/oauth/callback`, "authorize URL carries our client id and callback");
  const exchange = calls.find((c) => c.method === "oauth.v2.access");
  check(exchange && exchange.form.code === `code-${RUN}` && /^Basic /.test(exchange.auth) && !exchange.form.client_secret, "code exchanged server-side with Basic auth");
  check(await page.getByText("Acme Corp (Slack)").isVisible() && await page.getByText("Connected", { exact: true }).isVisible(), "connection shown with the Slack workspace name");
  check(!(await page.content()).includes("xoxb-"), "the token never reaches the browser");
  await page.screenshot({ path: path.join(shots, "slack-connected-1440.png") });
  await axeCheck(page, "Slack settings, connected (light, incl. contrast)");

  // A forged callback (state not from this browser's install) is refused.
  await page.goto(`${BASE}/v1/channels/slack/oauth/callback?code=x&state=forged`);
  await page.getByRole("alert").filter({ hasText: "could not be verified" }).waitFor();
  check(true, "forged callback refused with an explanation");

  await page.getByRole("button", { name: "Disconnect Slack" }).click();
  await page.getByRole("button", { name: "Confirm disconnect" }).click();
  await page.getByRole("button", { name: "Connect Slack" }).waitFor();
  const un = calls.find((c) => c.method === "apps.uninstall");
  check(un && un.form.token === `xoxb-e2e-${RUN}`, "disconnect revoked the app at Slack with the stored (decrypted) token");
  await page.emulateMedia({ colorScheme: "dark" });
  await axeCheck(page, "Slack settings, not connected (dark, incl. contrast)");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  check(await noOverflow(page), "390px: no overflow");
  await page.screenshot({ path: path.join(shots, "slack-390.png") });
  await browser.close();
  fake.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
