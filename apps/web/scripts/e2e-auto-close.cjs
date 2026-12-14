// Real-browser check of the built-in auto-close (T-404b, FR-6 MVP, ADR-050) against the REAL server + worker + Postgres.
// Two phases, with a server restart in between (the worker runs auto-close at start, then every 10 minutes):
//   node scripts/e2e-auto-close.cjs <server-log> <shots> prepare   # sign up, resolve two issues, age one resolution by 8 days (SQL as owner)
//   …restart the server (--role=all)…
//   node scripts/e2e-auto-close.cjs <server-log> <shots> verify    # the aged issue is Closed, the timeline says why; the other stays Resolved
// DATABASE_OWNER_URL (default the local dev DB) is used only to move resolved_at into the past.
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { chromium, BASE, createRun } = require("./e2e-lib.cjs");
const [logPath, shots, phase] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);
const OWNER_URL = process.env.DATABASE_OWNER_URL || "postgres://tickzy_owner:tickzy@localhost:5432/tickzy_dev";
const stateFile = path.join(shots, "auto-close-state.json");
const authFile = path.join(shots, "auto-close-auth.json");

const api = (page, ws, method, url, body) => page.evaluate(async ([m, u, b, w]) => {
  const r = await fetch(u, { method: m, headers: { "content-type": "application/json", "tickzy-workspace": w }, body: b ? JSON.stringify(b) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
}, [method, url, body, ws]);

(async () => {
  const browser = await chromium.launch();
  if (phase === "prepare") {
    const stamp = Date.now().toString(36);
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await signUpWithWorkspace(page, `ac-${stamp}@example.com`, "Close Co", `ac-${stamp}`);
    const ws = await page.evaluate(() => localStorage.getItem("tickzy.workspace"));
    const old = (await api(page, ws, "POST", "/v1/issues", { title: "Export fixed last week" })).body;
    const recent = (await api(page, ws, "POST", "/v1/issues", { title: "Export fixed today" })).body;
    for (const i of [old, recent]) check((await api(page, ws, "PATCH", `/v1/issues/${i.key}`, { status: "resolved" })).status === 200, `${i.key} resolved`);
    execFileSync("psql", [OWNER_URL, "-v", "ON_ERROR_STOP=1", "-qc", `UPDATE issues SET resolved_at = now() - interval '8 days' WHERE id = '${old.id.replace(/[^a-z0-9_]/gi, "")}'`]);
    check(true, `${old.key} resolution moved 8 days into the past`);
    await ctx.storageState({ path: authFile });
    fs.writeFileSync(stateFile, JSON.stringify({ ws, old: old.key, recent: recent.key }));
    console.log("Now restart the server, then run this script with 'verify'.");
  } else if (phase === "verify") {
    const { ws, old, recent } = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, storageState: authFile });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/`);
    await page.getByRole("heading", { name: "Overview" }).waitFor({ timeout: 10000 });
    // The worker closes the issue right after start; give it a moment.
    let status;
    for (let i = 0; i < 30; i++) {
      status = (await api(page, ws, "GET", `/v1/issues/${old}`)).body?.status?.category;
      if (status === "closed") break;
      await page.waitForTimeout(500);
    }
    check(status === "closed", `${old} (resolved 8 days ago) was closed by the worker`);
    check((await api(page, ws, "GET", `/v1/issues/${recent}`)).body?.status?.category === "resolved", `${recent} (resolved today) is still resolved`);

    await page.goto(`${BASE}/inbox?issue=${old}`);
    await page.getByText("Status → Closed · automatically, because it stayed resolved for 7 days").waitFor({ timeout: 10000 });
    check(true, "timeline says the issue closed automatically and why");
    check(await page.waitForFunction(() => document.querySelector('[aria-label="Issue details"] select')?.value === "closed", null, { timeout: 10000 }).then(() => true, () => false), "issue details show Closed");
    await axeCheck(page, "auto-closed issue (light, 1440)");
    await page.screenshot({ path: path.join(shots, "auto-close-1440.png") });

    await page.goto(`${BASE}/inbox?issue=${recent}`);
    check(await page.waitForFunction(() => document.querySelector('[aria-label="Issue details"] select')?.value === "resolved", null, { timeout: 10000 }).then(() => true, () => false), "the recently resolved issue shows Resolved");
    check(await page.getByText(/stayed resolved for 7 days/).count() === 0, "…with no auto-close on its timeline");

    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, storageState: authFile, colorScheme: "dark" });
    const p2 = await phone.newPage();
    await p2.goto(`${BASE}/`);
    await p2.evaluate(() => { localStorage.setItem("tickzy.theme", "dark"); });
    await p2.goto(`${BASE}/inbox?issue=${old}`);
    await p2.getByText(/automatically, because it stayed resolved for 7 days/).first().waitFor({ timeout: 10000 });
    check(true, "390px dark: timeline sentence shown");
    check(await noOverflow(p2), "390px: no horizontal overflow");
    await axeCheck(p2, "auto-closed issue (dark, 390)");
    await p2.screenshot({ path: path.join(shots, "auto-close-390-dark.png"), fullPage: true });
  } else {
    throw new Error("phase must be 'prepare' or 'verify'");
  }
  await browser.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
