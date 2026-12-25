// Real-stack check of T-303a (outbound email): server + worker + Postgres with EMAIL_TRANSPORT=postmark pointed at a
// fake Postmark API started by this script (POSTMARK_API_URL=http://127.0.0.1:4599). Sign-in mail, an agent's reply,
// a rejected recipient (422/406) and a bounce webhook are exercised end to end; the browser shows the outcomes.
// Usage: node scripts/e2e-email-outbound.cjs <server-log-path> <screenshot-dir>
// Server env: EMAIL_TRANSPORT=postmark POSTMARK_SERVER_TOKEN=e2e-server-token-0123 POSTMARK_API_URL=http://127.0.0.1:4599
//   EMAIL_FROM_ADDRESS=support@mail.e2e.test INBOUND_EMAIL_DOMAIN=inbound.tickzy.test
//   POSTMARK_INBOUND_USER=postmark-inbound POSTMARK_INBOUND_PASSWORD=e2e-webhook-password-0123456789
const fs = require("fs");
const http = require("http");
const path = require("path");
const { chromium, BASE, API, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);
const USER = "postmark-inbound", PASS = "e2e-webhook-password-0123456789";
const basic = `Basic ${Buffer.from(`${USER}:${PASS}`).toString("base64")}`;

// Fake Postmark: system mail is appended to the server log in the console transport's shape (so sign-in works);
// a recipient at gone@ is "inactive" (HTTP 422, ErrorCode 406) like a real suppressed address.
const sent = [];
let n = 0;
const RUN = Date.now().toString(36); // Postmark ids are unique; keep the fake's unique across runs too
const fake = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const body = JSON.parse(raw || "{}");
    sent.push({ token: req.headers["x-postmark-server-token"], body });
    if (body.Tag === "system") fs.appendFileSync(logPath, `\n[fake-postmark] to=${body.To} ${body.TextBody}\n`);
    res.writeHead(body.To.startsWith("gone@") ? 422 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify(body.To.startsWith("gone@")
      ? { ErrorCode: 406, Message: "You tried to send to recipient(s) that have been marked as inactive." }
      : { To: body.To, SubmittedAt: new Date().toISOString(), MessageID: `pm-e2e-out-${RUN}-${++n}`, ErrorCode: 0, Message: "OK" }));
  });
});

let seq = 0;
const inbound = (to, over = {}) => {
  seq++;
  const { headers, ...rest } = over;
  return {
    MessageID: `pm-e2e-in-${Date.now()}-${seq}`, FromFull: { Email: "hank@globex-e2e.com", Name: "Hank Scorpio" }, ToFull: [{ Email: "support@acme.test" }], OriginalRecipient: to,
    Subject: "CSV export times out", TextBody: "Our nightly export fails after 30s.", HtmlBody: "",
    Headers: Object.entries({ "Message-ID": `<e2e-out-${Date.now()}-${seq}@globex-e2e.com>`, "X-Spam-Tests": "DKIM_VALID,DKIM_VALID_AU", ...headers }).map(([Name, Value]) => ({ Name, Value })),
    Attachments: [], ...rest,
  };
};
const webhook = async (payload, extra = {}) => {
  const r = await fetch(`${API}/ingest/email`, { method: "POST", headers: { "content-type": "application/json", authorization: basic, ...extra }, body: JSON.stringify(payload) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const until = async (fn, label, ms = 15000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 250)); }
  throw new Error(`timed out: ${label}`);
};

