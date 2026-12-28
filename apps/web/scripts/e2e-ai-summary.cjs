// Real-stack check of AI summaries (T-503a, ADR-061; automatic ones T-503b, ADR-062; about 80 s, one minute of it the quiet time): server + Postgres, a customer email through the Postmark webhook,
// and a local stand-in for the Anthropic API (port 4999) that the real SDK adapter talks to. Not a check of the model itself.
// Usage: node scripts/e2e-ai-summary.cjs <server-log-path> <screenshot-dir>
// Server env: as for e2e-ai-triage.cjs
const path = require("path");
const http = require("http");
const { chromium, BASE, API, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);

const requests = [];
let down = false;
const standIn = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    const body = JSON.parse(raw);
    requests.push(body);
    if (down) { res.writeHead(500, { "content-type": "application/json" }); return res.end('{"type":"error","error":{"type":"api_error","message":"down"}}'); }
    const docs = JSON.parse(body.messages[0].content);
    const answer = {
      summary: `Globex's nightly CSV export has stopped after 30 seconds since Monday, and they need the file for their month-end close. The team suspects the gateway timeout. ${docs.length} messages so far.`,
      open_points: ["The team has to confirm whether the timeout can be raised before Friday.", "Hank has to send the export ID of the last failed run."],
    };
    setTimeout(() => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: body.model, stop_reason: "end_turn", stop_sequence: null, content: [{ type: "text", text: JSON.stringify(answer) }], usage: { input_tokens: 700, output_tokens: 120, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }));
    }, 400);
  });
});

