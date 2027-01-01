// Real-browser check of Settings › Data & privacy (T-608, NFR-4, ADR-064) against the REAL server + Postgres.
// Usage: node scripts/e2e-privacy.cjs <server-log> <shots>
// Journey: an admin finds a person → saves their data as a file → erases them (confirmation) → the inbox shows the
// issue without title, text or name → downloads the workspace as a ZIP that unzips and no longer names the person →
// schedules the deletion (typed name) → banner on every screen, email to the admin → keeps the workspace.
// Light/dark/phone, axe, no overflow.
const path = require("path");
const fs = require("fs");
const os = require("os");
const { execFileSync } = require("child_process");
const { chromium, BASE, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, logSize, signUpWithWorkspace, finish } = createRun(logPath);

(async () => {
  const browser = await chromium.launch();
  const stamp = Date.now().toString(36);
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const admin = `pv-${stamp}@example.com`;
  await signUpWithWorkspace(page, admin, "Privacy Co", `pv-${stamp}`);
  const ws = await page.evaluate(() => localStorage.getItem("tickzy.workspace"));
  const call = (method, url, body) => page.evaluate(async ([m, u, b, w]) => {
    const r = await fetch(u, { method: m, headers: { ...(b ? { "content-type": "application/json" } : {}), "tickzy-workspace": w }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [method, url, body, ws]);
  const contact = await call("POST", "/v1/contacts", { name: "Hank Scorpio", email: `hank-${stamp}@globex.example` });
  const issue = await call("POST", "/v1/issues", { title: "Refund for Hank Scorpio", requester_contact_id: contact.body.id });
  const note = await call("POST", `/v1/issues/${issue.body.id}/messages`, { body: "Hank called about it", visibility: "internal" });
  check(contact.status === 201 && issue.status === 201 && note.status === 201, "a customer with an issue and a note exists");

  await page.goto(`${BASE}/settings`);
  await page.getByRole("link", { name: "Data & privacy" }).click();
  await page.getByRole("heading", { name: "Data & privacy" }).waitFor();
  await axeCheck(page, "privacy page (light)");
  await page.getByLabel("Find the person by name or email").fill("scorpio");
  const exportButton = page.getByRole("button", { name: "Export the data of Hank Scorpio" });
  await exportButton.waitFor();
  const [personFile] = await Promise.all([page.waitForEvent("download"), exportButton.click()]);
  const person = JSON.parse(fs.readFileSync(await personFile.path(), "utf8"));
  check(person.contact.name === "Hank Scorpio" && person.issues.length === 1 && !JSON.stringify(person).includes("Hank called about it"), "the person's file has their data and no internal note");
  await page.screenshot({ path: path.join(shots, "privacy-person.png") });

  await page.getByRole("button", { name: "Erase Hank Scorpio" }).click();
  const dialog = page.getByRole("dialog", { name: "Erase Hank Scorpio?" });
  check(await dialog.getByRole("button", { name: "Erase for good" }).isDisabled(), "erasing needs the confirmation first");
  await axeCheck(page, "erase dialog");
  await page.screenshot({ path: path.join(shots, "privacy-erase.png") });
  await dialog.getByRole("checkbox").check();
  await dialog.getByRole("button", { name: "Erase for good" }).click();
  await page.getByText(/^Erased: 1 message, 0 files, 1 identity\.$/).waitFor();
  check(await page.getByText("Nobody matches “scorpio”.").waitFor().then(() => true), "the person cannot be found any more");
  await page.goto(`${BASE}/inbox?issue=${issue.body.key}`);
  await page.getByText("Removed: this conversation was with a person whose personal data was erased.").waitFor();
  check((await page.getByText("Hank").count()) === 0 && (await page.getByText("Conversation (content removed)").count()) > 0, "the inbox shows the issue without anything about them");
  await page.screenshot({ path: path.join(shots, "privacy-inbox.png") });

  await page.goto(`${BASE}/settings/privacy`);
  const [zip] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Download the export" }).click()]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tz-e2e-privacy-"));
  const file = path.join(dir, "export.zip");
  await zip.saveAs(file);
  execFileSync("unzip", ["-qq", file, "-d", path.join(dir, "out")]);
  const issues = JSON.parse(fs.readFileSync(path.join(dir, "out/data/issues.json"), "utf8"));
  const everything = fs.readdirSync(path.join(dir, "out"), { recursive: true }).map((f) => path.join(dir, "out", f)).filter((f) => fs.statSync(f).isFile()).map((f) => fs.readFileSync(f, "utf8")).join("\n");
  check(/^tickzy-pv-.*\.zip$/.test(zip.suggestedFilename()) && issues.length === 1 && !/hank|scorpio/i.test(everything), "the workspace export unzips and no longer names the person");
  fs.rmSync(dir, { recursive: true, force: true });

  const mark = logSize();
  await page.getByRole("button", { name: "Delete workspace…" }).click();
  const del = page.getByRole("dialog", { name: "Delete Privacy Co?" });
  await del.getByRole("textbox").fill("privacy co");
  check(await del.getByRole("button", { name: "Delete in 14 days" }).isDisabled(), "a wrong name does not delete");
  await del.getByRole("textbox").fill("Privacy Co");
  await axeCheck(page, "delete dialog");
  await del.getByRole("button", { name: "Delete in 14 days" }).click();
  await page.getByText(/This workspace and everything in it will be deleted on/).waitFor();
  check(fs.readFileSync(logPath, "utf8").slice(mark).includes(`to=${admin} subject="The Tickzy workspace Privacy Co will be deleted on`), "the admin is told by email");
  await page.goto(`${BASE}/inbox`);
  check(await page.getByText(/This workspace and everything in it will be deleted on/).waitFor().then(() => true), "the banner is on other screens too");
  await page.getByRole("link", { name: "Keep it or export the data" }).click();
  for (const [name, opts] of [["dark", { colorScheme: "dark" }], ["phone", { viewport: { width: 390, height: 844 } }]]) {
    const c = await browser.newContext({ viewport: { width: 1440, height: 900 }, ...opts, storageState: await ctx.storageState() });
    const p = await c.newPage();
    await p.goto(`${BASE}/settings/privacy`);
    await p.getByRole("button", { name: "Keep the workspace" }).waitFor();
    check(await noOverflow(p), `${name}: no horizontal overflow`);
    await axeCheck(p, `privacy page (${name})`);
    await p.screenshot({ path: path.join(shots, `privacy-${name}.png`), fullPage: true });
    await c.close();
  }
  await page.getByRole("button", { name: "Keep the workspace" }).click();
  await page.getByRole("button", { name: "Delete workspace…" }).waitFor();
  check((await page.getByText(/This workspace and everything in it will be deleted on/).count()) === 0, "kept: the banner is gone");
  await browser.close();
  finish();
})().catch((err) => { console.error(err); process.exit(1); });
