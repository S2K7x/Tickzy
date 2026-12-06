// Real-stack check of T-310a (ADR-044): a Slack message becomes an issue; disconnecting Slack shows when its data will
// be erased; "Erase now" (after confirmation) erases it; the issue then shows an explained placeholder and a neutral
// title, while a reply written in Tickzy stays. Slack's Web API is a fake on :4600; events are signed like Slack's.
// Usage: node scripts/e2e-slack-erasure.cjs <server-log-path> <screenshot-dir>
// Server env: as e2e-slack-events.cjs (SLACK_SIGNING_SECRET=e2e-slack-signing-secret-0123, SLACK_API_URL=http://127.0.0.1:4600, …)
const crypto = require("crypto");
const http = require("http");
const path = require("path");
const { chromium, BASE, API, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);
const RUN = Date.now().toString(36);
const TEAM = `T${RUN.toUpperCase()}`;
const SIGNING = "e2e-slack-signing-secret-0123";
const USERS = { U0HANK: { id: "U0HANK", team_id: "T0GLOBEX", profile: { email: `hank-${RUN}@globex-e2e.com`, display_name: "Hank Scorpio" } } };
const fake = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const url = new URL(req.url, "http://x");
    const method = url.pathname.replace("/api/", "");
    res.writeHead(200, { "content-type": "application/json" });
    if (method === "oauth.v2.access") return res.end(JSON.stringify({ ok: true, access_token: `xoxb-erase-${RUN}`, token_type: "bot", scope: "channels:read", bot_user_id: "U0BOT", app_id: "A0APP", team: { id: TEAM, name: "Acme (Slack)" } }));
    if (method === "conversations.list") return res.end(JSON.stringify({ ok: true, response_metadata: { next_cursor: "" }, channels: [{ id: "C0GLOBEX", name: "globex-support", is_member: true, is_ext_shared: true }] }));
    if (method === "chat.postMessage") { const b = JSON.parse(raw); return res.end(JSON.stringify({ ok: true, channel: b.channel, ts: `1733300000.${String(Date.now() % 1e6).padStart(6, "0")}` })); }
    if (method === "users.info") { const u = USERS[url.searchParams.get("user")]; return res.end(JSON.stringify(u ? { ok: true, user: u } : { ok: false, error: "user_not_found" })); }
    res.end(JSON.stringify({ ok: true }));
  });
});
let n = 0;
async function slackEvent(event) {
  const raw = JSON.stringify({ type: "event_callback", team_id: TEAM, api_app_id: "A0APP", event_id: `Ev${RUN}${++n}`, event_time: Math.floor(Date.now() / 1000),
    authorizations: [{ team_id: TEAM, user_id: "U0BOT", is_bot: true }], event });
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
  await signUpWithWorkspace(page, `erase-${RUN}@example.com`, "Acme Cloud", `erase-${RUN}`);
  await page.goto(`${BASE}/settings/slack`);
  await page.getByRole("button", { name: "Connect Slack" }).click();
  await page.getByText("Slack is connected.").waitFor({ timeout: 15000 });
  await page.getByRole("checkbox", { name: /globex-support/ }).check();
  await page.getByRole("button", { name: "Save channels" }).click();
  await page.getByText("Channels saved.").waitFor();

  const secret = `Invoice export 9X${RUN} fails`;
  check(await slackEvent({ type: "message", channel: "C0GLOBEX", user: "U0HANK", text: secret, ts: "1733200000.000100" }) === 200, "signed Slack message accepted");
  await page.goto(`${BASE}/inbox`);
  const row = page.getByText(secret).first();
  await row.waitFor({ timeout: 20000 });
  await row.click();
  const tl = page.getByRole("list", { name: "Timeline" });
  await tl.getByText("Hank Scorpio").first().waitFor();
  const issueUrl = page.url();
  await page.getByLabel("Reply to the customer").fill("We are on it (written in Tickzy)");
  await page.getByRole("button", { name: "Send" }).click();
  await tl.getByText("We are on it (written in Tickzy)").waitFor();
  await tl.locator("li", { hasText: "We are on it (written in Tickzy)" }).getByText("Sending…").waitFor({ state: "detached", timeout: 20000 }); // delivered before disconnecting
  check(true, "a Slack message became an issue; an agent replied from Tickzy");

  // Disconnect: the confirmation says what will happen; afterwards the date is shown.
  await page.goto(`${BASE}/settings/slack`);
  await page.getByRole("button", { name: "Disconnect Slack" }).click();
  check(await page.getByText(/erased after 30 days unless you connect this Slack workspace again/).isVisible(), "the disconnect confirmation explains the 30-day erasure");
  await page.getByRole("button", { name: "Confirm disconnect" }).click();
  const notice = page.getByRole("region", { name: "Slack data from Acme (Slack) will be erased" });
  await notice.waitFor({ timeout: 10000 });
  const due = new Date(Date.now() + 30 * 86400000).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
  check((await notice.textContent()).includes(due), `the notice shows the erase date (${due})`);
  await axeCheck(page, "Slack settings with pending erasure (light, incl. contrast)");
  await page.emulateMedia({ colorScheme: "dark" });
  await axeCheck(page, "Slack settings with pending erasure (dark, incl. contrast)");
  await page.screenshot({ path: path.join(shots, "slack-erasure-pending-1440.png"), fullPage: true });
  await page.emulateMedia({ colorScheme: "light" });

  // Erase now, after confirming.
  await notice.getByRole("button", { name: "Erase now…" }).click();
  await notice.getByRole("button", { name: "Erase now — this cannot be undone" }).click();
  await notice.waitFor({ state: "detached", timeout: 10000 });
  check(true, "Erase now (confirmed) erased the data; the notice is gone");

  // The issue: neutral title, explained placeholder, the Tickzy reply intact, no Slack text anywhere.
  await page.goto(issueUrl);
  await tl.getByText("We are on it (written in Tickzy)").waitFor({ timeout: 10000 });
  check(await tl.getByText(/Removed: this message came from Slack/).isVisible(), "the erased message is an explained placeholder");
  check(!(await tl.getByText("Not delivered").count()), "the reply written in Tickzy stays, delivered");
  check(!(await page.content()).includes(`9X${RUN}`), "the Slack text is gone from the page");
  check(await page.getByText("Slack conversation (content removed)").first().isVisible(), "the issue has a neutral title");
  check(!(await page.getByText("Hank Scorpio").count()), "the Slack name is gone");
  await axeCheck(page, "issue with an erased Slack message");
  await page.screenshot({ path: path.join(shots, "slack-erasure-issue-1440.png") });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${BASE}/settings/slack`);
  await page.getByRole("button", { name: "Connect Slack" }).waitFor();
  check(await noOverflow(page), "390px: no overflow");
  await browser.close();
  fake.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
