// Real-browser check of onboarding step 5 — business hours + default SLA template (T-403b-2, UX S11, FR-5.1/5.2)
// against the REAL server + Postgres.
// Usage: node scripts/e2e-sla-setup.cjs <server-log> <shots>
// Journey: new workspace → Overview checklist step 5 links to /setup?step=sla → template (Mon–Fri 09–17 in the admin's
// zone, 4 h / 24 h) with a live preview of the template's own targets → edits (London, no Friday, 2 h) follow in the
// preview → an invalid target blocks creating with a plain-words reason → create → the server stored one schedule and
// one catch-all policy counting in it → the step and the Overview checklist say Done → a new issue's first-response
// deadline equals what the preview promised → revisiting the step shows the policy, never the template again.
// Light/dark/phone, axe.
const path = require("path");
const { chromium, BASE, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);

const LONDON = "Europe/London";
const inLondon = (ms) => new Intl.DateTimeFormat("en-GB", { timeZone: LONDON, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);

(async () => {
  const browser = await chromium.launch();
  const stamp = Date.now().toString(36);
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, timezoneId: "America/New_York" })).newPage();
  await signUpWithWorkspace(page, `slasetup-${stamp}@example.com`, "Template Co", `slasetup-${stamp}`);
  const ws = await page.evaluate(() => localStorage.getItem("tickzy.workspace"));
  const call = (method, url, body) => page.evaluate(async ([m, u, b, w]) => {
    const r = await fetch(u, { method: m, headers: { "content-type": "application/json", "tickzy-workspace": w }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [method, url, body, ws]);

  // Overview checklist: step 5 is real now (no "Available in M4"), not done, and links to its setup step.
  const checklist = page.getByRole("region", { name: "Set up your workspace" });
  await checklist.waitFor();
  check(await checklist.getByText(/Available in/).count() === 0, "the Overview checklist no longer says 'Available in M4'");
  const stepLink = checklist.getByRole("link", { name: "Set business hours and SLAs →" });
  check(await stepLink.count() === 1, "step 5 is not done and links to setup");
  await stepLink.click();
  await page.getByRole("heading", { name: "Business hours and a default SLA" }).waitFor();
  check(page.url().includes("/setup?step=sla"), "step 5 is in the URL");

  // Template defaults.
  check(await page.getByRole("combobox", { name: "Time zone" }).inputValue() === "America/New_York", "time zone defaults to the admin's own");
  check(await page.getByRole("checkbox", { name: "Monday" }).isChecked() && await page.getByRole("checkbox", { name: "Friday" }).isChecked()
    && !(await page.getByRole("checkbox", { name: "Saturday" }).isChecked()), "template: Monday–Friday open, weekend closed");
  check(await page.getByLabel("Opens").inputValue() === "09:00" && await page.getByLabel("Closes").inputValue() === "17:00", "template hours 09:00–17:00");
  check(await page.getByLabel("First response within").inputValue() === "4" && await page.getByLabel("Resolution within").inputValue() === "24", "template targets 4 h / 24 h");
  const preview = page.getByRole("complementary", { name: "Preview" });
  check(await preview.getByText("40 hours open in the next 7 days.").count() === 1, "preview counts 40 open hours a week");
  check(await preview.getByText("First response (4 business hours)").count() === 1 && await preview.getByText("Resolution (24 business hours)").count() === 1, "preview shows the template's own targets");
  await axeCheck(page, "SLA template (light)");
  await page.screenshot({ path: path.join(shots, "sla-setup-template.png"), fullPage: true });

  // Edits follow in the preview.
  await page.getByRole("combobox", { name: "Time zone" }).selectOption(LONDON);
  await page.getByRole("checkbox", { name: "Friday" }).uncheck();
  await page.getByLabel("First response within").fill("2");
  check(await preview.getByText("32 hours open in the next 7 days.").count() === 1, "preview follows the edits (Friday closed)");
  check(await preview.getByText("First response (2 business hours)").count() === 1, "preview follows the new target");

  // Invalid target → plain-words reason, nothing created.
  await page.getByLabel("Resolution within").fill("abc");
  await page.getByRole("button", { name: "Create business hours and SLA" }).click();
  const alert = page.getByRole("alert");
  await alert.waitFor();
  check((await alert.innerText()).includes("Resolution: enter a number."), "an invalid target is explained in plain words");
  check((await call("GET", "/v1/business-schedules")).body.data.length === 0, "nothing was created while invalid");
  await page.getByLabel("Resolution within").fill("24");

  const closedNow = (await preview.getByText("Closed now").count()) === 1;
  const promised = (await preview.locator("dt", { hasText: "First response (2 business hours)" }).locator("xpath=following-sibling::dd[1]").innerText()).split("\n")[0];
  await page.getByRole("button", { name: "Create business hours and SLA" }).click();
  await page.getByText(/Created Support hours and the Standard policy/).waitFor();
  check(true, "created in one go, with a confirmation");
  const steps = page.getByRole("navigation", { name: "Setup steps" });
  await steps.getByRole("link").nth(3).getByText("Done").waitFor();
  check(true, "the setup step shows Done");
  check(await page.getByRole("list", { name: "SLA policies" }).getByText("First response 2 h · Resolution 24 h · Support hours").count() === 1, "the step now shows the stored policy");

  const schedules = (await call("GET", "/v1/business-schedules")).body.data;
  const policies = (await call("GET", "/v1/sla/policies")).body.data;
  const s = schedules[0];
  check(schedules.length === 1 && s.name === "Support hours" && s.timezone === LONDON && s.weekly.fri.length === 0
    && JSON.stringify(s.weekly.mon) === JSON.stringify([{ start: "09:00", end: "17:00" }]) && s.weekly.sat.length === 0, "the server stored exactly the schedule entered");
  const p = policies[0];
  check(policies.length === 1 && p.name === "Standard" && p.enabled && JSON.stringify(p.conditions) === "{}"
    && p.targets.first_response.minutes === 120 && p.targets.resolution.minutes === 1440
    && p.targets.first_response.schedule_ids[0] === s.id && p.targets.resolution.schedule_ids[0] === s.id
    && JSON.stringify(p.pause_resolution_in) === JSON.stringify(["waiting_on_customer"]) && p.warn_percent === 80, "one catch-all policy counting in that schedule");
  const audit = (await call("GET", "/v1/audit-log?limit=20")).body;
  const actions = (audit?.data ?? []).map((e) => e.action);
  check(actions.some((a) => a.startsWith("sla.schedule")) && actions.some((a) => a.startsWith("sla.policy")), `both changes are audited (${actions.filter((a) => a.startsWith("sla.")).join(", ")})`);

  // Overview checklist (still no issues) now marks step 5 done.
  await page.goto(`${BASE}/`);
  const item = page.getByRole("region", { name: "Set up your workspace" }).getByRole("listitem").filter({ hasText: "Set business hours and SLAs" });
  await item.getByText("Done").waitFor();
  check(await item.getByRole("link").count() === 0, "Overview checklist: step 5 Done, no link");

  // A real issue gets the template's deadline — the one the preview promised.
  const issue = (await call("POST", "/v1/issues", { title: "Cannot export" })).body;
  const fr = issue.sla?.find((t) => t.metric === "first_response");
  check(!!fr, "a new issue gets the template's first-response timer");
  if (fr && closedNow) check(inLondon(Date.parse(fr.due_at)) === promised, `server deadline matches the preview (${inLondon(Date.parse(fr.due_at))} vs ${promised})`);
  else if (fr) check(Math.abs(Date.parse(fr.due_at) - Date.now() - 2 * 3600_000) < 5 * 60_000, "open now: due in 2 hours");

  // Revisiting the step: the policy, never the template (no second catch-all).
  await page.goto(`${BASE}/setup?step=sla`);
  await page.getByRole("heading", { name: "Business hours and SLAs" }).waitFor();
  check(await page.getByRole("button", { name: "Create business hours and SLA" }).count() === 0, "revisiting shows the policy, not the template");
  check(await page.getByRole("link", { name: "SLA policies" }).last().getAttribute("href") === "/settings/sla-policies", "links to Settings › SLA policies");
  await axeCheck(page, "SLA step done (light)");

  // A second workspace's template in dark mode and on a phone.
  await page.getByRole("button", { name: "Switch to dark mode" }).click();
  await axeCheck(page, "SLA step done (dark)");
  await page.setViewportSize({ width: 390, height: 844 });
  check(await noOverflow(page), "done state fits a 390 px phone");
  const page2 = await (await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: "dark" })).newPage();
  await signUpWithWorkspace(page2, `slasetup2-${stamp}@example.com`, "Phone Co", `slasetup2-${stamp}`);
  await page2.goto(`${BASE}/setup?step=sla`);
  await page2.getByRole("heading", { name: "Business hours and a default SLA" }).waitFor();
  check(await noOverflow(page2), "template fits a 390 px phone");
  await axeCheck(page2, "SLA template (phone, dark)");
  await page2.screenshot({ path: path.join(shots, "sla-setup-phone-dark.png"), fullPage: true });
  await page2.getByRole("button", { name: "Create business hours and SLA" }).click();
  await page2.getByText(/Created Support hours and the Standard policy/).waitFor();
  check(true, "phone: created with the defaults");
  await page2.screenshot({ path: path.join(shots, "sla-setup-done-phone.png"), fullPage: true });

  await browser.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
