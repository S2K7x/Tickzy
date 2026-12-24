// Real-stack check of T-305b-2c-2 (merge issues, ADR-055): two Slack requests are merged from the inbox; replies go to
// the chosen customer's thread, later Slack messages in both threads land on the kept issue. Real worker, signed events.
// Same server env as e2e-slack-events.cjs (fake Slack API on :4600).
// Usage: node scripts/e2e-merge.cjs <server-log-path> <screenshot-dir>
const crypto = require("crypto");
const http = require("http");
const path = require("path");
const { chromium, BASE, API, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);
const RUN = Date.now().toString(36);
const TEAM = `T${RUN.toUpperCase()}`;
const SIGNING = "e2e-slack-signing-secret-0123";
const USERS = {
  U0HANK: { id: "U0HANK", team_id: "T0GLOBEX", profile: { display_name: "Hank Scorpio" } },
  U0LISA: { id: "U0LISA", team_id: "T0GLOBEX", profile: { display_name: "Lisa Simpson" } },
};
const posted = [];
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
  const cspErrors = [];
  page.on("console", (m) => { if (/Content Security Policy/i.test(m.text())) cspErrors.push(m.text()); });
  await page.route("https://slack.com/oauth/v2/authorize**", (route) => {
    const u = new URL(route.request().url());
    const back = new URL(u.searchParams.get("redirect_uri"));
    back.searchParams.set("code", "c");
    back.searchParams.set("state", u.searchParams.get("state"));
    return route.fulfill({ status: 302, headers: { location: back.href } });
  });
  await signUpWithWorkspace(page, `merge-${RUN}@example.com`, "Acme Cloud", `merge-${RUN}`);
  await page.goto(`${BASE}/settings/slack`);
  await page.getByRole("button", { name: "Connect Slack" }).click();
  await page.getByText("Slack is connected.").waitFor({ timeout: 15000 });
  await page.getByRole("checkbox", { name: /globex-support/ }).check();
  await page.getByRole("button", { name: "Save channels" }).click();
  await page.getByText("Channels saved.").waitFor();

  const t0 = Math.floor(Date.now() / 1000);
  const [hankTs, lisaTs] = [`${t0}.000100`, `${t0 + 60}.000100`];
  const say = (user, text, ts, thread_ts) => slackEvent({ type: "message", channel: "C0GLOBEX", user, text, ts, thread_ts });
  await page.goto(`${BASE}/inbox`);
  await say("U0HANK", "The CSV export is broken", hankTs);
  await page.getByText("The CSV export is broken").first().waitFor({ timeout: 20000 });
  await say("U0LISA", "Exports fail for me as well", lisaTs);
  await page.getByText("Exports fail for me as well").first().waitFor({ timeout: 20000 });

  // Select both and merge.
  const boxes = page.getByRole("checkbox", { name: /^Select / });
  await boxes.nth(0).check();
  const mergeButton = page.getByRole("button", { name: "Merge…" });
  check(await mergeButton.isDisabled(), "one issue selected: Merge is not available");
  await boxes.nth(1).check();
  await mergeButton.click();
  const dialog = page.getByRole("dialog", { name: "Merge issues" });
  await dialog.waitFor();
  check(await dialog.getByRole("radio", { name: /CSV export is broken/ }).isChecked(), "the older issue is kept by default");
  await page.screenshot({ path: path.join(shots, "merge-1440.png") });
  await axeCheck(page, "merge dialog (light, incl. contrast)");
  await page.emulateMedia({ colorScheme: "dark" });
  await axeCheck(page, "merge dialog (dark, incl. contrast)");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  check(await noOverflow(page), "390px: merge dialog fits");
  await page.screenshot({ path: path.join(shots, "merge-390.png") });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  await dialog.getByRole("button", { name: /^Merge into / }).click();

  const tl = page.getByRole("list", { name: "Timeline" });
  await tl.getByText(/was merged into this issue \(1 message\)/).waitFor({ timeout: 15000 });
  const kept = new URL(page.url()).searchParams.get("issue");
  const goneText = await tl.getByText(/was merged into this issue/).innerText();
  const gone = goneText.split(" ")[0];
  check(await tl.getByText("The CSV export is broken").isVisible() && await tl.getByText("Exports fail for me as well").isVisible(), `${kept} opens with both conversations`);
  await page.waitForFunction(() => document.querySelectorAll('ul[aria-label="Issues"] > li').length === 1, null, { timeout: 10000 });
  check(true, "the queue shows one issue");

  check(!(await page.getByRole("button", { name: "Split", exact: true }).count()), "no Split: each thread is its own conversation");
  // The composer names the customer who gets the reply.
  const to = page.getByLabel("Reply to", { exact: true });
  check(/^Lisa Simpson · Slack/.test(await to.evaluate((s) => s.selectedOptions[0].textContent)), "default: the customer who wrote last");
  await page.screenshot({ path: path.join(shots, "merge-composer.png") });
  await axeCheck(page, "merged conversation with reply choice");
  const send = async (text, count) => {
    await page.getByLabel("Reply to the customer").fill(text);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    for (let i = 0; i < 60 && posted.length < count; i++) await page.waitForTimeout(250);
  };
  await send("Lisa, we are on it", 1);
  check(posted[0]?.thread_ts === lisaTs, "the reply is posted in Lisa's thread");
  await to.selectOption({ index: 1 });
  await send("Hank, we are on it", 2);
  check(posted[1]?.thread_ts === hankTs, "the chosen reply is posted in Hank's thread");

  // A customer writing while the agent types does not redirect the reply.
  await page.getByLabel("Reply to the customer").fill("Lisa, one question");
  await say("U0HANK", "Thanks, waiting", `${t0 + 200}.000100`, hankTs);
  await tl.getByText("Thanks, waiting").waitFor({ timeout: 20000 });
  await page.getByRole("button", { name: "Send", exact: true }).click();
  for (let i = 0; i < 60 && posted.length < 3; i++) await page.waitForTimeout(250);
  check(posted[2]?.thread_ts === lisaTs, "a message arriving while writing does not redirect the reply");
  await say("U0LISA", "Works again", `${t0 + 260}.000100`, lisaTs);
  await tl.getByText("Works again").waitFor({ timeout: 20000 });
  check(true, "later Slack replies in both threads land on the kept issue (live)");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  check(await noOverflow(page), "390px: conversation with reply choice fits");
  await page.setViewportSize({ width: 1440, height: 900 });

  // The merged issue.
  await page.goto(`${BASE}/inbox?issue=${gone}`);
  const link = page.getByText("This issue was merged.").getByRole("link", { name: kept });
  await link.waitFor({ timeout: 15000 });
  check(!(await page.getByRole("form", { name: "Composer" }).count()), "the merged issue offers no reply");
  check(await page.getByRole("complementary", { name: "Issue details" }).getByLabel("Status").inputValue() === "closed", "the merged issue is closed");
  await page.screenshot({ path: path.join(shots, "merge-merged-issue.png") });
  await axeCheck(page, "merged issue");
  await link.click();
  await tl.getByText("Works again").waitFor({ timeout: 15000 });
  check(new URL(page.url()).searchParams.get("issue") === kept, "its link opens the kept issue");
  check(cspErrors.length === 0, `no CSP violations ${cspErrors[0] ?? ""}`);
  await browser.close();
  fake.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
