// Real-browser check of onboarding step 5 — business hours + a default SLA template (T-403b-2, UX S11) — against the
// REAL server + Postgres.
// Usage: node scripts/e2e-sla-setup.cjs <server-log> <shots>
// Journey: a new workspace's Overview checklist links step 5 → /setup?step=sla shows the template form (Standard,
// Mon–Fri 09:00–17:00) → Fast → open every day 00:00–00:00 (always open, so outcomes don't depend on the clock) → the
// schedule preview says "Open now" → the policy preview on recent issues first finds no issues; after an issue is
// opened and answered it replays it on the server → problems are listed instead of saving → save: one request stores
// the schedule and a catch-all policy using it → step 5 shows "SLAs are on" and is Done → a new issue gets the 1-hour
// first response → a second workspace set up through the API shows step 5 Done on its Overview. Light/dark/phone, axe.
const path = require("path");
const { chromium, BASE, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);

(async () => {
  const browser = await chromium.launch();
  const stamp = Date.now().toString(36);
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, timezoneId: "Europe/London" })).newPage();
  await signUpWithWorkspace(page, `slasetup-${stamp}@example.com`, "Setup Co", `slasetup-${stamp}`);
  const ws = await page.evaluate(() => localStorage.getItem("tickzy.workspace"));
  const call = (method, url, body, w = ws) => page.evaluate(async ([m, u, b, x]) => {
    const r = await fetch(u, { method: m, headers: { "content-type": "application/json", "tickzy-workspace": x }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [method, url, body, w]);

  // Overview: the checklist's fifth step now links to setup (it said "Available in M4" before).
  const checklist = page.getByRole("region", { name: "Set up your workspace" });
  await checklist.waitFor();
  const link = checklist.getByRole("link", { name: "Set business hours and SLAs →" });
  check(await link.getAttribute("href") === "/setup?step=sla", "the Overview checklist links step 5");
  check(await checklist.getByText("Available in M4").count() === 0, "no 'Available in M4' placeholder any more");
  await link.click();
  await page.getByRole("heading", { name: "Business hours and SLAs" }).waitFor();
  const steps = page.getByRole("navigation", { name: "Setup steps" });
  check((await steps.locator("[aria-current=page]").innerText()).includes("Set business hours and SLAs"), "step 5 is the current step");
  check(await page.getByRole("radio", { name: "Standard" }).isChecked(), "the Standard template is preselected");
  check(await page.getByRole("combobox", { name: "Time zone" }).inputValue() === "Europe/London", "the time zone defaults to the admin's own");
  check(await page.getByRole("checkbox", { name: "Friday" }).isChecked() && !(await page.getByRole("checkbox", { name: "Saturday" }).isChecked()), "Monday to Friday by default");
  check(await page.getByRole("textbox", { name: "First response" }).inputValue() === "4", "Standard: first response 4 hours");
  await axeCheck(page, "SLA setup form (light)");

  // Fast, always open: every day 00:00–00:00 (midnight to midnight).
  await page.getByRole("radio", { name: "Fast" }).check();
  check(await page.getByRole("textbox", { name: "First response" }).inputValue() === "1" && await page.getByRole("textbox", { name: "Resolution" }).inputValue() === "8", "Fast fills 1 h / 8 h");
  for (const day of ["Saturday", "Sunday"]) await page.getByRole("checkbox", { name: day }).check();
  await page.getByLabel("Opens").fill("00:00");
  await page.getByLabel("Closes").fill("00:00");
  const hours = page.getByRole("complementary", { name: "Preview" });
  check(await hours.getByText("Open now").count() === 1, "the schedule preview (shared engine) says open now");
  check(await hours.getByText(/^Closes/).count() === 0, "always open: no closing time (not the two-week horizon)");
  const firstDay = await hours.locator("table tbody tr").first().innerText();
  check(firstDay.includes("00:00–24:00"), `midnight to midnight is a whole day (${firstDay})`);

  const recent = page.getByRole("complementary", { name: "Preview on recent issues" });
  await recent.getByRole("button", { name: "Run preview" }).click();
  await recent.getByText("There are no issues yet to preview on.").waitFor();
  check(true, "with no issues the preview says so");

  // An issue opened and answered: the preview replays it with the template's targets, nothing saved.
  const issue = (await call("POST", "/v1/issues", { title: "Cannot log in" })).body;
  check((await call("POST", `/v1/issues/${issue.id}/messages`, { body: "Resetting your session now.", visibility: "public" })).status === 201, "the team answered the issue");
  await recent.getByRole("button", { name: "Run the preview again" }).click();
  const summary = recent.getByTestId("preview-summary");
  await page.waitForFunction(() => document.querySelector("[data-testid=preview-summary]")?.textContent?.startsWith("Of the latest 1 issue"));
  const sentence = await summary.innerText();
  check(sentence === "Of the latest 1 issue, this policy would apply to 1. 1 still running.", `the server replayed the issue (${sentence})`);
  const taken = recent.getByRole("list", { name: "Issues this policy would take" });
  check(await taken.getByRole("link", { name: issue.key }).count() === 1 && await taken.getByText(/First response: Met/).count() === 1, "its real reply met the 1-hour first response");
  check((await call("GET", "/v1/sla/policies")).body.data.length === 0 && (await call("GET", "/v1/business-schedules")).body.data.length === 0, "the preview stored nothing");
  await page.screenshot({ path: path.join(shots, "sla-setup-form.png"), fullPage: true });

  // Problems are listed instead of saving.
  await page.getByRole("textbox", { name: "Policy name" }).fill("");
  await page.getByRole("button", { name: "Save business hours and SLA" }).click();
  await page.getByRole("alert").getByText("Give the policy a name.").waitFor();
  check((await call("GET", "/v1/sla/policies")).body.data.length === 0, "nothing sent while the form has problems");
  await page.getByRole("textbox", { name: "Policy name" }).fill("Default");

  // Dark + phone before saving (the form is the big screen).
  await page.getByRole("button", { name: "Switch to dark mode" }).click();
  await axeCheck(page, "SLA setup form with previews (dark)");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  check(await noOverflow(page), "the form fits a 390 px phone");
  await axeCheck(page, "SLA setup form (phone, dark)");
  await page.screenshot({ path: path.join(shots, "sla-setup-phone.png"), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });

  await page.getByRole("button", { name: "Save business hours and SLA" }).click();
  await page.getByRole("heading", { name: "SLAs are on" }).waitFor();
  const [policies, schedules] = [(await call("GET", "/v1/sla/policies")).body.data, (await call("GET", "/v1/business-schedules")).body.data];
  const week = schedules[0]?.weekly ?? {};
  check(schedules.length === 1 && schedules[0].name === "Business hours" && schedules[0].timezone === "Europe/London"
    && Object.values(week).every((h) => JSON.stringify(h) === '[{"start":"00:00","end":"24:00"}]'), "the schedule was stored exactly (00:00 closing = 24:00)");
  const p = policies[0];
  check(policies.length === 1 && p.name === "Default" && p.enabled && JSON.stringify(p.conditions) === "{}"
    && p.targets.first_response.minutes === 60 && p.targets.next_response.minutes === 240 && p.targets.resolution.minutes === 480
    && ["first_response", "next_response", "resolution"].every((m) => p.targets[m].schedule_ids[0] === schedules[0].id), "one catch-all policy using the new business hours");
  check(await page.getByRole("list", { name: "SLA policies in use" }).getByText("First response 1 h · Next response 4 h · Resolution 8 h · Business hours").count() === 1, "the step shows what is on");
  await page.waitForFunction(() => [...document.querySelectorAll("nav[aria-label='Setup steps'] li")][3]?.textContent?.includes("Done"));
  check(true, "step 5 is marked Done");
  const fresh = (await call("POST", "/v1/issues", { title: "Billing question" })).body;
  check(fresh.sla.find((t) => t.metric === "first_response")?.target_minutes === 60, "a new issue really gets the 1-hour first response");
  const audit = (await call("GET", "/v1/audit-log?limit=50")).body.data.map((e) => e.action);
  check(audit.includes("sla.schedule_created") && audit.includes("sla.policy_created"), "both creations are audited");
  await axeCheck(page, "SLA step done (dark)");
  await page.screenshot({ path: path.join(shots, "sla-setup-done.png") });

  // A second (empty) workspace set up through the API: its Overview checklist marks step 5 done.
  const second = (await call("POST", "/v1/workspaces", { name: "Second Co", slug: `second-${stamp}`, issue_prefix: "SEC" })).body;
  const always = Object.fromEntries(["mon", "tue", "wed", "thu", "fri"].map((d) => [d, [{ start: "08:00", end: "18:00" }]]));
  const setup = await call("POST", "/v1/sla/setup", {
    schedule: { name: "Office", timezone: "America/New_York", weekly: { ...always, sat: [], sun: [] }, overrides: [] },
    policy: { name: "Standard", targets: { first_response: { minutes: 240, business_hours: true } } },
  }, second.id);
  check(setup.status === 201, "POST /v1/sla/setup works on the real stack");
  const again = await call("POST", "/v1/sla/setup", {
    schedule: { name: "Office 2", timezone: "UTC", weekly: { ...always, sat: [], sun: [] }, overrides: [] },
    policy: { name: "Standard", targets: { first_response: { minutes: 60, business_hours: false } } },
  }, second.id);
  check(again.status === 409 && (await call("GET", "/v1/business-schedules", undefined, second.id)).body.data.length === 1, "a refused policy leaves no stray schedule");
  await page.evaluate((id) => localStorage.setItem("tickzy.workspace", id), second.id);
  await page.goto(`${BASE}/`);
  const list = page.getByRole("region", { name: "Set up your workspace" });
  await list.waitFor();
  const stepFive = list.locator("li").filter({ has: page.getByRole("heading", { name: "Set business hours and SLAs" }) });
  await stepFive.getByText("Done").waitFor();
  check(await list.getByRole("link", { name: "Set business hours and SLAs →" }).count() === 0, "Overview marks step 5 done from the API");
  await axeCheck(page, "Overview checklist (dark)");

  await browser.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
