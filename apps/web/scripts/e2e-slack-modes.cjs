// Real-stack check of T-305b-1 (Slack ingestion modes, ADR-042): modes chosen in the UI, then signed Slack events
// processed by the real worker. Same server env as e2e-slack-events.cjs (fake Slack API on :4600).
// Usage: node scripts/e2e-slack-modes.cjs <server-log-path> <screenshot-dir>
const crypto = require("crypto");
const http = require("http");
const path = require("path");
const { chromium, BASE, API, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);
const RUN = Date.now().toString(36);
const TEAM = `T${RUN.toUpperCase()}`;
const SIGNING = "e2e-slack-signing-secret-0123";
const EMAIL = `modes-${RUN}@example.com`;
const USERS = {
  U0HANK: { id: "U0HANK", team_id: "T0GLOBEX", profile: { display_name: "Hank Scorpio" } },
  U0ME: { id: "U0ME", team_id: TEAM, profile: { email: EMAIL, display_name: "Me" } },
};
const fake = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const url = new URL(req.url, "http://x");
    const method = url.pathname.replace("/api/", "");
    res.writeHead(200, { "content-type": "application/json" });
    if (method === "oauth.v2.access") return res.end(JSON.stringify({ ok: true, access_token: `xoxb-m-${RUN}`, token_type: "bot", scope: "x", bot_user_id: "U0BOT", app_id: "A0APP", team: { id: TEAM, name: "Acme (Slack)" } }));
    if (method === "conversations.list") return res.end(JSON.stringify({ ok: true, response_metadata: { next_cursor: "" }, channels: [{ id: "C0GLOBEX", name: "globex-support", is_member: true, is_ext_shared: true }] }));
    if (method === "users.info") { const u = USERS[url.searchParams.get("user")]; return res.end(JSON.stringify(u ? { ok: true, user: u } : { ok: false, error: "user_not_found" })); }
    res.end(JSON.stringify({ ok: true, ts: "1.000001", channel: "C0GLOBEX" }));
  });
});
let n = 0;
async function slackEvent(event) {
  const raw = JSON.stringify({ type: "event_callback", team_id: TEAM, api_app_id: "A0APP", event_id: `Ev${RUN}${++n}`, authorizations: [{ team_id: TEAM }], event });
  const ts = Math.floor(Date.now() / 1000);
  const sig = `v0=${crypto.createHmac("sha256", SIGNING).update(`v0:${ts}:${raw}`).digest("hex")}`;
  return (await fetch(`${API}/ingest/slack`, { method: "POST", headers: { "content-type": "application/json", "x-slack-request-timestamp": String(ts), "x-slack-signature": sig }, body: raw })).status;
}

(async () => {
  await new Promise((r) => fake.listen(4600, "127.0.0.1", r));
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await page.route("https://slack.com/oauth/v2/authorize**", (route) => {
    const u = new URL(route.request().url());
    const back = new URL(u.searchParams.get("redirect_uri"));
    back.searchParams.set("code", "c");
    back.searchParams.set("state", u.searchParams.get("state"));
    return route.fulfill({ status: 302, headers: { location: back.href } });
  });
  await signUpWithWorkspace(page, EMAIL, "Acme Cloud", `modes-${RUN}`);
  await page.goto(`${BASE}/settings/slack`);
  await page.getByRole("button", { name: "Connect Slack" }).click();
  await page.getByText("Slack is connected.").waitFor({ timeout: 15000 });
  await page.getByRole("checkbox", { name: /globex-support/ }).check();
  await page.getByLabel("How messages in #globex-support become issues").selectOption("emoji");
  await page.getByLabel("Emoji").fill("ticket");
  check(await page.getByText(/becomes an issue when your team reacts with :ticket:/).isVisible(), "emoji mode explained in the UI");
  await page.getByRole("button", { name: "Save channels" }).click();
  await page.getByText("Channels saved.").waitFor();
  await page.reload();
  await page.getByLabel("How messages in #globex-support become issues").waitFor();
  check(await page.getByLabel("How messages in #globex-support become issues").inputValue() === "emoji", "mode persisted");
  await page.screenshot({ path: path.join(shots, "slack-modes-settings-1440.png") });
  await axeCheck(page, "Slack channel modes (light, incl. contrast)");

  // Emoji mode: the message alone does nothing; a teammate's :ticket: makes it an issue (live).
  const t0 = Math.floor(Date.now() / 1000);
  await slackEvent({ type: "message", channel: "C0GLOBEX", user: "U0HANK", text: "Invoices are duplicated", ts: `${t0}.000100` });
  await page.goto(`${BASE}/inbox`);
  await page.waitForTimeout(2500);
  check(!(await page.getByText("Invoices are duplicated").count()), "emoji mode: a customer message alone does not open an issue");
  await slackEvent({ type: "reaction_added", user: "U0ME", reaction: "ticket", item: { type: "message", channel: "C0GLOBEX", ts: `${t0}.000100` }, item_user: "U0HANK" });
  await page.getByText("Invoices are duplicated").first().waitFor({ timeout: 20000 });
  check(true, "a teammate's :ticket: turns it into an issue (live)");

  // Time mode: two customer messages 10 minutes apart become one issue.
  await page.goto(`${BASE}/settings/slack`);
  await page.getByLabel("How messages in #globex-support become issues").selectOption("time");
  await page.getByRole("button", { name: "Save channels" }).click();
  await page.getByText("Channels saved.").waitFor();
  await slackEvent({ type: "message", channel: "C0GLOBEX", user: "U0HANK", text: "SSO login loops", ts: `${t0 + 3 * 3600}.000100` });
  await slackEvent({ type: "message", channel: "C0GLOBEX", user: "U0HANK", text: "Also on mobile", ts: `${t0 + 3 * 3600 + 600}.000100` });
  await page.goto(`${BASE}/inbox`);
  const row = page.getByText("SSO login loops").first();
  await row.waitFor({ timeout: 20000 });
  await row.click();
  const tl = page.getByRole("list", { name: "Timeline" });
  await tl.getByText("Also on mobile").waitFor({ timeout: 20000 });
  check(!(await page.getByRole("link", { name: /Also on mobile/ }).count()) && await tl.getByText("SSO login loops").isVisible(), "time mode: both messages are on one issue");
  await page.emulateMedia({ colorScheme: "dark" });
  await axeCheck(page, "grouped issue (dark, incl. contrast)");
  await page.goto(`${BASE}/settings/slack`);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(500);
  check(await noOverflow(page), "390px: channel modes fit");
  await page.screenshot({ path: path.join(shots, "slack-modes-390.png") });
  await browser.close();
  fake.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
