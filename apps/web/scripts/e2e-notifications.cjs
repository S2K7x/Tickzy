// Real-browser check of in-app SLA notifications (T-402b-2) against the REAL server + worker + Postgres.
// Usage: node scripts/e2e-notifications.cjs <server-log-path> <screenshot-dir>
// Journey: an admin sets an SLA policy (urgent: first response in 1 minute, warning at 50 %) and creates an urgent,
// unassigned issue with the inbox open → the worker warns, then breaches, on its own → the outbox relay feeds the notify
// queue → the bell's unread count rises WITHOUT a reload (realtime) → the panel lists both (axe, light + dark) →
// opening the breach marks it read and opens the issue → "Mark all read" clears the count → phone width.
const path = require("path");
const { chromium, BASE, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);

(async () => {
  const browser = await chromium.launch();
  const stamp = Date.now().toString(36);
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await signUpWithWorkspace(page, `ntf-${stamp}@example.com`, "Bell Co", `bell-${stamp}`);
  const ws = await page.evaluate(() => localStorage.getItem("tickzy.workspace"));
  const call = (method, url, body) => page.evaluate(async ([m, u, b, w]) => {
    const r = await fetch(u, { method: m, headers: { "content-type": "application/json", "tickzy-workspace": w }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [method, url, body, ws]);

  await page.goto(`${BASE}/inbox`);
  const bell = page.getByRole("button", { name: /^Notifications/ });
  await bell.waitFor();
  check(await bell.getAttribute("aria-label") === "Notifications", "the bell starts with nothing unread");
  await bell.click();
  const panel = page.getByRole("region", { name: "Notifications" });
  check(await panel.getByText(/No notifications yet/).count() === 1, "the empty panel says so (no fake data)");
  await bell.click();

  check((await call("POST", "/v1/sla/policies", { name: "Urgent", conditions: { priority: ["urgent"] }, targets: { first_response: { minutes: 1 } }, warn_percent: 50 })).status === 201, "admin creates an SLA policy");
  const issue = (await call("POST", "/v1/issues", { title: "Checkout is down for EU customers", priority: "urgent" })).body;
  check(issue && issue.sla.some((s) => s.metric === "first_response" && s.state === "running"), "the urgent issue starts a 1-minute first-response timer");

  // No reload: the count must arrive through realtime (the worker checks every 30 s).
  let label = "";
  let sawWarning = false;
  for (let i = 0; i < 30 && label !== "Notifications, 2 unread"; i++) {
    await page.waitForTimeout(3000);
    label = await bell.getAttribute("aria-label");
    if (label === "Notifications, 1 unread") sawWarning = true;
  }
  check(sawWarning, "the warning arrived first, at 50 % (1 unread, no reload)");
  check(label === "Notifications, 2 unread", `warning and breach arrived without a reload (bell: "${label}")`);
  check((await bell.textContent()).trim() === "2", "the badge shows 2");

  await bell.click();
  await panel.waitFor();
  const items = await panel.getByRole("listitem").allTextContents();
  check(items.length === 2 && items[0].startsWith("SLA breached · first response") && items[1].startsWith("SLA due soon · first response"), "newest first: the breach, then the warning");
  check(items.every((t) => t.includes(`${issue.key} · Checkout is down for EU customers`) && t.endsWith("unread")), "each names the issue and says it is unread");
  await page.screenshot({ path: path.join(shots, "notifications-panel.png") });
  await axeCheck(page, "notifications panel (light)");
  await page.getByRole("button", { name: "Switch to dark mode" }).click();
  if (!(await panel.isVisible())) await bell.click(); // the theme button is outside the panel: it closed it
  await panel.waitFor();
  await axeCheck(page, "notifications panel (dark)");
  await page.screenshot({ path: path.join(shots, "notifications-panel-dark.png") });
  check(await noOverflow(page), "no horizontal overflow at desktop width");

  await panel.getByRole("button", { name: /SLA breached/ }).click();
  await page.waitForURL(/\/inbox\?.*issue=/);
  await page.getByRole("heading", { level: 2, name: "Checkout is down for EU customers" }).waitFor({ timeout: 10000 });
  check(new URL(page.url()).searchParams.get("issue") === issue.key, "opening the breach opens the issue");
  await page.waitForFunction(() => document.querySelector('[aria-label^="Notifications"]')?.getAttribute("aria-label") === "Notifications, 1 unread", null, { timeout: 10000 }).catch(() => {});
  check(await bell.getAttribute("aria-label") === "Notifications, 1 unread", "it was marked read");
  const server = (await call("GET", "/v1/notifications")).body;
  check(server.unread_count === 1 && server.data.find((n) => n.type === "sla.breached").read_at !== null, "the server agrees");

  await bell.click();
  await panel.getByRole("button", { name: "Mark all read" }).click();
  await page.waitForFunction(() => document.querySelector('[aria-label^="Notifications"]')?.getAttribute("aria-label") === "Notifications", null, { timeout: 10000 }).catch(() => {});
  check(await bell.getAttribute("aria-label") === "Notifications", "Mark all read clears the count");
  check((await call("GET", "/v1/notifications")).body.unread_count === 0, "the server has nothing unread");

  // Phone width: the panel fits the screen.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${BASE}/inbox?view=open`);
  await bell.waitFor();
  await bell.click();
  await panel.waitFor();
  const box = await panel.boundingBox();
  check(box && box.x >= 0 && box.x + box.width <= 390, "the panel fits the phone screen");
  check(await noOverflow(page), "no horizontal overflow at phone width");
  await axeCheck(page, "notifications panel (phone)");
  await page.screenshot({ path: path.join(shots, "notifications-phone.png") });
  await browser.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
