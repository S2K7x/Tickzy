// Real-browser check of SLA notifications in Slack (T-402b-3b, ADR-049) against the REAL server + worker + Postgres;
// Slack's Web API is a fake started here (SLACK_API_URL=http://127.0.0.1:4600).
// Usage: node scripts/e2e-notification-slack.cjs <server-log> <shots>
// Server env: SLACK_CLIENT_ID=1111.2222 SLACK_CLIENT_SECRET=slack-client-secret-0123 SLACK_API_URL=http://127.0.0.1:4600
//   TOKEN_ENCRYPTION_KEYS=k1:<base64 32 bytes>
// Journey: Settings › Notifications says Slack isn't connected (Connect Slack link) → connect Slack, choose a triage
// channel → the Slack choice appears, on → an urgent issue with a 1-minute first response gets a triage thread; the
// worker warns, then breaches → two DMs to the member's own Slack account (found by email) and two notices in the
// issue's triage thread → Slack turned off in Settings → the next breach is in-app and in the thread, but not DM'd.
const http = require("http");
const path = require("path");
const { chromium, BASE, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);
const RUN = Date.now().toString(36);
const TEAM = `T${RUN.toUpperCase()}`;
const TOKEN = `xoxb-e2e-${RUN}`;
const EMAIL = `slackntf-${RUN}@example.com`;

const posts = [];
const lookups = [];
const fake = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const url = new URL(req.url, "http://x");
    const method = url.pathname.replace("/api/", "");
    const send = (j) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(j)); };
    if (method === "oauth.v2.access") return send({ ok: true, access_token: TOKEN, token_type: "bot", scope: "channels:read,chat:write,users:read.email", bot_user_id: "U0BOT", app_id: "A0APP", team: { id: TEAM, name: "Acme (Slack)" } });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send({ ok: false, error: "invalid_auth" });
    if (method === "conversations.list") return send({ ok: true, response_metadata: { next_cursor: "" }, channels: [{ id: "G0TRIAGE", name: "support-triage", is_private: true, is_member: true, is_ext_shared: false }] });
    if (method === "conversations.info") return send({ ok: true, channel: { id: url.searchParams.get("channel"), is_member: true, is_shared: false, is_ext_shared: false } });
    if (method === "users.lookupByEmail") {
      lookups.push(url.searchParams.get("email"));
      return send(url.searchParams.get("email") === EMAIL ? { ok: true, user: { id: "U0ME", team_id: TEAM, profile: { email: EMAIL } } } : { ok: false, error: "users_not_found" });
    }
    if (method === "chat.postMessage") {
      const b = JSON.parse(raw);
      posts.push(b);
      return send({ ok: true, channel: b.channel, ts: `1800000003.${String(posts.length).padStart(6, "0")}` });
    }
    send({ ok: false, error: "unknown_method" });
  });
});
const dms = () => posts.filter((p) => p.channel === "U0ME");
const inThread = (ts) => posts.filter((p) => p.channel === "G0TRIAGE" && p.thread_ts === ts);
async function until(fn, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 2000)); }
  return false;
}

