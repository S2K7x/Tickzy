// Real-stack check of T-305a (Slack events → issues, ADR-039): web build + server (api, ingest, worker) + Postgres.
// Slack's Web API is a fake started here (SLACK_API_URL=http://127.0.0.1:4600); events are signed with the signing
// secret and POSTed to /ingest/slack like Slack does. The browser connects Slack (authorize page intercepted).
// Usage: node scripts/e2e-slack-events.cjs <server-log-path> <screenshot-dir>
// Server env: SLACK_CLIENT_ID=1111.2222 SLACK_CLIENT_SECRET=slack-client-secret-0123 SLACK_SIGNING_SECRET=e2e-slack-signing-secret-0123
//   SLACK_API_URL=http://127.0.0.1:4600 TOKEN_ENCRYPTION_KEYS=k1:<base64 32 bytes>
const crypto = require("crypto");
const http = require("http");
const path = require("path");
const { chromium, BASE, API, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);
const RUN = Date.now().toString(36);
const TEAM = `T${RUN.toUpperCase()}`;
const SIGNING = "e2e-slack-signing-secret-0123";
const EMAIL = `events-${RUN}@example.com`;
const USERS = {
  U0HANK: { id: "U0HANK", team_id: "T0GLOBEX", profile: { email: "hank@globex-e2e.com", display_name: "Hank Scorpio" } },
  U0ME: { id: "U0ME", team_id: TEAM, profile: { email: EMAIL, display_name: "Me" } },
};
const fake = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const url = new URL(req.url, "http://x");
    const method = url.pathname.replace("/api/", "");
    res.writeHead(200, { "content-type": "application/json" });
    if (method === "oauth.v2.access") return res.end(JSON.stringify({ ok: true, access_token: `xoxb-e2e-${RUN}`, token_type: "bot", scope: "channels:read", bot_user_id: "U0BOT", app_id: "A0APP", team: { id: TEAM, name: "Acme (Slack)" } }));
    if (method === "conversations.list") return res.end(JSON.stringify({ ok: true, response_metadata: { next_cursor: "" }, channels: [{ id: "C0GLOBEX", name: "globex-support", is_member: true, is_ext_shared: true }, { id: "C0TRIAGE", name: "support-triage", is_member: true, is_private: true }] }));
    if (method === "conversations.info") return res.end(JSON.stringify({ ok: true, channel: { id: url.searchParams.get("channel"), is_member: true, is_shared: url.searchParams.get("channel") !== "C0TRIAGE" } }));
    if (method === "chat.postMessage") { const b = JSON.parse(raw); posts.push(b); return res.end(JSON.stringify({ ok: true, channel: b.channel, ts: `1733300000.${String(posts.length).padStart(6, "0")}` })); }
    if (method === "users.info") { const u = USERS[url.searchParams.get("user")]; return res.end(JSON.stringify(u ? { ok: true, user: u } : { ok: false, error: "user_not_found" })); }
    res.end(JSON.stringify({ ok: true }));
  });
});
let n = 0;
const posts = [];
async function slackEvent(event) {
  const raw = JSON.stringify({ type: "event_callback", team_id: TEAM, api_app_id: "A0APP", event_id: `Ev${RUN}${++n}`, event_time: Math.floor(Date.now() / 1000),
    authorizations: [{ team_id: TEAM, user_id: "U0BOT", is_bot: true }], event });
  const ts = Math.floor(Date.now() / 1000);
  const sig = `v0=${crypto.createHmac("sha256", SIGNING).update(`v0:${ts}:${raw}`).digest("hex")}`;
  const r = await fetch(`${API}/ingest/slack`, { method: "POST", headers: { "content-type": "application/json", "x-slack-request-timestamp": String(ts), "x-slack-signature": sig }, body: raw });
  return r.status;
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
  await signUpWithWorkspace(page, EMAIL, "Acme Cloud", `events-${RUN}`);
  await page.goto(`${BASE}/settings/slack`);
  await page.getByRole("button", { name: "Connect Slack" }).click();
  await page.getByText("Slack is connected.").waitFor({ timeout: 15000 });
  await page.getByRole("checkbox", { name: /globex-support/ }).check();
  await page.getByRole("checkbox", { name: /support-triage/ }).check();
  await page.getByLabel("Type of #support-triage").selectOption("triage");
  await page.getByRole("button", { name: "Save channels" }).click();
  await page.getByText("Channels saved.").waitFor();
  check(true, "Slack connected and #globex-support configured as a customer channel");

  const root = "1733200000.000100";
  check(await slackEvent({ type: "message", channel: "C0GLOBEX", user: "U0HANK", text: "Our nightly export to <https://app.globex.com/x|S3> fails", ts: root }) === 200, "signed Slack event accepted (200)");
  const bad = await fetch(`${API}/ingest/slack`, { method: "POST", headers: { "content-type": "application/json", "x-slack-request-timestamp": String(Math.floor(Date.now() / 1000)), "x-slack-signature": "v0=deadbeef" }, body: "{}" });
  check(bad.status === 401, "unsigned event refused (401)");
  await page.goto(`${BASE}/inbox`);
  const row = page.getByText("Our nightly export to S3 (https://app.globex.com/x) fails").first();
  await row.waitFor({ timeout: 20000 });
  check(true, "the customer's Slack message became an issue in the inbox");
  await row.click();
  const tl = page.getByRole("list", { name: "Timeline" });
  await tl.getByText("Hank Scorpio").first().waitFor();
  check(await page.getByText("Slack", { exact: true }).first().isVisible(), "issue shows its Slack channel");

  // T-307: the worker posted a triage summary into the internal channel; a teammate's reply there is an internal note.
  for (let i = 0; i < 60 && !posts.some((p) => p.channel === "C0TRIAGE"); i++) await page.waitForTimeout(250);
  const summary = posts.find((p) => p.channel === "C0TRIAGE");
  check(summary && !summary.thread_ts && /^\*New issue <http:\/\/localhost:4173\/inbox\?issue=[A-Z]+-1\|[A-Z]+-1>\* · from Hank Scorpio · via slack/.test(summary.text), "triage summary posted once into the internal channel, linked to the issue");
  const summaryTs = `1733300000.${String(posts.indexOf(summary) + 1).padStart(6, "0")}`;
  await slackEvent({ type: "message", channel: "C0TRIAGE", user: "U0ME", text: "Probably the S3 credentials rotation", ts: "1733200000.500100", thread_ts: summaryTs });
  await tl.getByText("Probably the S3 credentials rotation").waitFor({ timeout: 20000 });
  check(await tl.locator("li", { hasText: "Probably the S3 credentials rotation" }).getByText("Internal note").isVisible(), "a reply in the triage thread appears as an internal note (live)");
  check(posts.filter((p) => p.channel === "C0GLOBEX").length === 0, "the triage note was not posted to the customer's channel");

  // A teammate answers in Slack, in the thread: the team's reply, live; the issue now waits on the customer.
  await slackEvent({ type: "message", channel: "C0GLOBEX", user: "U0ME", text: "On it, checking the logs", ts: "1733200001.000100", thread_ts: root });
  await tl.getByText("On it, checking the logs").waitFor({ timeout: 20000 });
  check(true, "a teammate's Slack reply appears on the issue (realtime)");
  await page.getByText(/Waiting on customer/).first().waitFor({ timeout: 10000 });
  check(true, "the issue moved to Waiting on customer");
  await slackEvent({ type: "message", channel: "C0GLOBEX", user: "U0HANK", text: "Thanks! Also failing for EU", ts: "1733200002.000100", thread_ts: root });
  await tl.getByText("Thanks! Also failing for EU").waitFor({ timeout: 20000 });
  await slackEvent({ type: "message", subtype: "message_changed", channel: "C0GLOBEX", ts: "1733200003.000100", message: { type: "message", user: "U0HANK", text: "Thanks! Also failing for EU and US", ts: "1733200002.000100" } });
  await tl.getByText("Thanks! Also failing for EU and US").waitFor({ timeout: 20000 });
  check(await tl.getByText("A message was edited in Slack").isVisible(), "an edit in Slack updates the text and is noted");
  await slackEvent({ type: "message", subtype: "message_deleted", channel: "C0GLOBEX", ts: "1733200004.000100", deleted_ts: "1733200002.000100" });
  await tl.getByText(/A message was deleted in Slack/).waitFor({ timeout: 20000 });
  check(!(await tl.getByText("Thanks! Also failing for EU and US").count()), "a delete in Slack removes the text here");
  // T-306a: the agent replies from Tickzy; it lands in the customer's Slack thread as the bot under the agent's name.
  check(await page.getByText(/Sent to the customer's conversation\./).isVisible(), "composer says Slack replies are sent");
  await page.getByLabel("Reply to the customer").fill("Fixed: <!channel> the export works again");
  await page.getByRole("button", { name: "Send" }).click();
  for (let i = 0; i < 60 && !posts.some((p) => p.channel === "C0GLOBEX"); i++) await page.waitForTimeout(250);
  const post = posts.find((p) => p.channel === "C0GLOBEX");
  check(post && post.channel === "C0GLOBEX" && post.thread_ts === root, "reply posted into the customer's Slack thread");
  check(post && post.text === "Fixed: &lt;!channel&gt; the export works again", "agent text escaped (no @channel from Tickzy)");
  check(post && /\(Acme Cloud\)$/.test(post.username), `posted under the agent's name (${post && post.username})`);
  await tl.getByText("Fixed: <!channel> the export works again").waitFor();
  await page.waitForTimeout(1500);
  check(!(await tl.getByText(/Not delivered|Sending…|Not sent/).count()), "the reply shows as delivered");
  await page.screenshot({ path: path.join(shots, "slack-events-1440.png") });
  await axeCheck(page, "Slack issue timeline (light, incl. contrast)");
  await page.emulateMedia({ colorScheme: "dark" });
  await axeCheck(page, "Slack issue timeline (dark, incl. contrast)");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  check(await noOverflow(page), "390px: no overflow");
  await browser.close();
  fake.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
