// Real-stack check of T-309 + T-403b-2 (onboarding steps 2–5, UX S11): a new workspace lands on /setup; Slack connects and
// comes back to the setup step; a forwarding address, an invitation and the SLA template complete the other steps;
// Finish → Overview checklist (all four done). Step 5 in depth: e2e-sla-setup.cjs.
// Slack's Web API is a fake on :4600 and its authorize page is intercepted (as in e2e-slack.cjs).
// Usage: node scripts/e2e-setup.cjs <server-log-path> <screenshot-dir>
// Server env: SLACK_CLIENT_ID=1111.2222 SLACK_CLIENT_SECRET=… SLACK_SIGNING_SECRET=… SLACK_API_URL=http://127.0.0.1:4600
//   TOKEN_ENCRYPTION_KEYS=k1:<base64 32 bytes> INBOUND_EMAIL_DOMAIN=in.tickzy.test (+ Postmark inbound user/password)
const http = require("http");
const path = require("path");
const { chromium, BASE, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, noOverflow, signIn, finish } = createRun(logPath);
const RUN = Date.now().toString(36);

const fake = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const method = req.url.split("?")[0].replace("/api/", "");
    res.writeHead(200, { "content-type": "application/json" });
    if (method === "oauth.v2.access") {
      res.end(JSON.stringify({ ok: true, access_token: `xoxb-setup-${RUN}`, token_type: "bot", scope: "channels:read,chat:write", bot_user_id: "U0BOT", app_id: "A0APP", team: { id: `T${RUN.toUpperCase()}`, name: "Acme Corp (Slack)" }, enterprise: null }));
    } else if (method === "conversations.list") {
      res.end(JSON.stringify({ ok: true, response_metadata: { next_cursor: "" }, channels: [
        { id: "C0SHARED1", name: "acme-support", is_private: false, is_member: true, is_ext_shared: true },
        { id: "G0TEAM", name: "support-team", is_private: true, is_member: true, is_ext_shared: false },
      ] }));
    } else res.end(JSON.stringify({ ok: true }));
  });
});

const stepState = (page, title) => page.getByRole("navigation", { name: "Setup steps" }).getByRole("link", { name: new RegExp(title) });

(async () => {
  await new Promise((r) => fake.listen(4600, "127.0.0.1", r));
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await page.route("https://slack.com/oauth/v2/authorize**", (route) => {
    const u = new URL(route.request().url());
    const back = new URL(u.searchParams.get("redirect_uri"));
    back.searchParams.set("code", `code-${RUN}`);
    back.searchParams.set("state", u.searchParams.get("state"));
    return route.fulfill({ status: 302, headers: { location: back.href } });
  });

  // Step 1 → 2: creating the workspace continues with setup.
  await page.goto(`${BASE}/sign-in`);
  await signIn(page, `setup-${RUN}@example.com`);
  await page.getByLabel("Company or team name").fill("Globex Support");
  await page.getByLabel("Workspace URL").fill(`setup-${RUN}`);
  await page.getByRole("button", { name: "Create workspace" }).click();
  await page.getByRole("heading", { name: "Set up Globex Support" }).waitFor({ timeout: 10000 });
  check(new URL(page.url()).pathname === "/setup", "a new workspace lands on /setup");
  check(await page.getByRole("banner").getByText("Setup", { exact: true }).isVisible(), "top bar names the page");
  await stepState(page, "Connect Slack").getByText("Not done yet").waitFor();
  check(await stepState(page, "Connect Slack").getAttribute("aria-current") === "page", "Slack is the current step; every step starts not done");
  await axeCheck(page, "setup, Slack step (light, incl. contrast)");
  await page.screenshot({ path: path.join(shots, "setup-slack-1440.png"), fullPage: true });

  // Slack: connect → Slack → back to the setup step (not to Settings).
  await page.getByRole("button", { name: "Connect Slack" }).click();
  await page.getByText("Slack is connected.").waitFor({ timeout: 15000 });
  const u = new URL(page.url());
  check(u.pathname === "/setup" && u.searchParams.get("step") === "slack" && !u.searchParams.has("connected"), `Slack's redirect returns to the setup step (${u.pathname}${u.search})`);
  await stepState(page, "Connect Slack").getByText("Done").waitFor();
  check(true, "Slack step shows Done from the API");
  await page.getByRole("list", { name: "Slack channels" }).getByText("#acme-support", { exact: true }).waitFor({ timeout: 10000 });
  await page.getByRole("button", { name: "Listen to all 1 Slack Connect channel as Customer" }).click();
  await page.getByRole("button", { name: "Save channels" }).click();
  await page.getByText("Channels saved.").waitFor();
  check(true, "channels picked inside setup");

  // Email.
  await page.getByRole("button", { name: "Next: Connect email" }).click();
  await page.getByRole("heading", { name: "Forwarding addresses" }).waitFor();
  await page.getByRole("button", { name: "Create address" }).click();
  await page.getByText(/@in\.tickzy\.test/).first().waitFor();
  await stepState(page, "Connect email").getByText("Done").waitFor();
  check(true, "a forwarding address completes the email step");

  // Team.
  await page.getByRole("button", { name: "Next: Invite your team" }).click();
  await page.getByRole("heading", { name: "Members & roles" }).waitFor();
  check(await page.getByRole("button", { name: "Skip for now: Set business hours and SLAs" }).count() === 1, "the team step leads on to SLAs");
  await page.getByLabel("Email").fill(`colleague-${RUN}@example.com`);
  await page.getByRole("button", { name: /Send invit/ }).click();
  await stepState(page, "Invite your team").getByText("Done").waitFor({ timeout: 10000 });
  check(true, "an invitation completes the team step");
  await page.emulateMedia({ colorScheme: "dark" });
  await axeCheck(page, "setup, team step (dark, incl. contrast)");
  await page.emulateMedia({ colorScheme: "light" });

  // Business hours and SLAs: the Standard template as offered.
  await page.getByRole("button", { name: "Next: Set business hours and SLAs" }).click();
  await page.getByRole("heading", { name: "Business hours and SLAs" }).waitFor();
  check(await page.getByRole("button", { name: /^(Next|Skip for now)/ }).count() === 0, "no Next on the last step");
  await page.getByRole("button", { name: "Save business hours and SLA" }).click();
  await page.getByRole("heading", { name: "SLAs are on" }).waitFor();
  await stepState(page, "Set business hours and SLAs").getByText("Done").waitFor({ timeout: 10000 });
  check(true, "the SLA template completes step 5");

  // Finish → Overview, whose checklist reflects the same state.
  await page.getByRole("link", { name: "Finish setup" }).click();
  await page.getByRole("heading", { name: "Overview" }).waitFor();
  const list = page.getByRole("region", { name: "Set up your workspace" });
  await list.waitFor();
  await page.waitForFunction(() => document.querySelectorAll("[aria-labelledby=setup-title] li").length === 4);
  await list.getByText("Done").nth(3).waitFor({ timeout: 10000 });
  check(await list.getByText("Done").count() === 4 && await list.getByText("Available in M4").count() === 0, "Overview checklist: all four steps done");
  await axeCheck(page, "overview with setup checklist (light)");

  // Phone width.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${BASE}/setup?step=email`);
  await page.getByRole("heading", { name: "Forwarding addresses" }).waitFor();
  check(await noOverflow(page), "390px: setup has no horizontal overflow");
  await page.screenshot({ path: path.join(shots, "setup-email-390.png"), fullPage: true });
  await browser.close();
  fake.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
