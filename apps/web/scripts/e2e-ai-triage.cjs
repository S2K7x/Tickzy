// Real-stack check of AI triage (T-502a, ADR-060): server + worker + Postgres, emails through the Postmark webhook, and a
// local stand-in for the Anthropic API (port 4999) that the real SDK adapter talks to. Not a check of the model itself.
// Usage: node scripts/e2e-ai-triage.cjs <server-log-path> <screenshot-dir>   (about a minute: triage waits 30 s)
// Server env: INBOUND_EMAIL_DOMAIN + POSTMARK_INBOUND_* as in e2e-email.cjs, AI_PROVIDER=anthropic,
// ANTHROPIC_API_KEY=<any 10+ characters>, ANTHROPIC_API_URL=http://127.0.0.1:4999
const path = require("path");
const http = require("http");
const { chromium, BASE, API, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);

const requests = [];
const standIn = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    const body = JSON.parse(raw);
    requests.push(body);
    const docs = JSON.parse(body.messages[0].content);
    const key = (kind, name) => docs.find((d) => d.label === `available ${kind}`).text.split("\n").find((l) => l.includes(`: ${name}`))?.split(":")[0];
    const answer = { title: "CSV export times out after 30 seconds", priority: "high", reason: "The nightly export is broken.", labels: [key("labels", "bug")].filter(Boolean), product_area: key("product areas", "Exports") ?? "none" };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: body.model, stop_reason: "end_turn", stop_sequence: null, content: [{ type: "text", text: JSON.stringify(answer) }], usage: { input_tokens: 900, output_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }));
  });
});

let seq = 0;
const mail = async (to, over) => {
  seq++;
  const r = await fetch(`${API}/ingest/email`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Basic ${Buffer.from("postmark-inbound:e2e-webhook-password-0123456789").toString("base64")}` },
    body: JSON.stringify({
      MessageID: `pm-ai-${Date.now()}-${seq}`, FromFull: { Email: "hank@globex-e2e.com", Name: "Hank" }, ToFull: [{ Email: "support@acme.test" }], OriginalRecipient: to, HtmlBody: "", Attachments: [],
      Headers: [{ Name: "Message-ID", Value: `<ai-${Date.now()}-${seq}@globex-e2e.com>` }, { Name: "X-Spam-Status", Value: "No" }, { Name: "X-Spam-Tests", Value: "DKIM_VALID,DKIM_VALID_AU" }], ...over,
    }),
  });
  check(r.status === 200, `email ${seq} accepted`);
};

(async () => {
  await new Promise((r) => standIn.listen(4999, "127.0.0.1", r));
  const browser = await chromium.launch();
  const stamp = Date.now().toString(36);
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  await signUpWithWorkspace(page, `ai-${stamp}@example.com`, "Triage Co", `ai-${stamp}`);
  const ws = await page.evaluate(() => localStorage.getItem("tickzy.workspace"));
  const api = (method, url, body) => page.evaluate(async ([m, u, b, w]) => {
    const r = await fetch(u, { method: m, headers: { "content-type": "application/json", "tickzy-workspace": w }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, json: await r.json().catch(() => null) };
  }, [method, url, body, ws]);
  const { address } = (await api("POST", "/v1/channels/email/addresses", { name: "Support" })).json;
  const bug = (await api("POST", "/v1/labels", { name: "bug" })).json;
  check((await api("PATCH", `/v1/labels/${bug.id}`, { ai_enabled: true, description: "Something is broken" })).json.ai_enabled === true, "label released for AI");
  await api("POST", "/v1/issues", { title: "Earlier issue", product_area: "Exports" });
  check((await api("PATCH", "/v1/ai/settings", { enabled: true })).json?.enabled === true, "admin turned AI on");

  await mail(address, { Subject: "", TextBody: "Hello,\nyour thing stopped working. password: hunter2hunter2" });
  await mail(address, { Subject: "Export question", TextBody: "It times out after 30s." });
  const list = async () => (await api("GET", "/v1/issues?status=triage")).json.data.filter((i) => i.channel === "email");
  let issues = [];
  for (let i = 0; i < 40 && issues.length < 2; i++) { await page.waitForTimeout(250); issues = await list(); }
  const own = issues.find((i) => i.title !== "Export question");
  const titled = issues.find((i) => i.title === "Export question");
  check(!!own && !!titled && own.priority === "normal", `two issues before triage ("${own?.title}")`);
  // A teammate decides on the second one before the AI runs.
  check((await api("PATCH", `/v1/issues/${titled.key}`, { priority: "low" })).status === 200, "a teammate set the second issue to Low");

  await page.goto(`${BASE}/inbox?issue=${own.key}`);
  const tl = page.getByRole("list", { name: "Timeline" });
  await tl.getByText("AI set title, priority → High, product area · automatically, from the customer's message").waitFor({ timeout: 60000 });
  check(true, "the open issue shows what the AI set, without a reload");
  await tl.getByText("AI set labels · automatically, from the customer's message").waitFor();
  await page.getByRole("heading", { name: "CSV export times out after 30 seconds" }).first().waitFor({ timeout: 10000 });
  check(true, "new title in the issue header");
  for (let i = 0; i < 40 && requests.length < 2; i++) await page.waitForTimeout(250);
  await page.waitForTimeout(1000);
  const [a, b] = [(await api("GET", `/v1/issues/${own.key}`)).json, (await api("GET", `/v1/issues/${titled.key}`)).json];
  check(a.priority === "high" && a.product_area === "Exports" && a.labels.map((l) => l.name).join() === "bug", "priority, area and label set");
  check(b.title === "Export question" && b.priority === "low" && b.labels.map((l) => l.name).join() === "bug", "the email keeps its subject and the teammate's priority; only label and area added");
  check(requests.length === 2 && !JSON.stringify(requests).includes("hunter2"), "one call per issue, no password sent");
  const month = (await api("GET", "/v1/ai/settings")).json.month;
  check(month.by_route[0]?.calls === 2 && Math.abs(month.spent_usd - 2 * (900 * 100 + 80 * 500) / 1e9) < 1e-9, `spend metered ($${month.spent_usd})`);

  await axeCheck(page, "AI-triaged issue (light, 1440)");
  await page.screenshot({ path: path.join(shots, "ai-triage-1440.png") });
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, storageState: await ctx.storageState(), colorScheme: "dark" });
  const p2 = await phone.newPage();
  await p2.goto(`${BASE}/`);
  await p2.evaluate(() => localStorage.setItem("tickzy.theme", "dark"));
  await p2.goto(`${BASE}/inbox?issue=${own.key}`);
  await p2.getByText(/^AI set title/).first().waitFor({ timeout: 10000 });
  check(await noOverflow(p2), "390px dark: no horizontal overflow");
  await axeCheck(p2, "AI-triaged issue (dark, 390)");
  await p2.screenshot({ path: path.join(shots, "ai-triage-390-dark.png"), fullPage: true });
  await browser.close();
  standIn.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
