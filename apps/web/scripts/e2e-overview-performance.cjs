// Real-browser check of Overview › Performance (T-406) against the REAL server + worker (`/v1/analytics/overview`,
// rollups recomputed by the worker within about a minute). Usage: node scripts/e2e-overview-performance.cjs <server-log> <shots>
const path = require("path");
const fs = require("fs");
const { chromium, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);

(async () => {
  const browser = await chromium.launch();
  const stamp = Date.now().toString(36);
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const csp = [];
  page.on("console", (m) => { if (/Content Security Policy|Refused to/i.test(m.text())) csp.push(m.text()); });
  await signUpWithWorkspace(page, `perf-${stamp}@example.com`, "Harbor Support", `perf-${stamp}`);

  const perf = page.getByRole("region", { name: "Performance", exact: true });
  const kpis = perf.getByRole("region", { name: "Performance numbers" });
  await kpis.waitFor({ timeout: 15000 });
  check(/Open issues[\s\S]*?\b0\s*right now/.test(await kpis.innerText()), "empty workspace: 0 open issues");
  check(/Median first response[\s\S]*—/.test(await kpis.innerText()), "empty workspace: first response is a dash, not 0");
  check(await perf.getByText("No issues created in this range.").isVisible(), "empty workspace: empty volume chart says so");
  check(/AI resolution rate[\s\S]*Not available yet/.test(await kpis.innerText()), "AI resolution rate: not available yet (no fake number)");

  const ws = await page.evaluate(() => localStorage.getItem("tickzy.workspace"));
  const call = (method, url, body) => page.evaluate(async ([m, u, b, w]) => {
    const r = await fetch(u, { method: m, headers: { "content-type": "application/json", "tickzy-workspace": w }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: r.status === 204 ? null : await r.json() };
  }, [method, url, body, ws]);
  const keys = [];
  for (const t of ["Webhook retries pile up", "SSO login loop on Safari", "Invoice shows old VAT number"]) keys.push((await call("POST", "/v1/issues", { title: t })).body.key);
  check((await call("POST", `/v1/issues/${keys[0]}/messages`, { body: "Looking into it", visibility: "public" })).status === 201, "a team reply (first response)");
  check((await call("PATCH", `/v1/issues/${keys[2]}`, { status: "resolved" })).status === 200, "one issue resolved");

  // The worker recomputes dirty days within about a minute; the page refetches while days are pending.
  await page.reload();
  const volume = perf.getByRole("region", { name: "Volume by channel" });
  await volume.getByText(/^3 created · 1 resolved/).waitFor({ timeout: 120000 });
  check(true, "worker rollup reached the dashboard: 3 created · 1 resolved");
  const text = await kpis.innerText();
  check(/Open issues[\s\S]*?\b2\s*right now/.test(text), "open issues = 2 (live)");
  check(/How median first response is measured\n(?!—)\S+/.test(text) && /1 answered/.test(text), "median first response measured (1 answered)");
  check(/Updated/.test(await perf.innerText()), "freshness: Updated …");
  check(/Web\s*3/.test(await volume.getByRole("list", { name: "Channels" }).innerText()), "legend: Web 3");
  check((await volume.locator('rect[data-channel="ui"]').count()) === 1, "one stacked bar segment for today");
  await axeCheck(page, "performance 1440 light");
  check(await noOverflow(page), "1440px: no horizontal overflow");
  await perf.screenshot({ path: path.join(shots, "overview-performance-1440.png") });

  await kpis.getByRole("button", { name: "How sla compliance is measured" }).click();
  check(await kpis.getByText(/met ÷ \(met \+ missed\)/).isVisible(), "definition opens on request");

  const [download] = await Promise.all([page.waitForEvent("download"), perf.getByRole("button", { name: "Export CSV" }).click()]);
  const file = path.join(shots, download.suggestedFilename());
  await download.saveAs(file);
  const csv = fs.readFileSync(file, "utf8").split("\r\n");
  const today = new Date().toISOString().slice(0, 10);
  check(/^tickzy-overview-\d{4}-\d{2}-\d{2}-to-\d{4}-\d{2}-\d{2}\.csv$/.test(download.suggestedFilename()), `download name ${download.suggestedFilename()}`);
  check(csv[0].startsWith("day,created,created_slack") && csv.length === 32, "CSV: header + 30 days");
  check(csv.some((r) => r.startsWith(`${today},3,`)), "CSV: today has 3 created");

  await perf.getByRole("group", { name: "Date range" }).getByRole("button", { name: "90 days" }).click();
  await volume.getByText(/· weekly/).waitFor();
  check(true, "90 days: weekly bars");
  await perf.getByLabel("Channel", { exact: true }).selectOption("email");
  await perf.getByText("No issues created in this range.").waitFor();
  check(/Open issues[\s\S]*?\b0\s*right now/.test(await kpis.innerText()), "channel filter Email: 0 open, empty chart");
  await perf.getByLabel("Channel", { exact: true }).selectOption("");
  await volume.getByText(/^3 created/).waitFor();

  await page.emulateMedia({ colorScheme: "dark" });
  await axeCheck(page, "performance dark (incl. contrast)");
  await page.emulateMedia({ colorScheme: "light" });

  await page.setViewportSize({ width: 390, height: 900 });
  await page.waitForTimeout(300);
  check(await noOverflow(page), "390px: no horizontal overflow");
  await axeCheck(page, "performance 390");
  await perf.screenshot({ path: path.join(shots, "overview-performance-390.png") });
  check(csp.length === 0, `no CSP violations ${csp.length ? JSON.stringify(csp.slice(0, 3)) : ""}`);
  await browser.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
