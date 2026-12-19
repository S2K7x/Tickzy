// Real-stack check of T-305b-2a (Slack formatting → the ADR-035 tree): web build + server (api, ingest, worker) + Postgres.
// Slack's Web API is a fake started here (SLACK_API_URL=http://127.0.0.1:4600); events carry Slack's `rich_text` block
// like the Slack client sends them, signed and POSTed to /ingest/slack. The browser connects Slack (authorize intercepted).
// Usage: node scripts/e2e-slack-formatting.cjs <server-log-path> <screenshot-dir>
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
const EMAIL = `fmt-${RUN}@example.com`;
const USERS = {
  U0HANK: { id: "U0HANK", team_id: "T0GLOBEX", profile: { email: "hank@globex-e2e.com", display_name: "Hank Scorpio" } },
  U0ME: { id: "U0ME", team_id: TEAM, profile: { email: EMAIL, display_name: "Maya" } },
};
const fake = http.createServer((req, res) => {
  req.on("data", () => {});
  req.on("end", () => {
    const url = new URL(req.url, "http://x");
    const method = url.pathname.replace("/api/", "");
    res.writeHead(200, { "content-type": "application/json" });
    if (method === "oauth.v2.access") return res.end(JSON.stringify({ ok: true, access_token: `xoxb-e2e-${RUN}`, token_type: "bot", scope: "channels:read", bot_user_id: "U0BOT", app_id: "A0APP", team: { id: TEAM, name: "Acme (Slack)" } }));
    if (method === "conversations.list") return res.end(JSON.stringify({ ok: true, response_metadata: { next_cursor: "" }, channels: [{ id: "C0GLOBEX", name: "globex-support", is_member: true, is_ext_shared: true }] }));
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
  const r = await fetch(`${API}/ingest/slack`, { method: "POST", headers: { "content-type": "application/json", "x-slack-request-timestamp": String(ts), "x-slack-signature": sig }, body: raw });
  return r.status;
}
const t = (text, style) => ({ type: "text", text, ...(style ? { style } : {}) });
const section = (...elements) => ({ type: "rich_text_section", elements });

(async () => {
  await new Promise((r) => fake.listen(4600, "127.0.0.1", r));
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const dialogs = [];
  page.on("dialog", (d) => { dialogs.push(d.message()); void d.dismiss(); });
  await page.route("https://slack.com/oauth/v2/authorize**", (route) => {
    const u = new URL(route.request().url());
    const back = new URL(u.searchParams.get("redirect_uri"));
    back.searchParams.set("code", "c");
    back.searchParams.set("state", u.searchParams.get("state"));
    return route.fulfill({ status: 302, headers: { location: back.href } });
  });
  await signUpWithWorkspace(page, EMAIL, "Acme Cloud", `fmt-${RUN}`);
  await page.goto(`${BASE}/settings/slack`);
  await page.getByRole("button", { name: "Connect Slack" }).click();
  await page.getByText("Slack is connected.").waitFor({ timeout: 15000 });
  await page.getByRole("checkbox", { name: /globex-support/ }).check();
  await page.getByRole("button", { name: "Save channels" }).click();
  await page.getByText("Channels saved.").waitFor();
  check(true, "Slack connected and #globex-support configured");

  const root = "1733400000.000100";
  const text = "Export is *broken* since `v2.1` — see <https://status.globex-e2e.com/x|status page> and <https://evil.example/login|status.globex-e2e.com>\nSteps:\n1. Open settings\n2. Click export\n• CSV\n&gt; it used to work\n```SELECT 1;```\n:tada: <javascript:alert(1)|click me>";
  const blocks = [{ type: "rich_text", block_id: "b1", elements: [
    section(t("Export is "), t("broken", { bold: true }), t(" since "), t("v2.1", { code: true }), t(" — see "), { type: "link", url: "https://status.globex-e2e.com/x", text: "status page" },
      t(" and "), { type: "link", url: "https://evil.example/login", text: "status.globex-e2e.com" }, t("\nSteps:\n")),
    { type: "rich_text_list", style: "ordered", indent: 0, elements: [section(t("Open settings")), section(t("Click export"))] },
    { type: "rich_text_list", style: "bullet", indent: 1, elements: [section(t("CSV"))] },
    { type: "rich_text_quote", elements: [t("it used to work")] },
    { type: "rich_text_preformatted", elements: [t("SELECT 1;")] },
    section({ type: "emoji", name: "tada", unicode: "1f389" }, t(" "), { type: "link", url: "javascript:alert(1)", text: "click me" }),
  ] }, { type: "image", image_url: "https://tracker.example/pixel.gif", alt_text: "x" }];
  check(await slackEvent({ type: "message", channel: "C0GLOBEX", user: "U0HANK", text, ts: root, blocks }) === 200, "signed Slack event with rich text accepted");
  await page.goto(`${BASE}/inbox`);
  const row = page.getByText(/^Export is \*broken\*/).first();
  await row.waitFor({ timeout: 20000 });
  await row.click();
  const tl = page.getByRole("list", { name: "Timeline" });
  const msg = tl.locator("li", { hasText: "Hank Scorpio" }).first();
  await msg.waitFor({ timeout: 10000 });
  check(await msg.locator("strong", { hasText: "broken" }).count() === 1, "bold text renders bold");
  check(await msg.locator("code", { hasText: "v2.1" }).count() === 1, "inline code renders as code");
  const link = msg.getByRole("link", { name: /status page/ });
  check(await link.getAttribute("href") === "https://status.globex-e2e.com/x" && /noopener/.test(await link.getAttribute("rel") || ""), "link keeps its URL, opens safely");
  check(await msg.getByText(/opens evil\.example/).count() > 0, "deceptive link text shows the real domain chip");
  check(await msg.locator("ol > li").count() === 2 && await msg.locator("ol ul > li", { hasText: "CSV" }).count() === 1, "numbered list with a nested bullet list");
  check(await msg.locator("blockquote", { hasText: "it used to work" }).count() === 1, "quote renders as a quote");
  check(await msg.locator("pre", { hasText: "SELECT 1;" }).count() === 1, "code block renders preformatted");
  check(await msg.getByText(/🎉/).count() > 0, "emoji shows as the character");
  check(await msg.getByRole("link", { name: /click me/ }).count() === 0 && await msg.getByText(/click me/).count() > 0, "javascript: link is plain text, not a link");
  check(!(await page.content()).includes("tracker.example"), "Slack image blocks never reach the page");

  // A teammate's formatted reply, then the customer edits the root message to plain text: the tree goes.
  await slackEvent({ type: "message", channel: "C0GLOBEX", user: "U0ME", text: "Try `--force`\n&gt; quoted hint\n```npm ci```", ts: "1733400001.000100", thread_ts: root,
    blocks: [{ type: "rich_text", elements: [section(t("Try "), t("--force", { code: true })), { type: "rich_text_quote", elements: [t("quoted hint")] }, { type: "rich_text_preformatted", elements: [t("npm ci")] }] }] });
  const reply = tl.locator("li", { hasText: "Try" }).filter({ has: page.locator("code", { hasText: "--force" }) });
  await reply.first().waitFor({ timeout: 20000 });
  check(true, "a teammate's formatted Slack reply renders live");
  await slackEvent({ type: "message", subtype: "message_changed", channel: "C0GLOBEX", ts: "1733400002.000100",
    message: { type: "message", user: "U0HANK", text: "Export is broken (fixed now?)", ts: root, blocks: [{ type: "rich_text", elements: [section(t("Export is broken (fixed now?)"))] }] } });
  await tl.getByText("Export is broken (fixed now?)").waitFor({ timeout: 20000 });
  check(await tl.locator("strong", { hasText: "broken" }).count() === 0, "an edit to plain text drops the old formatting");
  check(dialogs.length === 0, "no script ran (no dialogs)");
  await page.screenshot({ path: path.join(shots, "slack-formatting-1440.png") });
  await axeCheck(page, "Slack formatted timeline (light, incl. contrast)");
  await page.emulateMedia({ colorScheme: "dark" });
  await axeCheck(page, "Slack formatted timeline (dark, incl. contrast)");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  check(await noOverflow(page), "390px: no overflow");
  await page.screenshot({ path: path.join(shots, "slack-formatting-390.png") });
  await browser.close();
  fake.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