(async () => {
  await new Promise((r) => fake.listen(4600, "127.0.0.1", r));
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await page.route("https://slack.com/oauth/v2/authorize**", (route) => {
    const u = new URL(route.request().url());
    const back = new URL(u.searchParams.get("redirect_uri"));
    back.searchParams.set("code", `code-${RUN}`);
    back.searchParams.set("state", u.searchParams.get("state"));
    return route.fulfill({ status: 302, headers: { location: back.href } });
  });
  await signUpWithWorkspace(page, EMAIL, "Slack Alerts Co", `slackntf-${RUN}`);
  const ws = await page.evaluate(() => localStorage.getItem("tickzy.workspace"));
  const call = (method, url, body) => page.evaluate(async ([m, u, b, w]) => {
    const r = await fetch(u, { method: m, headers: { "content-type": "application/json", "tickzy-workspace": w }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [method, url, body, ws]);

  // Before Slack is connected: said so, with the way to connect it.
  await page.goto(`${BASE}/settings/notifications`);
  await page.getByText(/Slack isn.t connected to Slack Alerts Co\./).waitFor({ timeout: 10000 });
  check(true, "before connecting: Slack isn't connected, said so");
  const connect = page.getByRole("link", { name: "Connect Slack" });
  check(await connect.count() === 1, "admins get a Connect Slack link");
  await connect.click();
  await page.waitForURL(/\/settings\/slack$/);
  await page.getByRole("button", { name: "Connect Slack" }).click();
  await page.getByText("Slack is connected.").waitFor({ timeout: 15000 });
  check(true, "Slack connected through the real install flow");
  const cfg = await call("PATCH", "/v1/channels/slack/channels", { channels: [{ slack_channel_id: "G0TRIAGE", enabled: true, endpoint_type: "triage" }] });
  check(cfg.status === 200, "triage channel chosen");

  await page.goto(`${BASE}/settings/notifications`);
  const box = page.getByRole("checkbox", { name: "Message me in Slack when an issue is assigned to me and about SLA warnings and breaches" });
  await box.waitFor({ timeout: 10000 });
  check(await box.isChecked(), "Slack messages are on by default");
  check(await page.getByText(`A direct message from the Tickzy app to your Slack account with the address ${EMAIL}.`, { exact: false }).count() === 1, "the page says where Slack messages go");
  await axeCheck(page, "notification settings with Slack (light)");
  await page.screenshot({ path: path.join(shots, "notification-settings-slack.png") });

  check((await call("POST", "/v1/sla/policies", { name: "Urgent", conditions: { priority: ["urgent"] }, targets: { first_response: { minutes: 1 } }, warn_percent: 50 })).status === 201, "admin creates an SLA policy");
  const issue = (await call("POST", "/v1/issues", { title: "Payments <failing> & slow", priority: "urgent" })).body;
  check(await until(() => posts.some((p) => p.channel === "G0TRIAGE" && !p.thread_ts), 30000), "the worker started the issue's triage thread");
  const thread = posts.find((p) => p.channel === "G0TRIAGE" && !p.thread_ts);
  const threadTs = `1800000003.${String(posts.indexOf(thread) + 1).padStart(6, "0")}`;
  check(await until(() => dms().length >= 2 && inThread(threadTs).length >= 2), `the worker DM'd the warning and the breach (${dms().length}) and noted both in the thread (${inThread(threadTs).length})`);
  const [warn, breach] = dms();
  check(/^\*SLA due soon · first response\* — /.test(warn?.text ?? "") && /^\*SLA breached · first response\* — /.test(breach?.text ?? ""), "DM headlines say what happened");
  check((breach?.text ?? "").includes(`<${BASE}/inbox?issue=${issue.id}|${issue.key}> Payments &lt;failing&gt; &amp; slow`), "the DM links the issue; the title is escaped");
  check(lookups.every((e) => e === EMAIL), "the Slack account was found by the member's own email only");
  const notes = inThread(threadTs).map((p) => p.text);
  check(/^:alarm_clock: \*SLA due soon · first response\* — due /.test(notes[0] ?? "") && /^:rotating_light: \*SLA breached · first response\* — was due /.test(notes[1] ?? ""), "thread notices: warning then breach, no customer text");
  check(dms().length === 2 && inThread(threadTs).length === 2, "each exactly once");

  // Turn Slack off: the next breach arrives in-app and in its thread, but no DM.
  await box.click();
  await page.getByText("Notification messages in Slack are off.").waitFor({ timeout: 10000 });
  check((await call("GET", "/v1/notification-preferences")).body.slack_sla === false, "turned off in Settings (server agrees)");
  check((await call("GET", "/v1/notification-preferences")).body.email_sla === true, "email choice untouched");
  const before = dms().length;
  const second = (await call("POST", "/v1/issues", { title: "Second outage", priority: "urgent" })).body;
  let inApp = 0;
  await until(async () => { inApp = (await call("GET", "/v1/notifications")).body.data.filter((n) => n.issue.id === second.id).length; return inApp >= 2; });
  check(inApp === 2, `the second issue's warning and breach arrived in-app (${inApp})`);
  await page.waitForTimeout(5000); // give the Slack consumer time to (not) send
  check(dms().length === before, "…and were not DM'd");
  check(posts.filter((p) => p.channel === "G0TRIAGE" && p.thread_ts && p.thread_ts !== threadTs).length === 2, "…the second issue's own thread still got its two notices");

  await box.click();
  await page.getByText("Notification messages in Slack are on.").waitFor({ timeout: 10000 });
  check((await call("GET", "/v1/notification-preferences")).body.slack_sla === true, "turned back on");
  await page.getByRole("button", { name: "Switch to dark mode" }).click();
  await axeCheck(page, "notification settings with Slack (dark)");
  await page.screenshot({ path: path.join(shots, "notification-settings-slack-dark.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  check(await noOverflow(page), "settings fit the phone");
  await axeCheck(page, "notification settings with Slack (phone, dark)");
  await page.screenshot({ path: path.join(shots, "notification-settings-slack-phone.png") });
  await browser.close();
  fake.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
