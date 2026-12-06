// Real-browser check of SLA in the inbox (T-402b-1) against the REAL server + worker + Postgres.
// Usage: node scripts/e2e-sla.cjs <server-log-path> <screenshot-dir>
// Journey: an admin sets an SLA policy (urgent: first response in 1 minute) through the API, creates an urgent and a
// normal issue → the queue (sorted by SLA due by default) shows "Due in …" pills, the urgent one first → the worker's
// checker breaches the urgent first response on its own → the Breaching tab counts and lists it with a "Breached" pill
// and the details pane lists its timers → after the team replies, the breach is history and the issue leaves the view.
const path = require("path");
const { chromium, BASE, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);

(async () => {
  const browser = await chromium.launch();
  const stamp = Date.now().toString(36);
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await signUpWithWorkspace(page, `sla-${stamp}@example.com`, "SLA Co", `sla-${stamp}`);
  const ws = await page.evaluate(() => localStorage.getItem("tickzy.workspace"));
  const call = (method, url, body) => page.evaluate(async ([m, u, b, w]) => {
    const r = await fetch(u, { method: m, headers: { "content-type": "application/json", "tickzy-workspace": w }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [method, url, body, ws]);

  check((await call("POST", "/v1/sla/policies", { name: "Urgent", conditions: { priority: ["urgent"] }, targets: { first_response: { minutes: 1 }, resolution: { minutes: 600 } } })).status === 201, "admin creates an SLA policy");
  check((await call("POST", "/v1/sla/policies", { name: "Everything else", targets: { first_response: { minutes: 480 } } })).status === 201, "a catch-all policy after it");
  const urgent = (await call("POST", "/v1/issues", { title: "Production API returns 500s", priority: "urgent" })).body;
  const normal = (await call("POST", "/v1/issues", { title: "Question about invoices", priority: "normal" })).body;
  check(urgent.sla.some((s) => s.metric === "first_response" && s.state === "running"), "the urgent issue starts a first-response timer");

  await page.goto(`${BASE}/inbox`);
  const queue = page.getByRole("region", { name: "Issue queue" });
  await queue.getByText("Production API returns 500s").waitFor();
  check(await page.getByRole("combobox", { name: "Sort issues" }).inputValue() === "sla", "the inbox opens sorted by SLA due");
  const rows = await queue.getByRole("listitem").allTextContents();
  check(rows[0].includes("Production API returns 500s") && rows[1].includes("Question about invoices"), "the issue due first is first");
  check(await queue.getByText(/^Due in (1m|now)/).count() >= 1 || await queue.getByText(/^Overdue/).count() >= 1, "the urgent issue shows how soon it is due");
  check(await queue.getByText("Due in 8h").count() === 1, "the normal issue shows its 8-hour deadline");
  await page.screenshot({ path: path.join(shots, "sla-queue.png") });

  // Wait for the worker (checks every 30 s) to breach the 1-minute first response on its own.
  let breached = false;
  for (let i = 0; i < 24 && !breached; i++) {
    await page.waitForTimeout(5000);
    const fresh = (await call("GET", `/v1/issues/${urgent.key}`)).body;
    breached = fresh.sla.some((s) => s.metric === "first_response" && s.state === "breached");
  }
  check(breached, "the worker breached the first response at its deadline");

  await page.goto(`${BASE}/inbox?view=breaching`);
  await queue.getByText("Production API returns 500s").waitFor();
  check(await queue.getByText("Question about invoices").count() === 0, "the Breaching view lists only the breaching issue");
  const tab = page.getByRole("link", { name: /Breaching/ });
  check((await tab.textContent()).includes("1"), "the Breaching tab counts it");
  check(await queue.getByLabel("SLA breached: first response").count() === 1, "the row says the first response was breached (text, not colour only)");
  await queue.getByText("Production API returns 500s").click();
  const details = page.getByRole("complementary", { name: "Issue details" });
  const sla = details.getByRole("region", { name: "SLA" });
  await sla.waitFor();
  const items = await sla.getByRole("listitem").allTextContents();
  check(items.some((t) => t.startsWith("First responseBreached")) && items.some((t) => t.startsWith("ResolutionRunning")), "the details pane lists every timer with its state");
  await page.screenshot({ path: path.join(shots, "sla-breaching.png") });
  await axeCheck(page, "breaching view");
  check(await noOverflow(page), "no horizontal overflow at desktop width");

  // The team replies: the breach becomes history and the issue leaves the Breaching view.
  check((await call("POST", `/v1/issues/${urgent.key}/messages`, { visibility: "public", body: "We are on it — fix rolling out now." })).status === 201, "the team replies");
  await page.goto(`${BASE}/inbox?view=breaching`);
  await page.getByText(/No issues/i).first().waitFor({ timeout: 10000 }).catch(() => {});
  check(await queue.getByText("Production API returns 500s").count() === 0, "after the reply the issue is no longer breaching");

  // Phone width: the pill stays readable in the queue.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${BASE}/inbox?view=open`);
  await queue.getByText("Question about invoices").waitFor();
  check(await noOverflow(page), "no horizontal overflow at phone width");
  await page.screenshot({ path: path.join(shots, "sla-phone.png") });
  void normal;
  await browser.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