(async () => {
  await new Promise((r) => standIn.listen(4999, "127.0.0.1", r));
  const browser = await chromium.launch();
  const stamp = Date.now().toString(36);
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  const cspErrors = [];
  page.on("console", (m) => { if (/Content Security Policy/i.test(m.text())) cspErrors.push(m.text()); });
  await signUpWithWorkspace(page, `sum-${stamp}@example.com`, "Summary Co", `sum-${stamp}`);
  const ws = await page.evaluate(() => localStorage.getItem("tickzy.workspace"));
  const api = (method, url, body) => page.evaluate(async ([m, u, b, w]) => {
    const r = await fetch(u, { method: m, headers: { ...(b ? { "content-type": "application/json" } : {}), "tickzy-workspace": w }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, json: await r.json().catch(() => null) };
  }, [method, url, body, ws]);
  const { address } = (await api("POST", "/v1/channels/email/addresses", { name: "Support" })).json;
  const email = (id, subject, text) => fetch(`${API}/ingest/email`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Basic ${Buffer.from("postmark-inbound:e2e-webhook-password-0123456789").toString("base64")}` },
    body: JSON.stringify({
      MessageID: `pm-${id}-${stamp}`, FromFull: { Email: "hank@globex-e2e.com", Name: "Hank" }, ToFull: [{ Email: "support@acme.test" }], OriginalRecipient: address, HtmlBody: "", Attachments: [],
      Subject: subject, TextBody: text,
      Headers: [{ Name: "Message-ID", Value: `<${id}-${stamp}@globex-e2e.com>` }, { Name: "X-Spam-Status", Value: "No" }, { Name: "X-Spam-Tests", Value: "DKIM_VALID,DKIM_VALID_AU" }],
    }),
  });
  const issueTitled = async (title) => {
    for (let i = 0; i < 40; i++) {
      await page.waitForTimeout(250);
      const found = (await api("GET", "/v1/issues?status=triage")).json.data.find((x) => x.title === title);
      if (found) return found;
    }
    throw new Error(`no issue "${title}"`);
  };
  check((await email("sum", "CSV export stops", "Our nightly export stops after 30 seconds. password: hunter2hunter2")).status === 200, "customer email accepted");
  const issue = await issueTitled("CSV export stops");
  for (const [body, visibility] of [["Thanks, we are looking into it.", "public"], ["Looks like the gateway timeout.", "internal"]]) await api("POST", `/v1/issues/${issue.key}/messages`, { body, visibility });

  const card = page.getByRole("region", { name: "AI summary" });
  await page.goto(`${BASE}/inbox?issue=${issue.key}`);
  await page.getByRole("list", { name: "Timeline" }).getByText("Looks like the gateway timeout.").waitFor();
  await page.waitForTimeout(500);
  check(await card.count() === 0, "AI off: no summary offered");
  check((await api("POST", `/v1/issues/${issue.key}/ai/summary`)).status === 409, "AI off: the API refuses");
  check((await api("PATCH", "/v1/ai/settings", { enabled: true, features: { triage: false } })).json?.enabled === true, "admin turned AI on");

  await page.reload();
  await card.getByRole("button", { name: "Summarize" }).click();
  await card.getByRole("button", { name: "Summarizing…" }).waitFor();
  await card.getByText("3 messages so far.").waitFor({ timeout: 10000 });
  check(true, "summary shown after one click");
  await card.getByText("Hank has to send the export ID of the last failed run.").waitFor();
  check(await card.getByText("Written by AI from 3 messages, including internal notes. Only your team sees it.").count() === 1, "says what it was written from");
  const docs = JSON.parse(requests[0].messages[0].content);
  check(docs.map((d) => d.label.replace(", not delivered", "")).join() === "customer message,team reply,internal note" && !JSON.stringify(requests).includes("hunter2"), "each message labelled by who wrote it, no password sent");
  await axeCheck(page, "summary (light, 1440)");
  await page.screenshot({ path: path.join(shots, "ai-summary-1440.png") });
  await page.reload();
  await card.getByText("3 messages so far.").waitFor();
  check(requests.length === 1, "kept after a reload, without another call");

  // A long conversation, open on a second screen while the checks below run. Nobody asks for its summary.
  await email("long", "Imports are slow", "Every import takes an hour since the update.");
  const long = await issueTitled("Imports are slow");
  for (let i = 2; i <= 15; i++) await api("POST", `/v1/issues/${long.key}/messages`, { body: `Step ${i}`, visibility: i % 2 ? "public" : "internal" });
  const quietSince = Date.now();
  const second = await ctx.newPage();
  await second.goto(`${BASE}/inbox?issue=${long.key}`);
  const longCard = second.getByRole("region", { name: "AI summary" });
  await longCard.getByRole("button", { name: "Summarize" }).waitFor();
  check(true, "long conversation: no summary yet, offered on request");

  await page.getByLabel("Reply to the customer").fill("Could you send us the export ID?");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await card.getByText(/the conversation has changed since/).waitFor({ timeout: 10000 });
  check(true, "marked as older once somebody replies");
  down = true;
  await card.getByRole("button", { name: "Update" }).click();
  await card.getByRole("alert").waitFor({ timeout: 20000 });
  check((await card.getByRole("alert").innerText()).includes("did not answer") && await card.getByText("3 messages so far.").count() === 1, "service down: says so and keeps the earlier summary");
  down = false;
  await card.getByRole("button", { name: "Update" }).click();
  await card.getByText("4 messages so far.").waitFor({ timeout: 10000 });
  check(await card.getByRole("alert").count() === 0 && await card.getByRole("button", { name: "Update" }).count() === 0, "updated");
  const month = (await api("GET", "/v1/ai/settings")).json.month;
  check(Math.abs(month.spent_usd - 2 * (700 * 100 + 120 * 500) / 1e9) < 1e-9, `spend metered, failed calls free ($${month.spent_usd})`);

  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, storageState: await ctx.storageState(), colorScheme: "dark" });
  const p2 = await phone.newPage();
  await p2.goto(`${BASE}/`);
  await p2.evaluate(() => localStorage.setItem("tickzy.theme", "dark"));
  await p2.goto(`${BASE}/inbox?issue=${issue.key}`);
  const c2 = p2.getByRole("region", { name: "AI summary" });
  await c2.getByText("4 messages so far.").waitFor({ timeout: 10000 });
  check(await noOverflow(p2), "390px dark: no horizontal overflow");
  await axeCheck(p2, "summary (dark, 390)");
  await c2.scrollIntoViewIfNeeded();
  await p2.screenshot({ path: path.join(shots, "ai-summary-390-dark.png") });
  await c2.getByRole("button", { name: "Hide" }).click();
  check(await c2.getByText("4 messages so far.").count() === 0, "can be hidden");

  check(await longCard.getByText("15 messages so far.").count() === 0 && requests.length < 9, "nothing written while the conversation may still go on");
  await longCard.getByText("15 messages so far.").waitFor({ timeout: 100000 });
  check(Date.now() - quietSince > 59000, `long conversation: summary appeared by itself, without a reload, ${Math.round((Date.now() - quietSince) / 1000)} s after the last message`);
  check(await longCard.getByText("Written by AI from 15 messages, including internal notes. Only your team sees it.").count() === 1 && await longCard.getByRole("button", { name: "Summarize" }).count() === 0, "shown like one somebody asked for");
  await axeCheck(second, "automatic summary (light, 1440)");
  await second.screenshot({ path: path.join(shots, "ai-summary-auto-1440.png") });
  const calls = requests.length;
  await api("POST", `/v1/issues/${long.key}/messages`, { body: "Step 16", visibility: "internal" });
  await longCard.getByText(/the conversation has changed since/).waitFor({ timeout: 10000 });
  check(requests.length === calls, "one more message: marked as older, not written again");
  check(cspErrors.length === 0, "no Content-Security-Policy errors");
  await browser.close();
  standIn.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