(async () => {
  await new Promise((r) => fake.listen(4599, "127.0.0.1", r));
  const browser = await chromium.launch();
  const stamp = Date.now().toString(36);
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const email = `out-${stamp}@example.com`;
  await signUpWithWorkspace(page, email, "Acme Cloud", `out-${stamp}`);
  check(sent.some((s) => s.body.To === email && s.body.Tag === "system" && s.token === "e2e-server-token-0123"), "sign-in link was sent through Postmark (server token, Tag system)");
  const ws = await page.evaluate(() => localStorage.getItem("tickzy.workspace"));
  const api = (method, url, body) => page.evaluate(async ([m, u, b, w]) => {
    const r = await fetch(u, { method: m, headers: { "content-type": "application/json", "tickzy-workspace": w }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, json: await r.json().catch(() => null) };
  }, [method, url, body, ws]);
  check((await api("GET", "/v1/channels/delivery")).json.deliverable.includes("email"), "email is a deliverable channel");
  const address = (await api("POST", "/v1/channels/email/addresses", { name: "Support" })).json.address;

  const first = inbound(address);
  await webhook(first);
  const firstId = first.Headers.find((h) => h.Name === "Message-ID").Value;
  const issue = await until(async () => (await api("GET", "/v1/issues?status=triage,waiting_on_us,waiting_on_customer,blocked")).json.data.find((i) => i.title === "CSV export times out"), "issue");

  await page.goto(`${BASE}/inbox?issue=${issue.key}`);
  const tl = page.getByRole("list", { name: "Timeline" });
  await tl.getByText("Our nightly export fails after 30s.").waitFor({ timeout: 10000 });
  check(await page.getByText(/Sent to the customer's conversation\./).isVisible(), "composer says the reply is sent to the customer");
  await page.getByLabel("Reply to the customer").fill("We are looking into it");
  await page.getByRole("button", { name: "Send" }).click();
  const out = await until(() => sent.find((s) => s.body.Tag === "reply" && s.body.TextBody === "We are looking into it"), "outbound reply at Postmark");
  const hdr = Object.fromEntries(out.body.Headers.map((h) => [h.Name, h.Value]));
  check(out.body.To === "hank@globex-e2e.com" && out.body.Subject === "Re: CSV export times out", `reply addressed to the customer with "Re:" subject (${out.body.To}, ${out.body.Subject})`);
  check(new RegExp(`^"[^"]+ at Acme Cloud" <support@mail\\.e2e\\.test>$`).test(out.body.From), `From is "<agent> at <workspace>" on the verified sender (${out.body.From})`);
  check(new RegExp(`^${address.split("@")[0]}\\+[a-z2-7]{32}@inbound\\.tickzy\\.test$`).test(out.body.ReplyTo), `Reply-To carries the thread's reply token (${out.body.ReplyTo})`);
  check(hdr["In-Reply-To"] === firstId && hdr.References === firstId && /^<msg_[^@]+@mail\.e2e\.test>$/.test(hdr["Message-ID"]), "threading headers: our Message-ID, In-Reply-To/References = customer's message");
  const timelineMsg = async (text) => (await api("GET", `/v1/issues/${issue.key}/timeline`)).json.data.find((i) => i.kind === "message" && i.message.body.text === text)?.message;
  await until(async () => (await timelineMsg("We are looking into it"))?.delivery_state === "sent", "reply marked sent");
  check(true, "reply delivery_state = sent after the worker delivered it");
  await page.reload();
  await tl.getByText("We are looking into it").waitFor();
  check(!(await tl.getByText(/Not delivered|Not sent|Sending…/).count()), "delivered reply has no warning on the timeline");

  // The customer answers our email: threaded by In-Reply-To = our Message-ID (and the token in the address they reply to).
  await webhook(inbound(out.body.ReplyTo, { Subject: "Re: CSV export times out", TextBody: "Thanks — any ETA?", headers: { "In-Reply-To": hdr["Message-ID"] } }));
  await tl.getByText("Thanks — any ETA?").waitFor({ timeout: 15000 });
  check(true, "customer's answer to our email lands on the same issue (realtime)");

  // A later reply bounces: Postmark's Bounce webhook marks it Not delivered with the reason.
  await page.getByLabel("Reply to the customer").fill("ETA is Friday");
  await page.getByRole("button", { name: "Send" }).click();
  const second = await until(() => sent.find((s) => s.body.TextBody === "ETA is Friday"), "second reply at Postmark");
  await until(async () => (await timelineMsg("ETA is Friday"))?.delivery_state === "sent", "second reply sent");
  const pmId = `pm-e2e-out-${RUN}-${n}`;
  check(second.body.Headers.find((h) => h.Name === "References").Value.split(" ").length === 3, "References lists the whole thread");
  const b = await webhook({ RecordType: "Bounce", MessageID: pmId, Type: "HardBounce", TypeCode: 1, Email: "hank@globex-e2e.com", Description: "The server was unable to deliver your message (ex: unknown user, mailbox not found).", Inactive: true }, { "x-pm-webhook-trace-id": `trace-${stamp}` });
  check(b.status === 200, "bounce webhook accepted");
  const reason = tl.getByText(/The email bounced \(HardBounce\).*The customer did not receive this reply\./);
  await reason.waitFor({ timeout: 15000 });
  check(await tl.getByText("Not delivered", { exact: true }).isVisible(), "bounced reply shows Not delivered + the reason (live, no reload)");
  // T-303b-2a: the customer did not get it, so it is our turn again, and the timeline says why.
  await tl.getByText("Status → Waiting on us · automatically, because a reply did not reach the customer").waitFor({ timeout: 15000 });
  const turned = (await api("GET", `/v1/issues/${issue.key}`)).json;
  check(turned.status.category === "waiting_on_us", "bounced reply: the issue is Waiting on us again, with the reason on the timeline (live)");
  check(turned.first_response_at !== null, "the earlier, delivered reply still counts as the first response");
  await page.screenshot({ path: path.join(shots, "email-outbound-1440.png") });

  // An out-of-office answer reported as a "bounce" is not a lost reply; sending the bounced one again hands the turn over.
  const bouncedId = (await timelineMsg("ETA is Friday")).id;
  const again = await api("POST", `/v1/messages/${bouncedId}/retry`, {});
  check(again.status === 200 && (await api("GET", `/v1/issues/${issue.key}`)).json.status.category === "waiting_on_customer", "sent again: the customer's turn");
  await until(async () => (await timelineMsg("ETA is Friday"))?.delivery_state === "sent", "retried reply sent");
  await webhook({ RecordType: "Bounce", MessageID: `pm-e2e-out-${RUN}-${n}`, Type: "AutoResponder", TypeCode: 64, Email: "hank@globex-e2e.com" }, { "x-pm-webhook-trace-id": `trace-ooo-${stamp}` });
  await page.waitForTimeout(2000);
  check((await timelineMsg("ETA is Friday")).delivery_state === "sent", "an out-of-office answer does not mark the reply Not delivered");
  await tl.getByText("Not delivered", { exact: true }).waitFor({ state: "hidden", timeout: 15000 });
  check(true, "the retried reply no longer shows Not delivered (live)");

  // Inactive recipient: Postmark answers 422/406 → failed at once, no retries.
  await webhook(inbound(address, { FromFull: { Email: "gone@globex-e2e.com", Name: "Gone" }, Subject: "Old address" }));
  const gone = await until(async () => (await api("GET", "/v1/issues?status=triage,waiting_on_us,waiting_on_customer,blocked")).json.data.find((i) => i.title === "Old address"), "gone issue");
  await page.goto(`${BASE}/inbox?issue=${gone.key}`);
  await page.getByLabel("Reply to the customer").fill("Hello?");
  await page.getByRole("button", { name: "Send" }).click();
  await tl.getByText(/recipient's address is inactive/).waitFor({ timeout: 15000 });
  check(sent.filter((s) => s.body.To === "gone@globex-e2e.com").length === 1, "inactive recipient: one attempt, no retries, reason shown");
  const goneNow = (await api("GET", `/v1/issues/${gone.key}`)).json;
  check(goneNow.status.category === "waiting_on_us" && goneNow.first_response_at === null, "inactive recipient: still Waiting on us, not counted as answered");

  await axeCheck(page, "outbound email states (light, incl. contrast)");
  await page.emulateMedia({ colorScheme: "dark" });
  await axeCheck(page, "outbound email states (dark, incl. contrast)");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  check(await noOverflow(page), "390px: no overflow with delivery errors");
  await page.screenshot({ path: path.join(shots, "email-outbound-390.png") });

  await browser.close();
  fake.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
