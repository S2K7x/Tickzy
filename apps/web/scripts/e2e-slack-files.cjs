// Real-stack check of T-305b-2b (Slack files): web build + server (api, ingest, worker) + Postgres + filesystem storage +
// clamd. Slack's Web API and file host are one fake started here on :4600; events carry only file ids, as Slack
// Connect sends them (file_access: check_file_info).
// Usage: node scripts/e2e-slack-files.cjs <server-log-path> <screenshot-dir>
// Server env: the Slack env of e2e-slack-formatting.cjs + SLACK_FILES_ORIGIN=http://127.0.0.1:4600 and the storage env of
//   e2e-attachments.cjs (ATTACHMENT_STORAGE=fs ATTACHMENT_FS_DIR=… ATTACHMENT_SCANNER=clamav FILES_ORIGIN=http://127.0.0.1:3000
//   FILES_SIGNING_SECRET=…). Web preview: TICKZY_FILES_ORIGIN=http://127.0.0.1:3000.
const crypto = require("crypto");
const http = require("http");
const path = require("path");
const { chromium, BASE, API, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);
const RUN = Date.now().toString(36);
const TEAM = `T${RUN.toUpperCase()}`;
const SIGNING = "e2e-slack-signing-secret-0123";
const EMAIL = `sfile-${RUN}@example.com`;
const USERS = {
  U0HANK: { id: "U0HANK", team_id: "T0GLOBEX", profile: { email: "hank@globex-e2e.com", display_name: "Hank Scorpio" } },
  U0ME: { id: "U0ME", team_id: TEAM, profile: { email: EMAIL, display_name: "Maya" } },
};
const EICAR = ["X5O!P%@AP[4\\PZX54(P^)7CC)7}$", "EICAR-STANDARD-ANTIVIRUS-", "TEST-FILE!$H+H*"].join("");
const FILES = {
  F0EXPORT: { name: "export-error.csv", mimetype: "text/csv", body: Buffer.from("row,error\n1,timeout\n") },
  F0VIRUS: { name: "invoice.txt", mimetype: "text/plain", body: Buffer.from(EICAR) },
  F0DRIVE: { name: "Roadmap", mimetype: "application/vnd.slack-docs", mode: "external", body: Buffer.from("x") },
};
const downloads = [];
const fake = http.createServer((req, res) => {
  req.on("data", () => {});
  req.on("end", () => {
    const url = new URL(req.url, "http://x");
    const file = FILES[url.pathname.split("/")[2]];
    if (url.pathname.startsWith("/files-pri/")) {
      downloads.push(req.headers.authorization);
      if (!file || req.headers.authorization !== `Bearer xoxb-e2e-${RUN}`) { res.writeHead(302, { location: "https://slack.com/signin" }); return res.end(); }
      res.writeHead(200, { "content-type": "application/octet-stream" });
      return res.end(file.body);
    }
    const method = url.pathname.replace("/api/", "");
    res.writeHead(200, { "content-type": "application/json" });
    if (method === "oauth.v2.access") return res.end(JSON.stringify({ ok: true, access_token: `xoxb-e2e-${RUN}`, token_type: "bot", scope: "channels:read,files:read", bot_user_id: "U0BOT", app_id: "A0APP", team: { id: TEAM, name: "Acme (Slack)" } }));
    if (method === "conversations.list") return res.end(JSON.stringify({ ok: true, response_metadata: { next_cursor: "" }, channels: [{ id: "C0GLOBEX", name: "globex-support", is_member: true, is_ext_shared: true }] }));
    if (method === "files.info") {
      const id = url.searchParams.get("file"); const f = FILES[id];
      if (!f) return res.end(JSON.stringify({ ok: false, error: "missing_scope" }));
      return res.end(JSON.stringify({ ok: true, file: { id, name: f.name, mimetype: f.mimetype, size: f.body.length, mode: f.mode ?? "hosted", is_external: f.mode === "external", url_private_download: `http://127.0.0.1:4600/files-pri/${id}/${f.name}` } }));
    }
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

(async () => {
  await new Promise((r) => fake.listen(4600, "127.0.0.1", r));
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const cspErrors = [];
  page.on("console", (m) => { if (/Content Security Policy|Refused to/.test(m.text())) cspErrors.push(m.text()); });
  await page.route("https://slack.com/oauth/v2/authorize**", (route) => {
    const u = new URL(route.request().url());
    const back = new URL(u.searchParams.get("redirect_uri"));
    back.searchParams.set("code", "c");
    back.searchParams.set("state", u.searchParams.get("state"));
    return route.fulfill({ status: 302, headers: { location: back.href } });
  });
  await signUpWithWorkspace(page, EMAIL, "Acme Cloud", `sfile-${RUN}`);
  await page.goto(`${BASE}/settings/slack`);
  await page.getByRole("button", { name: "Connect Slack" }).click();
  await page.getByText("Slack is connected.").waitFor({ timeout: 15000 });
  await page.getByRole("checkbox", { name: /globex-support/ }).check();
  await page.getByRole("button", { name: "Save channels" }).click();
  await page.getByText("Channels saved.").waitFor();
  check(true, "Slack connected and #globex-support configured");

  const root = "1733500000.000100";
  const ids = (...list) => list.map((id) => ({ id, file_access: "check_file_info" }));
  check(await slackEvent({ type: "message", subtype: "file_share", channel: "C0GLOBEX", user: "U0HANK", text: "The export fails, files attached", ts: root,
    files: ids("F0EXPORT", "F0VIRUS", "F0DRIVE", "F0NOSCOPE") }) === 200, "signed Slack event with 4 files accepted");
  await page.goto(`${BASE}/inbox`);
  const row = page.getByText("The export fails, files attached").first();
  await row.waitFor({ timeout: 20000 });
  await row.click();
  const tl = page.getByRole("list", { name: "Timeline" });
  const list = tl.getByRole("list", { name: "Attachments" }).first();
  const item = (name) => list.getByRole("listitem").filter({ hasText: name });
  // Import and scan run in the worker; the open timeline follows without a reload.
  const link = list.getByRole("link", { name: "export-error.csv" });
  await link.waitFor({ timeout: 40000 });
  check(true, "the file appears live with the name Slack returned, downloadable after the scan");
  const href = await link.getAttribute("href");
  const res = await page.request.get(href);
  check(href.startsWith("http://127.0.0.1:3000/files/") && res.status() === 200 && (await res.body()).equals(FILES.F0EXPORT.body), "the download returns exactly the bytes shared in Slack, from the files origin");
  check(/^attachment/.test(res.headers()["content-disposition"]) && res.headers()["content-type"] === "application/octet-stream", "the download is forced");
  await item("invoice.txt").getByText("Blocked: malware detected").waitFor({ timeout: 40000 });
  check(await list.getByRole("link", { name: "invoice.txt" }).count() === 0, "an infected Slack file is blocked, with no link");
  check(await list.getByText(/Not imported: It is a link to another service/).count() === 1, "an external file says why it is not imported");
  check(await list.getByText(/Not imported: Tickzy may not read files/).count() === 1, "a missing Slack permission says what an admin must do");
  check(downloads.length === 2 && downloads.every((a) => a === `Bearer xoxb-e2e-${RUN}`), `only the two stored files were downloaded, with the bot token (${downloads.length})`);
  check(!(await page.content()).includes("127.0.0.1:4600") && !(await page.content()).includes("xoxb-"), "no Slack file URL or token reaches the page");
  const boxed = () => list.getByRole("listitem").evaluateAll((els) => els.every((li) => li.scrollWidth <= li.clientWidth && li.firstElementChild.getBoundingClientRect().width > 10));
  check(await item("Roadmap").count() === 1 && await boxed(), "every file shows its name and its text stays inside its box");
  await page.screenshot({ path: path.join(shots, "slack-files-1440.png") });
  await axeCheck(page, "Slack files (light, incl. contrast)");
  await page.emulateMedia({ colorScheme: "dark" });
  await axeCheck(page, "Slack files (dark, incl. contrast)");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  check(await noOverflow(page) && await boxed(), "390px: no overflow, text stays inside each box");
  await page.screenshot({ path: path.join(shots, "slack-files-390.png") });
  await page.setViewportSize({ width: 1440, height: 900 });
  // The customer deletes the message in Slack: the files disappear and the old signed link stops working.
  await slackEvent({ type: "message", subtype: "message_deleted", channel: "C0GLOBEX", deleted_ts: root, ts: "1733500009.000100" });
  await link.waitFor({ state: "detached", timeout: 20000 });
  let gone = 0;
  for (let i = 0; i < 30 && gone !== 404; i++) { await page.waitForTimeout(500); gone = (await page.request.get(href)).status(); }
  check(gone === 404, "after the message is deleted in Slack the files leave the timeline and the storage");
  check(cspErrors.length === 0, `no CSP violations (${cspErrors.length})`);
  await browser.close();
  fake.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
