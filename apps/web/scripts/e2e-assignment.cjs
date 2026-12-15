// Real-browser check of "assigned to you" notifications (T-404c, FR-3.4, ADR-051) against the REAL server + worker +
// Postgres. Usage: node scripts/e2e-assignment.cjs <server-log> <shots>
// Journey: an admin invites an agent (real invitation) → the agent watches the inbox → the admin assigns an issue to
// her in the issue details pane → her bell shows it WITHOUT a reload (outbox → notify worker → realtime) and the
// panel says who assigned it (axe light + dark) → opening it opens the issue and marks it read → the email arrived
// (console transport → server log) → a round-robin team assigns the next issue: "Assigned to you · round-robin" →
// taking an issue yourself notifies nobody → she turns notification emails off in Settings › Notifications → the next
// assignment arrives in the app but not by email → phone width.
const fs = require("fs");
const path = require("path");
const { chromium, BASE, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, logSize, waitForLink, signIn, signUpWithWorkspace, finish } = createRun(logPath);

(async () => {
  const browser = await chromium.launch();
  const stamp = Date.now().toString(36);
  const admin = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await signUpWithWorkspace(admin, `asg-${stamp}@example.com`, "Assign Co", `asg-${stamp}`);
  const ws = await admin.evaluate(() => localStorage.getItem("tickzy.workspace"));
  const call = (p, method, url, body) => p.evaluate(async ([m, u, b, w]) => {
    const r = await fetch(u, { method: m, headers: { "content-type": "application/json", "tickzy-workspace": w }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [method, url, body, ws]);

  // The agent joins through a real invitation and keeps her inbox open.
  const anaEmail = `ana-${stamp}@example.com`;
  let mark = logSize();
  check((await call(admin, "POST", "/v1/invitations", { email: anaEmail, role: "agent" })).status === 201, "ana invited as agent");
  const link = await waitForLink(anaEmail, "invite", mark);
  const ana = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await ana.goto(link);
  await ana.getByRole("link", { name: "Sign in to accept" }).click();
  await signIn(ana, anaEmail);
  await ana.getByRole("button", { name: "Accept and join Assign Co" }).click();
  await ana.getByRole("heading", { name: "Overview" }).waitFor({ timeout: 10000 });
  await ana.evaluate((w) => localStorage.setItem("tickzy.workspace", w), ws);
  await ana.goto(`${BASE}/inbox`);
  const bell = ana.getByRole("button", { name: /^Notifications/ });
  await bell.waitFor();
  check(await bell.getAttribute("aria-label") === "Notifications", "ana's bell starts with nothing unread");
  const anaMember = (await call(admin, "GET", "/v1/members")).body.data.find((m) => m.email === anaEmail);
  const anaLabel = anaMember.name || anaMember.email;
  const adminName = (await call(admin, "GET", "/v1/auth/session")).body.user;
  const adminLabel = (adminName.name || "").trim() || adminName.email;

  // The admin assigns an issue to ana in the details pane.
  const issue = (await call(admin, "POST", "/v1/issues", { title: "Invoice PDF is blank" })).body;
  mark = logSize();
  await admin.goto(`${BASE}/inbox?view=open&issue=${issue.key}`);
  const details = admin.getByRole("complementary", { name: "Issue details" });
  await details.getByLabel("Assignee").waitFor();
  await details.getByLabel("Assignee").selectOption({ label: anaLabel });
  await admin.getByText(/^Assigned to /).waitFor({ timeout: 10000 });
  check(true, "the admin assigned the issue to ana in the UI");

  const waitLabel = async (want, seconds = 20) => {
    for (let i = 0; i < seconds * 2; i++) { if (await bell.getAttribute("aria-label") === want) return true; await ana.waitForTimeout(500); }
    return false;
  };
  check(await waitLabel("Notifications, 1 unread"), "ana's bell shows it without a reload (realtime)");
  await bell.click();
  const panel = ana.getByRole("region", { name: "Notifications" });
  await panel.waitFor();
  const items = await panel.getByRole("listitem").allTextContents();
  check(items.length === 1 && items[0].startsWith(`Assigned to you by ${adminLabel}`) && items[0].includes(`${issue.key} · Invoice PDF is blank`), `the panel says who assigned which issue ("${items[0]}")`);
  await axeCheck(ana, "panel with an assignment (light)");
  await ana.screenshot({ path: path.join(shots, "assignment-panel.png") });
  await ana.getByRole("button", { name: "Switch to dark mode" }).click();
  if (!(await panel.isVisible())) await bell.click();
  await panel.waitFor();
  await axeCheck(ana, "panel with an assignment (dark)");
  await ana.screenshot({ path: path.join(shots, "assignment-panel-dark.png") });
  // The email (console transport → server log) — sent because she has not opened it yet (a notification read in
  // the app first is not emailed, ADR-048).
  const emailed = () => fs.readFileSync(logPath, "utf8").slice(mark);
  for (let i = 0; i < 20 && !emailed().includes(`to=${anaEmail} subject="[${issue.key}] Assigned to you"`); i++) await ana.waitForTimeout(500);
  const log = emailed();
  check(log.includes(`to=${anaEmail} subject="[${issue.key}] Assigned to you"`), "ana got the email");
  check(log.includes(`${adminLabel} assigned this issue to you.`) && log.includes("Stop notification emails from Assign Co"), "the email says who and has the unsubscribe line");
  await panel.getByRole("button", { name: /Assigned to you/ }).click();
  await ana.getByRole("heading", { level: 2, name: "Invoice PDF is blank" }).waitFor({ timeout: 10000 });
  check(new URL(ana.url()).searchParams.get("issue") === issue.key, "opening it opens the issue");
  check(await waitLabel("Notifications", 10), "and marks it read");


  // A round-robin team.
  const team = (await call(admin, "POST", "/v1/teams", { name: "Billing", assignment_strategy: "round_robin", member_ids: [anaMember.id] })).body;
  const routed = (await call(admin, "POST", "/v1/issues", { title: "Charged twice", team_id: team.id })).body;
  check(routed.assignee && routed.assignee.user_id === anaMember.user_id, "round-robin assigned the routed issue to ana");
  check(await waitLabel("Notifications, 1 unread"), "ana's bell shows the round-robin assignment");
  if (!(await panel.isVisible())) await bell.click();
  await panel.waitFor();
  const first = (await panel.getByRole("listitem").allTextContents())[0];
  check(first.startsWith("Assigned to you · round-robin") && first.includes(routed.key), `it says the round-robin did it ("${first}")`);
  await panel.getByRole("button", { name: "Mark all read" }).click();
  check(await waitLabel("Notifications", 10), "Mark all read clears it");

  // Taking an issue yourself notifies nobody.
  const own = (await call(admin, "POST", "/v1/issues", { title: "Ana takes this" })).body;
  check((await call(ana, "PATCH", `/v1/issues/${own.key}`, { assignee_membership_id: anaMember.id })).status === 200, "ana assigns herself an issue");
  await ana.waitForTimeout(5000);
  check((await call(ana, "GET", "/v1/notifications")).body.data.every((n) => n.issue.id !== own.id), "no notification for a self-assignment");

  // Email off in Settings › Notifications: the next assignment arrives in the app only.
  await ana.goto(`${BASE}/settings/notifications`);
  const box = ana.getByRole("checkbox", { name: "Email me when an issue is assigned to me and about SLA warnings and breaches" });
  await box.waitFor();
  check(await box.isChecked(), "notification emails are on by default");
  await axeCheck(ana, "Settings › Notifications (dark)");
  await box.click();
  await ana.getByText("Notification emails are off.").waitFor({ timeout: 10000 });
  check((await call(ana, "GET", "/v1/notification-preferences")).body.email_sla === false, "the server has email off");
  const quiet = (await call(admin, "POST", "/v1/issues", { title: "Quiet one" })).body;
  mark = logSize();
  check((await call(admin, "PATCH", `/v1/issues/${quiet.key}`, { assignee_membership_id: anaMember.id })).status === 200, "the admin assigns another issue to ana");
  check(await waitLabel("Notifications, 1 unread"), "it arrives in the app");
  await ana.waitForTimeout(3000);
  check(!emailed().includes(`subject="[${quiet.key}] Assigned to you"`), "but not by email");

  // Phone width.
  await ana.setViewportSize({ width: 390, height: 844 });
  await ana.goto(`${BASE}/inbox?view=open`);
  await bell.waitFor();
  await bell.click();
  await panel.waitFor();
  const box390 = await panel.boundingBox();
  check(box390 && box390.x >= 0 && box390.x + box390.width <= 390, "the panel fits a 390 px screen");
  check(await noOverflow(ana), "no horizontal overflow at 390 px");
  await axeCheck(ana, "panel at 390 px (dark)");
  await ana.screenshot({ path: path.join(shots, "assignment-panel-390.png") });

  await browser.close();
  finish();
})().catch((err) => { console.error(err); process.exit(1); });
