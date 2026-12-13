// Real-browser check of Settings › Teams and round-robin assignment (T-404a, FR-3.4, ADR-050) against the REAL server
// + Postgres. Usage: node scripts/e2e-teams.cjs <server-log> <shots>
// Journey: an admin and two invited agents → empty state → create "Tier 2" (round-robin, both agents) in the UI →
// new issues routed to the team are assigned to the agents in turn, the issue timeline says it was the round-robin →
// an issue with an assignee chosen keeps it → edit (rename, switch to Manual: the next issue stays unassigned) →
// a viewer is not offered → archive with confirmation. Light/dark/phone, axe, no overflow.
const path = require("path");
const { chromium, BASE, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, logSize, waitForLink, signIn, signUpWithWorkspace, finish } = createRun(logPath);

(async () => {
  const browser = await chromium.launch();
  const stamp = Date.now().toString(36);
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  await signUpWithWorkspace(page, `tm-${stamp}@example.com`, "Teams Co", `tm-${stamp}`);
  const ws = await page.evaluate(() => localStorage.getItem("tickzy.workspace"));
  const call = (p, method, url, body) => p.evaluate(async ([m, u, b, w]) => {
    const r = await fetch(u, { method: m, headers: { "content-type": "application/json", "tickzy-workspace": w }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [method, url, body, ws]);

  // Two agents and a viewer join through real invitations.
  const people = [["ana", "agent"], ["bo", "agent"], ["vi", "viewer"]];
  for (const [who, role] of people) {
    const email = `${who}-${stamp}@example.com`;
    const mark = logSize();
    check((await call(page, "POST", "/v1/invitations", { email, role })).status === 201, `${who} invited as ${role}`);
    const link = await waitForLink(email, "invite", mark);
    const mate = await (await browser.newContext()).newPage();
    await mate.goto(link);
    await mate.getByRole("link", { name: "Sign in to accept" }).click();
    await signIn(mate, email);
    await mate.getByRole("button", { name: "Accept and join Teams Co" }).click();
    await mate.getByRole("heading", { name: "Overview" }).waitFor({ timeout: 10000 });
    await mate.close();
  }
  const members = (await call(page, "GET", "/v1/members")).body.data;
  const byEmail = (who) => members.find((m) => m.email === `${who}-${stamp}@example.com`);
  const ana = byEmail("ana"); const bo = byEmail("bo");
  check(!!ana && !!bo && !!byEmail("vi"), "three teammates joined");
  const label = (m) => m.name || m.email;

  await page.goto(`${BASE}/settings`);
  await page.getByRole("link", { name: "Teams" }).click();
  await page.getByRole("heading", { name: "No teams yet" }).waitFor();
  check(new URL(page.url()).pathname === "/settings/teams", "Settings › Teams is in the settings nav");
  await axeCheck(page, "teams empty (light)");

  await page.getByRole("button", { name: "New team" }).click();
  const form = page.getByRole("form", { name: "New team" });
  check(await form.getByRole("checkbox", { name: label(byEmail("vi")) }).count() === 0, "viewers are not offered as team members");
  await form.getByRole("textbox", { name: "Name" }).fill("Tier 2");
  await form.getByRole("radio", { name: /Round-robin/ }).check();
  await form.getByRole("checkbox", { name: label(ana) }).check();
  await form.getByRole("checkbox", { name: label(bo) }).check();
  await axeCheck(page, "team editor (light)");
  await page.screenshot({ path: path.join(shots, "teams-editor-1440.png"), fullPage: true });
  await form.getByRole("button", { name: "Create team" }).click();
  const row = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "Tier 2" }) });
  await row.waitFor();
  check(await row.getByText("Round-robin · 2 members").count() === 1, "team listed with strategy and member count");

  // Round-robin on the real server: issues routed to the team go to its members in turn.
  const team = (await call(page, "GET", "/v1/teams")).body.data.find((t) => t.name === "Tier 2");
  const order = [ana.id, bo.id].sort();
  const got = [];
  for (let i = 0; i < 3; i++) got.push((await call(page, "POST", "/v1/issues", { title: `Routed ${i}`, team_id: team.id })).body.assignee?.membership_id ?? null);
  check(JSON.stringify(got) === JSON.stringify([order[0], order[1], order[0]]), "three new team issues assigned in turn");
  const chosen = (await call(page, "POST", "/v1/issues", { title: "Chosen", team_id: team.id, assignee_membership_id: members.find((m) => m.role === "admin").id })).body;
  check(chosen.assignee?.membership_id === members.find((m) => m.role === "admin").id, "an assignee chosen in the request is kept");
  // Moving an existing issue to the team assigns it too, and the timeline explains why.
  const loose = (await call(page, "POST", "/v1/issues", { title: "Moved to the team" })).body;
  const moved = (await call(page, "PATCH", `/v1/issues/${loose.key}`, { team_id: team.id })).body;
  check(moved.assignee?.membership_id === order[1], "moving an issue to the team assigns the next member");
  await page.goto(`${BASE}/inbox?issue=${loose.key}`);
  await page.getByText(/automatically, by the team's round-robin/).first().waitFor({ timeout: 10000 });
  check(true, "issue timeline says the round-robin assigned it");
  await page.screenshot({ path: path.join(shots, "teams-timeline-1440.png") });

  // Edit: rename and switch to Manual — the next issue stays unassigned.
  await page.goto(`${BASE}/settings/teams`);
  await page.getByRole("button", { name: "Edit Tier 2" }).click();
  const edit = page.getByRole("form", { name: "Edit Tier 2" });
  await edit.getByRole("textbox", { name: "Name" }).fill("Escalations");
  await edit.getByRole("radio", { name: /Manual/ }).check();
  await edit.getByRole("button", { name: "Save team" }).click();
  const row2 = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "Escalations" }) });
  await row2.waitFor();
  check(await row2.getByText("Manual · 2 members").count() === 1, "renamed and switched to Manual");
  const manual = (await call(page, "POST", "/v1/issues", { title: "Manual now", team_id: team.id })).body;
  check(manual.assignee === null, "a manual team leaves new issues unassigned");
  const log = (await call(page, "GET", "/v1/audit-log?limit=50")).body.data.map((e) => e.action);
  check(log.includes("team.created") && log.includes("team.updated"), "team changes are in the audit log");

  // Dark theme and phone width.
  await page.emulateMedia({ colorScheme: "dark" });
  await page.evaluate(() => { localStorage.setItem("tickzy.theme", "dark"); });
  await page.reload();
  await page.getByRole("heading", { name: "Escalations" }).waitFor();
  await axeCheck(page, "teams list (dark)");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Edit Escalations" }).click();
  await page.getByRole("form", { name: "Edit Escalations" }).waitFor();
  check(await noOverflow(page), "390px: no horizontal overflow (editor)");
  await axeCheck(page, "team editor (dark, 390)");
  await page.screenshot({ path: path.join(shots, "teams-editor-390-dark.png"), fullPage: true });
  await page.getByRole("button", { name: "Cancel" }).click();

  // Archive with confirmation.
  await page.getByRole("button", { name: "Archive Escalations" }).click();
  await page.getByRole("button", { name: "Archive team" }).click();
  await page.getByRole("heading", { name: "No teams yet" }).waitFor();
  check(true, "archived after confirmation");
  check((await call(page, "POST", "/v1/issues", { title: "x", team_id: team.id })).status === 422, "an archived team can't be chosen");

  await browser.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
