// Real-browser check of SLA notification emails (T-402b-3a, ADR-048) against the REAL server + worker + Postgres
// (console email: the server log is the mailbox). Usage: node scripts/e2e-notification-email.cjs <server-log> <shots>
// Journey: Settings › Notifications shows the email choice (on) → an urgent issue with a 1-minute first response is
// warned, then breached, by the worker → both emails arrive with the issue link and an unsubscribe link → the link,
// opened signed out, changes nothing until "Stop notification emails" is pressed → the setting is off → a later breach is
// notified in-app but NOT emailed → turning emails back on in Settings works. Light/dark/phone, axe.
const fs = require("fs");
const path = require("path");
const { chromium, BASE, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, logSize, signUpWithWorkspace, finish } = createRun(logPath);

/** Emails to `to` printed by the console transport after byte offset `after`: [{subject, text}]. */
function mailsTo(to, after) {
  const log = fs.readFileSync(logPath, "utf8").slice(after);
  const out = [];
  const re = /\[dev email\] to=(\S+) subject="([^"]*)"\n([\s\S]*?)(?=\n\[dev email\]|\n\{"level"|$)/g;
  for (let m; (m = re.exec(log));) if (m[1] === to) out.push({ subject: m[2], text: m[3] });
  return out;
}
async function waitForMails(to, after, n, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const m = mailsTo(to, after);
    if (m.length >= n) return m;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return mailsTo(to, after);
}

(async () => {
  const browser = await chromium.launch();
  const stamp = Date.now().toString(36);
  const email = `mail-${stamp}@example.com`;
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await signUpWithWorkspace(page, email, "Mail Co", `mail-${stamp}`);
  const ws = await page.evaluate(() => localStorage.getItem("tickzy.workspace"));
  const call = (method, url, body) => page.evaluate(async ([m, u, b, w]) => {
    const r = await fetch(u, { method: m, headers: { "content-type": "application/json", "tickzy-workspace": w }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [method, url, body, ws]);

  await page.goto(`${BASE}/settings/notifications`);
  const box = page.getByRole("checkbox", { name: "Email me when an issue is assigned to me and about SLA warnings and breaches" });
  await box.waitFor();
  check(await box.isChecked(), "SLA emails are on by default");
  check(await page.getByText(`Sent to ${email}.`).count() === 1, "the page shows where emails go");
  check(await page.getByText(/Slack isn.t connected to/).count() === 1, "Slack: not connected, said so (no fake UI)");
  await axeCheck(page, "notification settings (light)");
  await page.screenshot({ path: path.join(shots, "notification-settings.png") });

  check((await call("POST", "/v1/sla/policies", { name: "Urgent", conditions: { priority: ["urgent"] }, targets: { first_response: { minutes: 1 } }, warn_percent: 50 })).status === 201, "admin creates an SLA policy");
  const mark = logSize();
  const issue = (await call("POST", "/v1/issues", { title: "Payments failing in EU", priority: "urgent" })).body;
  const mails = await waitForMails(email, mark, 2);
  check(mails.length === 2, `the worker emailed the warning and the breach on its own (${mails.length})`);
  check(mails[0]?.subject === `[${issue.key}] SLA due soon · first response` && mails[1]?.subject === `[${issue.key}] SLA breached · first response`, "subjects name the issue and what happened");
  const breach = mails[1]?.text ?? "";
  check(breach.includes(`${issue.key}: Payments failing in EU`) && breach.includes(`${BASE}/inbox?issue=${issue.id}`), "the email names the issue and links to it");
  const unsub = /(http:\/\/\S+\/unsubscribe#w=ws_\w+&t=[a-z2-7]{32})/.exec(breach)?.[1];
  check(!!unsub, "the email carries an unsubscribe link (token in the fragment)");

  // The link, opened signed out (a phone's mail app): nothing changes until the button is pressed.
  const out = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  await out.goto(unsub);
  const stop = out.getByRole("button", { name: "Stop notification emails" });
  await stop.waitFor({ timeout: 10000 });
  check(!out.url().includes("#"), "the token left the address bar");
  check((await call("GET", "/v1/notification-preferences")).body.email_sla === true, "opening the link changed nothing");
  await axeCheck(out, "unsubscribe page (phone)");
  check(await noOverflow(out), "unsubscribe page fits the phone");
  await out.screenshot({ path: path.join(shots, "unsubscribe.png") });
  await stop.click();
  await out.getByRole("heading", { name: "Notification emails stopped" }).waitFor({ timeout: 10000 });
  check((await call("GET", "/v1/notification-preferences")).body.email_sla === false, "after pressing it, SLA emails are off");
  await out.screenshot({ path: path.join(shots, "unsubscribe-done.png") });

  await page.reload();
  await box.waitFor();
  check(!(await box.isChecked()), "Settings › Notifications shows emails off");

  // Opted out: a new breach is notified in-app, but not emailed.
  const mark2 = logSize();
  const second = (await call("POST", "/v1/issues", { title: "Second outage", priority: "urgent" })).body;
  let inApp = 0;
  for (let i = 0; i < 40 && inApp < 2; i++) {
    await page.waitForTimeout(3000);
    inApp = (await call("GET", "/v1/notifications")).body.data.filter((n) => n.issue.id === second.id).length;
  }
  check(inApp === 2, `the second issue's warning and breach arrived in-app (${inApp})`);
  await page.waitForTimeout(5000); // give the email consumer time to (not) send
  check(mailsTo(email, mark2).length === 0, "…and were not emailed");

  // Turn them back on from Settings.
  await box.click();
  await page.getByText("Notification emails are on.").waitFor({ timeout: 10000 });
  check((await call("GET", "/v1/notification-preferences")).body.email_sla === true, "turned back on in Settings (server agrees)");
  await page.getByRole("button", { name: "Switch to dark mode" }).click();
  await axeCheck(page, "notification settings (dark)");
  await page.screenshot({ path: path.join(shots, "notification-settings-dark.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  check(await noOverflow(page), "settings fit the phone");
  await axeCheck(page, "notification settings (phone, dark)");
  await browser.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
