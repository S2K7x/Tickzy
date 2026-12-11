// Real-browser check of Settings › SLA policies (T-403b, FR-5.2, UX W8) against the REAL server + Postgres.
// Usage: node scripts/e2e-sla-policies.cjs <server-log> <shots>
// Journey: two issues exist (one urgent and answered, one normal and waiting) → empty state → create a catch-all
// "Default" policy in the UI → New policy "Urgent" (priority Urgent, 30-minute first response, business hours, placed
// first) → the preview on recent issues replays the real timelines on the server (the urgent issue was answered: first
// response met; the other one goes to Default) → save: the order is Urgent, Default, and a NEW urgent issue really gets
// Urgent's 30-minute target → drag Default above Urgent: the order is stored and Urgent is flagged "Never applies" →
// Move down restores it → disable/enable → archive with confirmation. Light/dark/phone, axe.
const path = require("path");
const { chromium, BASE, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);

(async () => {
  const browser = await chromium.launch();
  const stamp = Date.now().toString(36);
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await signUpWithWorkspace(page, `slp-${stamp}@example.com`, "Policy Co", `slp-${stamp}`);
  const ws = await page.evaluate(() => localStorage.getItem("tickzy.workspace"));
  const call = (method, url, body) => page.evaluate(async ([m, u, b, w]) => {
    const r = await fetch(u, { method: m, headers: { "content-type": "application/json", "tickzy-workspace": w }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [method, url, body, ws]);

  // Recent issues for the preview: an urgent one the team already answered, and a normal one still waiting.
  const urgent = (await call("POST", "/v1/issues", { title: "Checkout is down", priority: "urgent" })).body;
  check((await call("POST", `/v1/issues/${urgent.id}/messages`, { body: "Looking into it now.", visibility: "public" })).status === 201, "the team answered the urgent issue");
  const normal = (await call("POST", "/v1/issues", { title: "How do I export?" })).body;
  const always = (await call("POST", "/v1/business-schedules", {
    name: "Around the clock", timezone: "UTC", overrides: [],
    weekly: Object.fromEntries(["mon", "tue", "wed", "thu", "fri", "sat", "sun"].map((d) => [d, [{ start: "00:00", end: "24:00" }]])),
  })).body;

  await page.goto(`${BASE}/settings`);
  await page.getByRole("link", { name: "SLA policies" }).click();
  await page.getByRole("heading", { name: "No SLA policies yet" }).waitFor();
  check(await page.getByText(/issues have no SLA targets/).count() === 1, "empty state says what no policy means");
  await axeCheck(page, "SLA policies empty (light)");

  // A catch-all Default, created in the UI.
  await page.getByRole("link", { name: "New policy" }).click();
  await page.getByRole("heading", { name: "New policy", level: 2 }).waitFor();
  check(page.url().includes("policy=new"), "the editor is in the URL");
  check(await page.getByRole("group", { name: "First response: counts during" }).getByRole("checkbox", { name: "Around the clock" }).isChecked(), "the only schedule is preselected");
  await page.getByRole("textbox", { name: "Name" }).fill("Default");
  await page.getByRole("button", { name: "Create policy" }).click();
  const list = page.getByRole("list", { name: "Policies in evaluation order" });
  await list.waitFor();
  const names = async () => (await list.locator(":scope > li h3").allInnerTexts());
  check(JSON.stringify(await names()) === '["Default"]', "Default is listed");
  check(await list.getByText("First response 4 h · Resolution 48 h · Around the clock").count() === 1, "targets summarised with their schedule");

  // Urgent: conditions, a 30-minute target, placed first, previewed before saving.
  await page.getByRole("link", { name: "New policy" }).click();
  await page.getByRole("heading", { name: "New policy", level: 2 }).waitFor();
  await page.getByRole("textbox", { name: "Name" }).fill("Urgent");
  await page.getByRole("checkbox", { name: "Urgent" }).check();
  await page.getByRole("spinbutton", { name: "First response target" }).fill("30");
  await page.getByRole("combobox", { name: "First response unit" }).selectOption("minutes");
  await page.getByRole("combobox", { name: /Position/ }).selectOption({ label: "1st — checked first" });
  const panel = page.getByRole("complementary", { name: "Preview on recent issues" });
  await panel.getByRole("button", { name: "Run preview" }).click();
  const summary = panel.getByTestId("preview-summary");
  await summary.waitFor();
  const sentence = await summary.innerText();
  check(sentence.startsWith("Of the latest 2 issues, this policy would apply to 1.") && sentence.includes("1 still running"), `preview summary from the server (${sentence})`);
  const taken = panel.getByRole("list", { name: "Issues this policy would take" });
  check(await taken.getByRole("link", { name: urgent.key }).count() === 1, "the urgent issue would be taken");
  check(await taken.getByText(/First response: Met/).count() === 1, "its real reply met the 30-minute first response");
  check(await taken.getByText("Resolution: Paused").count() === 1, "resolution paused: the reply left it waiting on the customer");
  await panel.getByText(/1 other issue: 1 to another policy/).click();
  check(await panel.getByText("→ Default").count() === 1 && await panel.getByRole("link", { name: normal.key }).count() === 1, "the normal issue goes to Default");
  await page.getByRole("spinbutton", { name: /Warn when/ }).fill("75");
  check(await panel.getByText(/The policy changed since this preview/).count() === 1, "editing marks the preview stale");
  await axeCheck(page, "policy editor with preview (light)");
  await page.screenshot({ path: path.join(shots, "sla-policy-editor.png"), fullPage: true });
  await page.getByRole("button", { name: "Create policy" }).click();
  await list.waitFor();
  await page.waitForFunction(() => document.querySelectorAll("ol[aria-label='Policies in evaluation order'] > li").length === 2);
  check(JSON.stringify(await names()) === '["Urgent","Default"]', "Urgent was placed first");
  const stored = (await call("GET", "/v1/sla/policies")).body.data;
  check(stored.map((p) => p.name).join() === "Urgent,Default" && stored[0].warn_percent === 75 && stored[0].targets.first_response.minutes === 30
    && JSON.stringify(stored[0].conditions) === '{"priority":["urgent"]}' && stored[0].targets.first_response.schedule_ids[0] === always.id, "the server stored exactly what was entered, in that order");
  const fresh = (await call("POST", "/v1/issues", { title: "Payments failing", priority: "urgent" })).body;
  check(fresh.sla.find((t) => t.metric === "first_response")?.target_minutes === 30, "a new urgent issue really gets Urgent's 30-minute first response");
  const plain = (await call("POST", "/v1/issues", { title: "Question" })).body;
  check(plain.sla.find((t) => t.metric === "first_response")?.target_minutes === 240, "a normal issue gets Default's 4 hours");
  await axeCheck(page, "SLA policies list (light)");
  await page.screenshot({ path: path.join(shots, "sla-policy-list.png") });

  // Drag Default above Urgent: stored, and Urgent is now shadowed by the catch-all.
  const rowOf = (name) => list.locator(":scope > li").filter({ has: page.getByRole("heading", { name, exact: true }) });
  await rowOf("Default").dragTo(rowOf("Urgent"));
  await page.getByText("Default moved to position 1.").waitFor();
  check((await call("GET", "/v1/sla/policies")).body.data.map((p) => p.name).join() === "Default,Urgent", "drag and drop reorders on the server");
  check(await rowOf("Urgent").getByText(/Never applies: “Default” above it matches every issue/).count() === 1, "a policy below a catch-all is flagged");
  await rowOf("Default").getByRole("button", { name: "Move down Default" }).click();
  await page.getByText("Default moved to position 2.").waitFor();
  check((await call("GET", "/v1/sla/policies")).body.data.map((p) => p.name).join() === "Urgent,Default", "Move down (keyboard reachable) restores the order");
  check(await page.getByText(/Never applies/).count() === 0, "no warning once the catch-all is last");

  await rowOf("Urgent").getByRole("button", { name: "Disable Urgent" }).click();
  await rowOf("Urgent").getByText("Disabled", { exact: true }).waitFor();
  check((await call("GET", "/v1/sla/policies")).body.data[0].enabled === false, "disable is stored");
  await rowOf("Urgent").getByRole("button", { name: "Enable Urgent" }).click();
  await rowOf("Urgent").getByText("Enabled", { exact: true }).waitFor();

  await page.getByRole("button", { name: "Switch to dark mode" }).click();
  await axeCheck(page, "SLA policies list (dark)");
  await rowOf("Urgent").getByRole("link", { name: "Edit Urgent" }).click();
  await page.getByRole("heading", { name: "Edit Urgent" }).waitFor();
  check(await page.getByRole("button", { name: "Save policy" }).isDisabled(), "nothing to save before a change");
  await page.getByRole("button", { name: "Run preview" }).click();
  await panel.getByTestId("preview-summary").waitFor();
  check((await panel.getByTestId("preview-summary").innerText()).includes("this policy would apply to 2"), "editing: the preview counts the new urgent issue too");
  await axeCheck(page, "policy editor (dark)");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  check(await noOverflow(page), "editor fits a 390 px phone");
  await axeCheck(page, "policy editor (phone, dark)");
  await page.screenshot({ path: path.join(shots, "sla-policy-editor-phone.png"), fullPage: true });
  await page.getByRole("button", { name: "Cancel" }).click();
  await list.waitFor();
  check(await noOverflow(page), "list fits a 390 px phone");

  await rowOf("Urgent").getByRole("button", { name: "Archive Urgent" }).click();
  await rowOf("Urgent").getByRole("button", { name: "Archive policy" }).click();
  await page.waitForFunction(() => document.querySelectorAll("ol[aria-label='Policies in evaluation order'] > li").length === 1);
  check((await call("GET", "/v1/sla/policies")).body.data.map((p) => p.name).join() === "Default", "archived policy leaves the list");
  const audit = (await call("GET", "/v1/audit-log?limit=50")).body.data.map((e) => e.action);
  check(["sla.policy_created", "sla.policies_reordered", "sla.policy_updated", "sla.policy_archived"].every((a) => audit.includes(a)), "every change is in the audit log");

  await browser.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
