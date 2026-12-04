// Shared helpers for the real-stack browser checks (server on :3000 with console email, web on :4173).
const { chromium } = (() => { try { return require("playwright"); } catch { return require("/opt/node-tools/node_modules/playwright"); } })();
const fs = require("fs");
const axeSrc = fs.readFileSync(require.resolve("axe-core/axe.min.js", { paths: [__dirname] }), "utf8");
const BASE = "http://localhost:4173";
const API = "http://localhost:3000";

function createRun(logPath) {
  let failures = 0;
  const check = (ok, label) => { console.log(`${ok ? "PASS" : "FAIL"} ${label}`); if (!ok) failures++; };
  async function axeCheck(page, label) {
    // Evaluated through the DevTools protocol: an injected <script> would be (rightly) blocked by the app's CSP.
    if (!(await page.evaluate(() => typeof window.axe !== "undefined"))) await page.evaluate(axeSrc);
    const v = await page.evaluate(async () => (await axe.run()).violations.map((x) => `${x.id}(${x.impact})`));
    check(v.length === 0, `axe ${label} ${v.length ? JSON.stringify(v) : ""}`);
  }
  const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  const logSize = () => fs.statSync(logPath).size;
  async function waitForLink(email, kind, after = 0, timeoutMs = 10000) {
    const re = new RegExp(`(http://\\S+/${kind}#token=[a-z2-7.]+)`);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const log = fs.readFileSync(logPath, "utf8").slice(after);
      const idx = log.lastIndexOf(`to=${email}`);
      if (idx >= 0) {
        const m = re.exec(log.slice(idx));
        if (m) return m[1];
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`${kind} link for ${email} not found in server log`);
  }
  async function signIn(page, email) {
    const mark = logSize();
    await page.getByLabel("Work email").fill(email);
    await page.getByRole("button", { name: "Email me a sign-in link" }).click();
    await page.getByRole("heading", { name: "Check your email" }).waitFor();
    await page.goto(await waitForLink(email, "auth/verify", mark));
  }
  /** Signs up a new user and creates a workspace (which lands on /setup); leaves the page on Overview. */
  async function signUpWithWorkspace(page, email, name, slug) {
    await page.goto(`${BASE}/sign-in`);
    await signIn(page, email);
    await page.getByRole("heading", { name: "Create your workspace" }).waitFor({ timeout: 10000 });
    await page.getByLabel("Company or team name").fill(name);
    await page.getByLabel("Workspace URL").fill(slug);
    await page.getByRole("button", { name: "Create workspace" }).click();
    // A new workspace continues with setup (S11, T-309); these checks start from the Overview.
    await page.getByRole("heading", { name: `Set up ${name}` }).waitFor({ timeout: 10000 });
    await page.goto(`${BASE}/`);
    await page.getByRole("heading", { name: "Overview" }).waitFor({ timeout: 10000 });
  }
  const finish = () => { console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED"); process.exit(failures ? 1 : 0); };
  return { check, axeCheck, noOverflow, logSize, waitForLink, signIn, signUpWithWorkspace, finish };
}

const WIDGET_ORIGIN = "http://widget.localhost:3000";
/**
 * A customer's product for the chat widget checks (T-308b/c): strict CSP allowing the widget origin for scripts and
 * frames only; its "backend" signs `?user=<id>` with the widget secret (HMAC) into window.tickzySettings.
 * `state.snippet` / `state.secret` are read per request (filled once Settings showed them).
 */
function createHostSite(state) {
  const crypto = require("crypto");
  const http = require("http");
  return http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const user = url.searchParams.get("user");
    if (url.pathname === "/settings.js") {
      const identity = user ? { user_id: user, user_hash: crypto.createHmac("sha256", state.secret).update(user).digest("hex"), email: `${user}@globex.example`, name: `User ${user}` } : null;
      res.writeHead(200, { "content-type": "text/javascript" });
      return res.end(`window.tickzySettings = ${JSON.stringify({ identity })};`);
    }
    res.writeHead(200, { "content-type": "text/html", "content-security-policy": `default-src 'self'; script-src 'self' ${WIDGET_ORIGIN}; frame-src ${WIDGET_ORIGIN}; style-src 'self'; object-src 'none'` });
    res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Globex app</title></head><body><main><h1>Globex dashboard</h1>
<p>Customer product page.</p></main><script src="/settings.js${user ? `?user=${encodeURIComponent(user)}` : ""}"></script>
${state.snippet}</body></html>`);
  });
}

module.exports = { chromium, BASE, API, WIDGET_ORIGIN, createHostSite, createRun };
