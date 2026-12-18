// Real-browser check of the Overview attention lists (T-406b, ADR-053) against the REAL server + worker: SLA at risk (the
// Breaching view), Accounts needing attention and Top product areas (`/v1/analytics/attention`).
// Usage: node scripts/e2e-overview-attention.cjs <server-log> <shots>   (~1.5 min: waits for a 1-minute SLA to run out)
const path = require("path");
const { chromium, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signUpWithWorkspace, finish } = createRun(logPath);

(async () => {
  const browser = await chromium.launch();
  const stamp = Date.now().toString(36);
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await ctx.newPage();
  const csp = [];
  page.on("console", (m) => { if (/Content Security Policy|Refused to/i.test(m.text())) csp.push(m.text()); });
  await signUpWithWorkspace(page, `attn-${stamp}@example.com`, "Harbor Support", `attn-${stamp}`);

  const risk = page.getByRole("region", { name: "SLA at risk" });
  const accounts = page.getByRole("region", { name: "Accounts needing attention" });
  const areas = page.getByRole("region", { name: "Top product areas" });
  await risk.getByText("No SLA timer is at risk or breached right now.").waitFor({ timeout: 15000 });
  check(true, "empty workspace: SLA at risk says nothing is at risk");
  await accounts.getByText("No account shows an SLA risk, an urgent issue or a spike in new issues.").waitFor();
  check(true, "empty workspace: no accounts listed");
  await areas.getByText("Nothing to rank: no issues were created in this range.").waitFor();
  check(true, "empty workspace: no product areas");

  const ws = await page.evaluate(() => localStorage.getItem("tickzy.workspace"));
  const call = (method, url, body) => page.evaluate(async ([m, u, b, w]) => {
    const r = await fetch(u, { method: m, headers: { "content-type": "application/json", "tickzy-workspace": w }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: r.status === 204 ? null : await r.json() };
  }, [method, url, body, ws]);
  const acc = {};
  for (const [name, tier] of [["Northwind", "Enterprise"], ["Contoso", null], ["Fabrikam", null]]) {
    const r = await call("POST", "/v1/accounts", { name, ...(tier ? { tier } : {}) });
    check(r.status === 201, `account ${name} created`);
    acc[name] = r.body.id;
  }
  const policy = await call("POST", "/v1/sla/policies", { name: "Urgent", conditions: { priority: ["urgent"] }, targets: { first_response: { minutes: 1 } } });
  check(policy.status === 201, "SLA policy for urgent issues: first response in 1 minute");
  const urgent = (await call("POST", "/v1/issues", { title: "Checkout returns 500 for EU cards", priority: "urgent", account_id: acc.Northwind, product_area: "Billing" })).body;
  await call("POST", "/v1/issues", { title: "Invoice PDF missing logo", priority: "high", account_id: acc.Contoso, product_area: "Billing" });
  for (const t of ["SSO login loop on Safari", "SAML metadata rejected", "SCIM sync stops after 100 users"]) await call("POST", "/v1/issues", { title: t, account_id: acc.Fabrikam, product_area: "SSO" });
  await call("POST", "/v1/issues", { title: "Question about pricing" });

  // Product areas and the spike are live immediately; the urgent issue's first response runs out after a minute.
  await page.reload();
  await areas.getByText("SSO", { exact: true }).waitFor({ timeout: 70000 });
  check(/5 of 6 new issues have a product area/.test(await areas.innerText()), "top product areas: 5 of 6 new issues have one");
  const areaRows = await areas.locator("tbody tr").evaluateAll((rows) => rows.map((r) => [...r.querySelectorAll("th,td")].map((c) => c.textContent.trim())));
  check(JSON.stringify(areaRows) === JSON.stringify([["SSO", "3", "↑ 3 (previous period 0)", "3"], ["Billing", "2", "↑ 2 (previous period 0)", "2"]]), `product area rows ${JSON.stringify(areaRows)}`);

  await risk.getByText("Checkout returns 500 for EU cards").waitFor({ timeout: 100000 });
  check(true, "SLA at risk: the urgent issue appears once its first response is overdue");
  await page.reload();
  await accounts.getByRole("link", { name: "Northwind" }).waitFor({ timeout: 15000 });
  const names = await accounts.locator("ul > li > span > a").allInnerTexts();
  check(JSON.stringify(names) === JSON.stringify(["Northwind", "Fabrikam"]), `accounts ranked: ${JSON.stringify(names)} (Contoso has no signal)`);
  const nw = await accounts.getByRole("list", { name: "Signals for Northwind" }).innerText();
  check(/1 issue with SLA at risk/.test(nw) && /1 urgent open issue/.test(nw), "Northwind: SLA at risk + urgent, in words");
  check(/3 new issues vs 0 before/.test(await accounts.getByRole("list", { name: "Signals for Fabrikam" }).innerText()), "Fabrikam: volume spike in words");
  check(/Enterprise/.test(await accounts.innerText()), "tier shown");
  const riskRow = risk.locator("tbody tr").first();
  const pill = await riskRow.locator("[aria-label^='SLA']").getAttribute("aria-label");
  check(/Northwind/.test(await riskRow.innerText()) && /^SLA (first response overdue by|breached: first response|first response due in \d+m, at risk)/i.test(pill ?? ""), `SLA at risk row: account + SLA pill in words (${pill})`);

  await axeCheck(page, "attention 1440 light");
  check(await noOverflow(page), "1440px: no horizontal overflow");
  await risk.screenshot({ path: path.join(shots, "overview-sla-at-risk-1440.png") });
  await page.locator("div.grid", { has: accounts }).last().screenshot({ path: path.join(shots, "overview-attention-1440.png") });

  await accounts.getByRole("button", { name: "How “Accounts needing attention” is chosen" }).click();
  check(await accounts.getByText(/at least 3 new issues in the range/).isVisible(), "definition opens on request");

  // Channel filter: everything here came in through the web app.
  await page.getByLabel("Channel", { exact: true }).selectOption("email");
  await risk.getByText("No SLA timer is at risk or breached right now.").waitFor();
  await accounts.getByText("No account shows an SLA risk, an urgent issue or a spike in new issues.").waitFor();
  check(true, "channel filter Email: lists follow it");
  await page.getByLabel("Channel", { exact: true }).selectOption("");
  await risk.getByText("Checkout returns 500 for EU cards").waitFor();

  await page.emulateMedia({ colorScheme: "dark" });
  await axeCheck(page, "attention dark (incl. contrast)");
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 390, height: 900 });
  await page.waitForTimeout(300);
  check(await noOverflow(page), "390px: no horizontal overflow");
  await axeCheck(page, "attention 390");
  await risk.screenshot({ path: path.join(shots, "overview-sla-at-risk-390.png") });
  await page.setViewportSize({ width: 1440, height: 1000 });

  // Links: the issue opens in the inbox; View all opens the Breaching view; an account opens its profile.
  await risk.getByRole("link", { name: /Checkout returns 500/ }).click();
  await page.waitForURL(new RegExp(`/inbox\\?issue=${urgent.key}`));
  check(true, `SLA at risk row opens ${urgent.key} in the inbox`);
  await page.goBack();
  await risk.getByRole("link", { name: "View all" }).click();
  await page.waitForURL(/\/inbox\?view=breaching&sort=sla/);
  check(true, "View all opens the Breaching view");
  await page.goBack();
  await accounts.getByRole("link", { name: "Northwind" }).click();
  await page.waitForURL(new RegExp(`/accounts/${acc.Northwind}`));
  check(true, "account row opens the account profile");
  check(csp.length === 0, `no CSP violations ${csp.length ? JSON.stringify(csp.slice(0, 3)) : ""}`);
  await browser.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
