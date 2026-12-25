// Real-stack check of T-306b (reply as user, ADR-056): an agent authorises their own Slack account in the browser, their
// reply is posted with their own token, Slack's echo is not recorded twice, then falls back to the app and stops.
// Slack is a fake started here (SLACK_API_URL=http://127.0.0.1:4600); its authorize page is intercepted.
// Usage: node scripts/e2e-slack-reply-as-user.cjs <server-log-path> <screenshot-dir>   (same server env as e2e-slack-events)
const crypto = require("crypto");
const http = require("http");
const path = require("path");
const { chromium, BASE, API, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);
const RUN = Date.now().toString(36);
const TEAM = `T${RUN.toUpperCase()}`;
const SIGNING = "e2e-slack-signing-secret-0123";
const EMAIL = `asuser-${RUN}@example.com`;
const BOT = `xoxb-e2e-${RUN}`;
const MINE = `xoxp-e2e-${RUN}`;
const USERS = {
  U0HANK: { id: "U0HANK", team_id: "T0GLOBEX", profile: { email: "hank@globex-e2e.com", display_name: "Hank Scorpio" } },
  U0ME: { id: "U0ME", team_id: TEAM, profile: { email: `other-address-${RUN}@acme.example`, display_name: "Maya in Slack" } },
};
const posts = [];
const revoked = [];
let userPost = "ok";
let grantTeam = TEAM;
const fake = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", async () => {
    const url = new URL(req.url, "http://x");
    const method = url.pathname.replace("/api/", "");
    const token = (req.headers.authorization || "").replace("Bearer ", "");
    const send = (j) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(j)); };
    if (method === "oauth.v2.access") return send(new URLSearchParams(raw).get("code") === "member"
      ? { ok: true, app_id: "A0APP", authed_user: { id: "U0ME", scope: "chat:write", access_token: MINE, token_type: "user" }, team: { id: grantTeam }, enterprise: null, is_enterprise_install: false }
      : { ok: true, access_token: BOT, token_type: "bot", scope: "channels:read", bot_user_id: "U0BOT", app_id: "A0APP", team: { id: TEAM, name: "Acme (Slack)" } });
    if (method === "conversations.list") return send({ ok: true, channels: [{ id: "C0GLOBEX", name: "globex-support", is_member: true, is_ext_shared: true }] });
    if (method === "users.info") return send({ ok: true, user: USERS[url.searchParams.get("user")] });
    if (method === "auth.revoke") { revoked.push(token); return send({ ok: true, revoked: true }); }
    if (method === "chat.postMessage") {
      if (token === MINE && userPost !== "ok") return send({ ok: false, error: userPost });
      const body = JSON.parse(raw);
      const ts = `1733300000.${String(posts.length + 1).padStart(6, "0")}`;
      posts.push({ token, ...body, ts });
      // Slack's echo can overtake its own answer: the worst case for recording a reply twice.
      if (token === MINE) await slackEvent({ type: "message", channel: body.channel, user: "U0ME", text: body.text, ts, thread_ts: body.thread_ts });
      if (token === MINE) await new Promise((r) => setTimeout(r, 5000));
      return send({ ok: true, channel: body.channel, ts });
    }
    send({ ok: true });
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
  let asked = null;
  await page.route("https://slack.com/oauth/v2/authorize**", (route) => {
    asked = new URL(route.request().url()).searchParams;
    const back = new URL(asked.get("redirect_uri"));
    back.searchParams.set("code", asked.get("user_scope") ? "member" : "install");
    back.searchParams.set("state", asked.get("state"));
    return route.fulfill({ status: 302, headers: { location: back.href } });
  });
  await signUpWithWorkspace(page, EMAIL, "Acme Cloud", `asuser-${RUN}`);
  await page.goto(`${BASE}/settings/slack`);
  await page.getByRole("button", { name: "Connect Slack" }).click();
  await page.getByText("Slack is connected.").waitFor({ timeout: 15000 });
  check(asked.get("user_scope") === "", "installing Slack asks for no user permission");
  await page.getByRole("checkbox", { name: /globex-support/ }).check();
  await page.getByRole("button", { name: "Save channels" }).click();
  await page.getByText("Channels saved.").waitFor();

  const card = page.getByRole("region", { name: "Reply as yourself" });
  grantTeam = "T0ELSEWHERE";
  await card.getByRole("button", { name: "Connect my Slack account" }).click();
  await card.getByText(/different Slack workspace/).waitFor({ timeout: 15000 });
  check(!page.url().includes("member="), "authorising in the wrong Slack workspace is refused with a reason (shown once)");
  grantTeam = TEAM;
  await card.getByRole("button", { name: "Connect my Slack account" }).click();
  await card.getByText("Your replies are now sent as you.", { exact: false }).waitFor({ timeout: 15000 });
  check(asked.get("scope") === "" && asked.get("user_scope") === "chat:write" && asked.get("team") === TEAM, "Slack was asked for chat:write as the user only, in the connected workspace");
  check(await card.getByText("Maya in Slack").isVisible(), "the connected account is named");
  await axeCheck(page, "Settings › Slack with own account (light)");
  await page.screenshot({ path: path.join(shots, "slack-as-user-settings.png"), fullPage: true });

  const root = "1733200000.000100";
  await slackEvent({ type: "message", channel: "C0GLOBEX", user: "U0HANK", text: "Nightly export fails", ts: root });
  await page.goto(`${BASE}/inbox`);
  await page.getByText("Nightly export fails").first().click({ timeout: 20000 });
  const tl = page.getByRole("list", { name: "Timeline" });
  await page.getByText(/Sent to the customer's conversation as you \(Maya in Slack\)\./).waitFor({ timeout: 10000 });
  check(true, "the composer says the reply goes out as you");
  const reply = async (text) => {
    await page.getByLabel("Reply to the customer").fill(text);
    await page.getByRole("button", { name: "Send" }).click();
    for (let i = 0; i < 80 && !posts.some((p) => p.text === text); i++) await page.waitForTimeout(250);
    await tl.locator("li", { hasText: text }).getByText(/Sending…/).waitFor({ state: "detached", timeout: 20000 });
    return posts.filter((p) => p.text === text);
  };
  const first = await reply("Looking into it now");
  check(first.length === 1 && first[0].token === MINE && first[0].thread_ts === root && first[0].username === undefined, "posted once with the agent's own token into the customer's thread");
  await tl.getByText("from their own Slack account").waitFor({ timeout: 10000 });
  check(true, "the timeline says it came from the agent's own Slack account (live)");
  await page.waitForTimeout(9000); // the early echo is retried by the queue
  await page.reload();
  await tl.getByText("Looking into it now").first().waitFor();
  check(await tl.getByText("Looking into it now").count() === 1, "Slack's echo, although it came first, is not recorded a second time");
  await slackEvent({ type: "message", subtype: "message_changed", channel: "C0GLOBEX", ts: "1.1", message: { user: "U0ME", text: "Looking into it right now", ts: first[0].ts, edited: { user: "U0ME", ts: "1.1" } } });
  await tl.getByText("Looking into it right now").waitFor({ timeout: 20000 });
  check(true, "the agent's edit in Slack updates the reply here");

  userPost = "not_in_channel";
  const second = await reply("Fixed, please retry");
  check(second.length === 1 && second[0].token === BOT && /\(Acme Cloud\)$/.test(second[0].username), "not in the channel: the reply went out once, by the app with their name");
  await tl.getByText(/Sent by the Tickzy app with their name: they are not in this Slack channel\./).waitFor({ timeout: 10000 });
  await axeCheck(page, "issue timeline (light)");
  await page.screenshot({ path: path.join(shots, "slack-as-user-inbox.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await axeCheck(page, "issue timeline (dark)");
  await page.setViewportSize({ width: 390, height: 844 });
  check(await noOverflow(page), "390px inbox: no overflow");
  await page.goto(`${BASE}/settings/slack`);
  await card.getByText("Maya in Slack").waitFor();
  check(await noOverflow(page), "390px settings: no overflow");
  await axeCheck(page, "Settings › Slack (dark, 390)");
  await card.getByRole("button", { name: "Stop replying as myself" }).click();
  await card.getByRole("button", { name: "Connect my Slack account" }).waitFor({ timeout: 10000 });
  check(revoked.length === 1 && revoked[0] === MINE, "stopping revokes the token at Slack");
  await browser.close();
  fake.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
