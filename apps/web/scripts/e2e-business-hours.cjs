// Real-browser check of Settings › Business hours (T-403a, FR-5.1) against the REAL server + Postgres.
// Usage: node scripts/e2e-business-hours.cjs <server-log> <shots>
// Journey: empty state → New schedule (template Mon–Fri 09–17, time zone London, Saturday morning, a holiday) with a
// live preview → an invalid closing time blocks saving with a plain-words reason → create → the list summarises it and
// the API stored exactly that → an SLA policy uses it: the server's first-response deadline equals what the preview
// promised → adding that day as a holiday in the editor moves the running deadline → archiving is refused while the
// policy uses it → after the policy is archived, archiving works. Light/dark/phone, axe.
const path = require("path");
const { chromium, BASE, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);

const LONDON = "Europe/London";
const inLondon = (ms) => new Intl.DateTimeFormat("en-GB", { timeZone: LONDON, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);
const londonDate = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: LONDON, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);

(async () => {
  const browser = await chromium.launch();
  const stamp = Date.now().toString(36);
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, timezoneId: "America/New_York" })).newPage();
  await signUpWithWorkspace(page, `hours-${stamp}@example.com`, "Hours Co", `hours-${stamp}`);
  const ws = await page.evaluate(() => localStorage.getItem("tickzy.workspace"));
  const call = (method, url, body) => page.evaluate(async ([m, u, b, w]) => {
    const r = await fetch(u, { method: m, headers: { "content-type": "application/json", "tickzy-workspace": w }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [method, url, body, ws]);

  await page.goto(`${BASE}/settings`);
  await page.getByRole("link", { name: "Business hours" }).click();
  await page.getByRole("heading", { name: "No schedules yet" }).waitFor();
  check(await page.getByText(/every SLA target counts calendar time/).count() === 1, "empty state explains what happens without a schedule");
  await axeCheck(page, "business hours list (light)");

  await page.getByRole("link", { name: "New schedule" }).click();
  await page.getByRole("heading", { name: "New schedule", level: 2 }).waitFor();
  check(page.url().includes("schedule=new"), "the editor is in the URL");
  check(await page.getByRole("combobox", { name: /Time zone/ }).inputValue() === "America/New_York", "time zone defaults to the admin's own");
  await page.getByRole("combobox", { name: /Time zone/ }).selectOption(LONDON);
  check(await page.getByRole("checkbox", { name: "Monday" }).isChecked() && !(await page.getByRole("checkbox", { name: "Sunday" }).isChecked()), "template: Monday–Friday open, weekend closed");
  const preview = page.getByRole("complementary", { name: "Preview" });
  check(await preview.getByText("40 hours open in the next 7 days.").count() === 1, "preview counts 40 open hours a week");
  check(await preview.getByText(/your time$/).count() === 4, "example deadlines also shown in the admin's own time zone");

  await page.getByLabel("Monday closes").fill("08:00");
  check(await preview.getByText("The preview appears once the hours are valid.").count() === 1, "invalid hours: the preview waits");
  await page.getByRole("button", { name: "Create schedule" }).click();
  const alert = page.getByRole("alert");
  await alert.waitFor();
  const alertText = await alert.innerText();
  check(alertText.includes("Give the schedule a name.") && alertText.includes("Monday, hours 1: start must be before end"), "saving lists the problems in plain words");
  await page.getByLabel("Monday closes").fill("17:00");
  await page.getByRole("textbox", { name: "Name" }).fill("London support");
  await page.getByRole("checkbox", { name: "Saturday" }).check();
  await page.getByLabel("Saturday closes").fill("13:00");
  await page.getByRole("button", { name: "Add a date" }).click();
  // Next 1 January that is not within the seven days of the preview.
  const year = new Date(Date.now() + 9 * 86_400_000).getUTCFullYear() + 1, holiday = `${year}-01-01`;
  await page.getByLabel("Date", { exact: true }).fill(holiday);
  await page.getByRole("textbox", { name: "Name (optional)" }).fill("New Year's Day");
  check(await preview.getByText("44 hours open in the next 7 days.").count() === 1, "preview follows the edits (Saturday morning added)");
  await axeCheck(page, "schedule editor (light)");
  await page.screenshot({ path: path.join(shots, "business-hours-editor.png"), fullPage: true });
  await page.getByRole("button", { name: "Create schedule" }).click();

  const row = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "London support" }) });
  await row.waitFor();
  check(await row.getByText("Mon–Fri 09:00–17:00 · Sat 09:00–13:00 · Sun closed").count() === 1, "the list summarises the week");
  check(await row.getByText("1 holiday or special day").count() === 1, "the list counts the holiday");
  const schedule = (await call("GET", "/v1/business-schedules")).body.data[0];
  check(schedule.timezone === LONDON && schedule.weekly.sat[0].end === "13:00" && schedule.weekly.sun.length === 0
    && JSON.stringify(schedule.overrides) === JSON.stringify([{ date: holiday, name: "New Year's Day", hours: [] }]), "the server stored exactly what was entered");
  await page.screenshot({ path: path.join(shots, "business-hours-list.png") });

  // The preview's promise vs. the server's deadline for a real timer on this schedule.
  check((await call("POST", "/v1/sla/policies", { name: "Office hours", targets: { first_response: { minutes: 60, schedule_ids: [schedule.id] } } })).status === 201, "a policy uses the schedule");
  await row.getByRole("link", { name: "Edit London support" }).click();
  await page.getByRole("heading", { name: "Edit London support" }).waitFor();
  const closedNow = (await preview.getByText("Closed now").count()) === 1;
  const promised = (await preview.locator("dt", { hasText: /^1 hour$/ }).locator("xpath=following-sibling::dd[1]").innerText()).split("\n")[0];
  const issue = (await call("POST", "/v1/issues", { title: "Export stuck" })).body;
  const due = Date.parse(issue.sla.find((t) => t.metric === "first_response").due_at);
  if (closedNow) check(inLondon(due) === promised, `server deadline matches the preview (${inLondon(due)} vs ${promised})`);
  else check(due - Date.parse(issue.created_at) >= 60 * 60_000, "open now: the deadline is at least an hour away");

  // Make the deadline's day a holiday in the editor: the running timer's deadline moves.
  const day = londonDate(due);
  await page.getByRole("button", { name: "Add a date" }).click();
  await page.getByLabel("Date", { exact: true }).last().fill(day);
  await page.getByRole("button", { name: "Save schedule" }).click();
  await row.waitFor();
  const after = (await call("GET", `/v1/issues/${issue.id}`)).body;
  const moved = Date.parse(after.sla.find((t) => t.metric === "first_response").due_at);
  check(moved > due && londonDate(moved) !== day, `the running deadline moved off the new holiday (${inLondon(due)} → ${inLondon(moved)})`);

  await row.getByRole("button", { name: "Archive London support" }).click();
  await row.getByRole("button", { name: "Archive schedule" }).click();
  await row.getByRole("alert").waitFor();
  check((await row.getByRole("alert").innerText()).includes('used by "Office hours"'), "archiving a schedule a policy uses is refused, with the reason");

  await page.getByRole("button", { name: "Switch to dark mode" }).click();
  await axeCheck(page, "business hours list (dark)");
  await row.getByRole("link", { name: "Edit London support" }).click();
  await page.getByRole("heading", { name: "Edit London support" }).waitFor();
  await axeCheck(page, "schedule editor (dark)");
  await page.screenshot({ path: path.join(shots, "business-hours-editor-dark.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  check(await noOverflow(page), "editor fits a 390 px phone");
  await axeCheck(page, "schedule editor (phone, dark)");
  await page.screenshot({ path: path.join(shots, "business-hours-editor-phone.png"), fullPage: true });
  await page.getByRole("button", { name: "Cancel" }).click();

  const policy = (await call("GET", "/v1/sla/policies")).body.data[0];
  check((await call("PATCH", `/v1/sla/policies/${policy.id}`, { archived: true })).status === 200, "the policy is archived");
  await row.getByRole("button", { name: "Archive London support" }).click();
  await row.getByRole("button", { name: "Archive schedule" }).click();
  await page.getByRole("heading", { name: "No schedules yet" }).waitFor({ timeout: 10000 });
  check(true, "an unused schedule archives; the list is empty again");
  check(await noOverflow(page), "list fits a 390 px phone");

  await browser.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
