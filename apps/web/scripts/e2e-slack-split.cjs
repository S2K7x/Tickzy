// Real-stack check of T-305b-2c-1 (split grouped Slack threads, ADR-054): two requests grouped by time mode are split
// in the inbox; replies from Tickzy and from Slack then follow their own thread. Real worker, signed events. Same server env as e2e-slack-events.cjs (fake Slack API on :4600).
// Usage: node scripts/e2e-slack-split.cjs <server-log-path> <screenshot-dir>
const crypto = require("crypto");
const http = require("http");
const path = require("path");
const { chromium, BASE, API, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);
const RUN = Date.now().toString(36);
const TEAM = `T${RUN.toUpperCase()}`;
const SIGNING = "e2e-slack-signing-secret-0123";
const EMAIL = `split-${RUN}@example.com`;
const USERS = {
  U0HANK: { id: "U0HANK", team_id: "T0GLOBEX", profile: { display_name: "Hank Scorpio" } },
  U0LISA: { id: "U0LISA", team_id: "T0GLOBEX", profile: { display_name: "Lisa Simpson" } },
  U0ME: { id: "U0ME", team_id: TEAM, profile: { email: EMAIL, display_name: "Me" } },
};
const posted = [];
const fake = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const url = new URL(req.url, "http://x");
    const method = url.pathname.replace("/api/", "");
    res.writeHead(200, { "content-type": "application/json" });
    if (method === "oauth.v2.access") return res.end(JSON.stringify({ ok: true, access_token: `xoxb-s-${RUN}`, token_type: "bot", scope: "x", bot_user_id: "U0BOT", app_id: "A0APP", team: { id: TEAM, name: "Acme (Slack)" } }));
    if (method === "conversations.list") return res.end(JSON.stringify({ ok: true, response_metadata: { next_cursor: "" }, channels: [{ id: "C0GLOBEX", name: "globex-support", is_member: true, is_ext_shared: true }] }));
    if (method === "users.info") { const u = USERS[url.searchParams.get("user")]; return res.end(JSON.stringify(u ? { ok: true, user: u } : { ok: false, error: "user_not_found" })); }
    if (method === "chat.postMessage") posted.push(JSON.parse(raw));
    res.end(JSON.stringify({ ok: true, ts: `1.00000${posted.length}`, channel: "C0GLOBEX" }));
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
  await signUpWithWorkspace(page, EMAIL, "Acme Cloud", `split-${RUN}`);
  await page.goto(`${BASE}/settings/slack`);
  await page.getByRole("button", { name: "Connect Slack" }).click();
  await page.getByText("Slack is connected.").waitFor({ timeout: 15000 });
  await page.getByRole("checkbox", { name: /globex-support/ }).check();
  await page.getByLabel("How messages in #globex-support become issues").selectOption("time");
  await page.getByRole("button", { name: "Save channels" }).click();
  await page.getByText("Channels saved.").waitFor();

  // Two different requests within the hour, one with a reply that the team answered in Slack.
  const t0 = Math.floor(Date.now() / 1000);
  const [exportTs, ssoTs] = [`${t0}.000100`, `${t0 + 60}.000100`];
  const say = (user, text, ts, thread_ts) => slackEvent({ type: "message", channel: "C0GLOBEX", user, text, ts, thread_ts });
  await say("U0HANK", "The CSV export is broken", exportTs);
  await page.goto(`${BASE}/inbox`);
  const row = page.getByText("The CSV export is broken").first();
  await row.waitFor({ timeout: 20000 });
  await row.click();
  const tl = page.getByRole("list", { name: "Timeline" });
  await tl.getByText("The CSV export is broken").waitFor();
  const splitButton = page.getByRole("button", { name: "Split", exact: true });
  check(!(await splitButton.count()), "one thread: no Split button");
  await say("U0LISA", "SSO login loops for everyone", ssoTs);
  await tl.getByText("SSO login loops for everyone").waitFor({ timeout: 20000 });
  await say("U0ME", "Looking at SSO now", `${t0 + 90}.000100`, ssoTs);
  await tl.getByText("Looking at SSO now").waitFor({ timeout: 20000 });
  const status = page.getByRole("complementary", { name: "Issue details" }).getByLabel("Status");
  await page.waitForFunction(() => [...document.querySelectorAll("aside select")].some((s) => s.value === "waiting_on_customer"), null, { timeout: 20000 });
  check(true, "grouped: both requests on one issue, waiting on the customer after the SSO answer");

  await splitButton.click();
  const dialog = page.getByRole("dialog", { name: /^Split / });
  const sso = dialog.getByRole("checkbox", { name: /SSO login loops/ });
  await sso.waitFor();
  check(await dialog.getByRole("checkbox", { name: /CSV export/ }).isDisabled(), "the first thread stays with the issue");
  await sso.check();
  await page.screenshot({ path: path.join(shots, "slack-split-1440.png") });
  await axeCheck(page, "split dialog (light, incl. contrast)");
  await page.emulateMedia({ colorScheme: "dark" });
  await axeCheck(page, "split dialog (dark, incl. contrast)");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  check(await noOverflow(page), "390px: split dialog fits");
  await page.screenshot({ path: path.join(shots, "slack-split-390.png") });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  const original = new URL(page.url()).searchParams.get("issue");
  await dialog.getByRole("button", { name: "Move 2 messages to a new issue" }).click();
  await page.waitForFunction((k) => new URL(location.href).searchParams.get("issue") !== k, original, { timeout: 15000 });
  const created = new URL(page.url()).searchParams.get("issue");
  await tl.getByText(`Split from ${original}`).waitFor({ timeout: 15000 });
  check(await tl.getByText("SSO login loops for everyone").isVisible() && await tl.getByText("Looking at SSO now").isVisible() && !(await tl.getByText("The CSV export is broken").count()), "the new issue opens with the SSO thread only");
  check(await status.inputValue() === "waiting_on_customer", "the new issue waits on the customer (its thread was answered)");
  await page.screenshot({ path: path.join(shots, "slack-split-new-issue.png") });

  // Replies follow their thread, both ways.
  await page.getByLabel("Reply to the customer").fill("SSO is fixed");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  for (let i = 0; i < 40 && !posted.length; i++) await page.waitForTimeout(250);
  check(posted[0]?.thread_ts === ssoTs, "a reply from Tickzy is posted in the SSO thread");
  await say("U0LISA", "Confirmed, thanks", `${t0 + 200}.000100`, ssoTs);
  await tl.getByText("Confirmed, thanks").waitFor({ timeout: 20000 });
  check(true, "a later Slack reply lands on the new issue (live)");

  await page.goto(`${BASE}/inbox?issue=${original}`);
  await tl.getByText(`2 messages moved to a new issue, ${created}`).waitFor({ timeout: 15000 });
  check(await tl.getByText("The CSV export is broken").isVisible() && !(await tl.getByText("SSO login loops for everyone").count()), "the original keeps only the export thread");
  check(await status.inputValue() === "waiting_on_us", "the original is our turn again: nobody answered the export request");
  check(await tl.getByText(/because messages moved to another issue/).isVisible(), "the timeline explains the status change");
  check(!(await splitButton.count()), "nothing left to split");
  await page.getByLabel("Reply to the customer").fill("Export is fixed too");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  for (let i = 0; i < 40 && posted.length < 2; i++) await page.waitForTimeout(250);
  check(posted[1]?.thread_ts === exportTs, "replies on the original still go to the export thread");
  await axeCheck(page, "original after the split");
  await browser.close();
  fake.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
