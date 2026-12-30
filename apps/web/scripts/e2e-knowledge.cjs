// Real-browser check of the Knowledge screen (T-504b, ux-spec S8, ADR-063) against the REAL server, worker and Postgres.
// The worker reads a real public website, so this needs internet access (about a minute).
// Usage: node scripts/e2e-knowledge.cjs <server-log> <shots> [site, default https://node-postgres.com/]
// Journey: empty state → refused addresses → add a site, watch it being read without a reload → pages → a site that
// cannot be reached fails with its reason → edit → read again → remove → a viewer is told who can manage.
const path = require("path");
const { chromium, BASE, createRun } = require("./e2e-lib.cjs");
const [logPath, shots, site = "https://node-postgres.com/"] = process.argv.slice(2);
const { check, axeCheck, noOverflow, logSize, waitForLink, signIn, signUpWithWorkspace, finish } = createRun(logPath);

(async () => {
  const browser = await chromium.launch();
  const stamp = Date.now().toString(36);
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  const problems = [];
  page.on("console", (m) => { if (/Content Security Policy/i.test(m.text())) problems.push(m.text()); });
  page.on("pageerror", (e) => problems.push(String(e)));
  await signUpWithWorkspace(page, `kn-${stamp}@example.com`, "Knowledge Co", `kn-${stamp}`);
  const ws = await page.evaluate(() => localStorage.getItem("tickzy.workspace"));
  const call = (method, url, body) => page.evaluate(async ([m, u, b, w]) => {
    const r = await fetch(u, { method: m, headers: { "content-type": "application/json", "tickzy-workspace": w }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [method, url, body, ws]);
  // Ends as soon as the run does, whichever way.
  const ends = async (status, timeout = 60000) => { await status.filter({ hasText: /Up to date|Could not be read/ }).waitFor({ timeout }); return status.innerText(); };
  const shot = (name) => page.screenshot({ path: path.join(shots, `knowledge-${name}.png`), fullPage: true });

  await page.getByRole("link", { name: "Knowledge" }).click();
  await page.getByRole("heading", { name: "No websites yet" }).waitFor();
  await axeCheck(page, "empty (light)");

  const open = async () => { await page.getByRole("button", { name: "Add website" }).click(); return page.getByRole("dialog", { name: "Add website" }); };
  let dialog = await open();
  check(await dialog.getByLabel("Address").evaluate((e) => e === document.activeElement), "the dialog starts in the address field");
  for (const [bad, why] of [["http://docs.example.com", /must start with https/], ["localhost:3000", /address of a public website/], ["not a url", /full address/]]) {
    await dialog.getByLabel("Address").fill(bad);
    await page.keyboard.press("Enter");
    check(await dialog.getByRole("alert").filter({ hasText: why }).waitFor({ timeout: 5000 }).then(() => true, () => false), `refused with a reason: ${bad}`);
  }
  await axeCheck(page, "dialog with an error (light)");
  await shot("dialog");
  await dialog.getByLabel("Address").fill(site.replace("https://", ""));
  await dialog.getByLabel("Name (optional)").fill("Product docs");
  await dialog.getByRole("button", { name: "Add website" }).click();
  await dialog.waitFor({ state: "detached" });
  const row = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "Product docs" }) });
  const status = row.getByRole("status");
  check(/Waiting to start|Reading/.test(await status.innerText()), `being read at once (${await status.innerText()})`);
  check(await row.getByRole("button", { name: "Read again Product docs" }).isDisabled(), "cannot be started twice");
  check(await ends(status) === "Up to date", "the site was read");
  const source = (await call("GET", "/v1/knowledge/sources")).body.data[0];
  check(source.documents > 1 && (await row.locator("dd").first().innerText()) === String(source.documents), `finished without a reload: ${source.documents} pages, the same number as the API`);

  await row.getByRole("link", { name: "Show pages Product docs" }).click();
  const pages = page.getByRole("list", { name: "Pages of Product docs" });
  await pages.waitFor();
  check(new URL(page.url()).searchParams.get("source") === source.id, "the open website is in the address bar");
  check(await pages.getByRole("listitem").count() === source.documents, "every page is listed");
  await page.reload();
  await pages.waitFor();
  check(true, "and still open after a reload");
  await axeCheck(page, "pages (light)");
  await shot("light");

  // A name that never resolves (RFC 2606). Refusing internal addresses is covered by knowledge.test.ts.
  dialog = await open();
  await dialog.getByLabel("Address").fill("https://docs.invalid/");
  await dialog.getByRole("radio", { name: /Team only/ }).check();
  await dialog.getByRole("button", { name: "Add website" }).click();
  const bad = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "docs.invalid" }) });
  check(await ends(bad.getByRole("status")) === "Could not be read", "a site that cannot be reached fails");
  const why = (await call("GET", "/v1/knowledge/sources")).body.data.find((s) => s.name === "docs.invalid").error;
  check(await bad.getByText(why.message).isVisible(), `and the reason is shown (${why.code})`);
  check(await bad.getByText("Team only").isVisible(), "its visibility is shown");

  await row.getByRole("button", { name: "Edit Product docs" }).click();
  dialog = page.getByRole("dialog", { name: "Edit Product docs" });
  await dialog.getByLabel("Name").fill("Help centre");
  await dialog.getByRole("radio", { name: /Team only/ }).check();
  await dialog.getByRole("button", { name: "Save" }).click();
  const renamed = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "Help centre" }) });
  await renamed.getByText("Team only").waitFor();
  check((await call("GET", `/v1/knowledge/sources/${source.id}`)).body.visibility === "internal", "renamed and set to team only");

  await renamed.getByRole("button", { name: "Read again Help centre" }).click();
  await renamed.getByRole("status").filter({ hasText: /Waiting|Reading/ }).waitFor();
  check(await ends(renamed.getByRole("status")) === "Up to date", "the second run ended well");
  const again = (await call("GET", `/v1/knowledge/sources/${source.id}`)).body;
  check(again.last_synced_at > source.last_synced_at, "read again");

  await page.getByRole("button", { name: /Switch to dark|dark/i }).first().click();
  await axeCheck(page, "two websites (dark)");
  await shot("dark");
  await page.setViewportSize({ width: 390, height: 844 });
  check(await noOverflow(page), "no horizontal overflow at 390 px");
  await bad.getByRole("button", { name: "Remove docs.invalid" }).click();
  check(await bad.getByRole("button", { name: "Keep it" }).evaluate((e) => e === document.activeElement), "removing asks first, with the focus on Keep it");
  await axeCheck(page, "390 px, confirmation (dark)");
  await shot("390-dark");
  await bad.getByRole("button", { name: "Remove website" }).click();
  await bad.waitFor({ state: "detached" });
  check((await call("GET", "/v1/knowledge/sources")).body.data.length === 1, "removed");

  const email = `vi-${stamp}@example.com`;
  const mark = logSize();
  await call("POST", "/v1/invitations", { email, role: "viewer" });
  const mate = await (await browser.newContext()).newPage();
  await mate.goto(await waitForLink(email, "invite", mark));
  await mate.getByRole("link", { name: "Sign in to accept" }).click();
  await signIn(mate, email);
  await mate.getByRole("button", { name: "Accept and join Knowledge Co" }).click();
  await mate.getByRole("heading", { name: "Overview" }).waitFor({ timeout: 10000 });
  await mate.goto(`${BASE}/knowledge`);
  check(await mate.getByText("Only admins and agents can manage knowledge.").waitFor({ timeout: 5000 }).then(() => true, () => false), "a viewer is told who can manage it");
  check(problems.length === 0, `no CSP violations or script errors ${problems.join(" | ")}`);
  await browser.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
