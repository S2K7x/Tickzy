/* global console, process, fetch, setTimeout, clearTimeout, URL */
/* eslint-disable security/detect-non-literal-fs-filename -- file names are written below */
// Browser suites against the real stack (TEST-6, T-604): built web app, server with its workers, Postgres, stand-ins for
// Slack, Postmark, the AI provider and sign-in providers. CI runs every group; one group needs ports 3000, 4173 and 46xx free.
//   pnpm --filter @tickzy/web build && node scripts/e2e.mjs <group> [suite ...]
// DATABASE_OWNER_URL: a server this may create the database tickzy_e2e_<group> on (dropped and created again each time).
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import pg from "../packages/db/node_modules/pg/lib/index.js";
import { appUrlFrom } from "../packages/db/src/testing.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const key = "k1:MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDE="; // 32 digits: a key for tests only
const INBOUND = { INBOUND_EMAIL_DOMAIN: "inbound.tickzy.test", POSTMARK_INBOUND_USER: "postmark-inbound", POSTMARK_INBOUND_PASSWORD: "e2e-webhook-password-0123456789" };
const SLACK = { SLACK_CLIENT_ID: "1111.2222", SLACK_CLIENT_SECRET: "slack-client-secret-0123", SLACK_SIGNING_SECRET: "e2e-slack-signing-secret-0123", SLACK_API_URL: "http://127.0.0.1:4600", TOKEN_ENCRYPTION_KEYS: key };
const FILES = { ATTACHMENT_STORAGE: "fs", ATTACHMENT_SCANNER: "clamav", CLAMD_PORT: "3310", FILES_ORIGIN: "http://127.0.0.1:3000", FILES_SIGNING_SECRET: "e2e-files-signing-secret-0123456789abcdef" };
const GROUPS = {
  account: { suites: ["auth", "invite", "api-tokens", "accounts", "privacy", "oauth", "csp", "auto-close", "realtime"], oidc: true },
  inbox: { suites: ["inbox", "bulk", "views", "palette", "overview", "overview-performance", "overview-attention", "teams", "assignment"] },
  sla: { suites: ["sla", "sla-policies", "sla-setup", "business-hours", "notifications", "notification-email"] },
  slack: { suites: ["slack", "slack-events", "slack-modes", "slack-formatting", "slack-split", "merge"], env: { ...SLACK, ...INBOUND } },
  "slack-members": { suites: ["slack-reply-as-user", "slack-erasure", "notification-slack", "setup"], env: { ...SLACK, ...INBOUND, INBOUND_EMAIL_DOMAIN: "in.tickzy.test" } },
  widget: {
    suites: ["email", "widget", "widget-embed", "widget-email", "ai-triage", "ai-summary"],
    env: { ...INBOUND, TOKEN_ENCRYPTION_KEYS: key, WIDGET_ORIGIN: "http://widget.localhost:3000", WIDGET_EMAIL_DELAY_SECONDS: "10", AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "e2e-stand-in-key", ANTHROPIC_API_URL: "http://127.0.0.1:4999" },
  },
  email: {
    suites: ["email-outbound", "sending-domain"],
    env: { ...INBOUND, EMAIL_TRANSPORT: "postmark", POSTMARK_SERVER_TOKEN: "e2e-server-token-0123", POSTMARK_ACCOUNT_TOKEN: "e2e-account-token-0123", POSTMARK_API_URL: "http://127.0.0.1:4599", EMAIL_FROM_ADDRESS: "support@mail.e2e.test" },
  },
  // Needs clamd on port 3310.
  files: { suites: ["attachments", "slack-files"], env: { ...SLACK, ...INBOUND, ...FILES, SLACK_FILES_ORIGIN: "http://127.0.0.1:4600" } },
  // Reads a real public website, so it is run by hand before a release, not for every change.
  internet: { suites: ["knowledge"] },
};

const [group, ...only] = process.argv.slice(2);
if (!Object.hasOwn(GROUPS, group ?? "")) { console.error(`usage: node scripts/e2e.mjs <${Object.keys(GROUPS).join("|")}> [suite ...]`); process.exit(2); }
const { suites, env = {}, oidc } = GROUPS[group];
const out = path.resolve(process.env.E2E_OUT ?? path.join(ROOT, "e2e-results"), group);
rmSync(out, { recursive: true, force: true });
mkdirSync(path.join(out, "shots"), { recursive: true });

const children = new Set();
/** Starts a program; its output goes to a file (or is inherited). */
function start(name, command, args, options = {}) {
  const fd = openSync(path.join(out, `${name}.log`), "a");
  const child = spawn(command, args, { cwd: ROOT, stdio: ["ignore", fd, fd], ...options });
  children.add(child);
  child.done = new Promise((resolve) => child.on("exit", (code) => { children.delete(child); resolve(code ?? 1); }));
  return child;
}
const log = (name) => readFileSync(path.join(out, `${name}.log`), "utf8");
async function until(what, test) {
  for (let i = 0; i < 150; i++) { if (await test().catch(() => false)) return; await new Promise((r) => setTimeout(r, 200)); }
  throw new Error(`${what} did not start; see ${out}`);
}
const answers = (url) => async () => (await fetch(url)).ok;

const database = `tickzy_e2e_${group.replace("-", "_")}`;
const ownerUrl = new URL(process.env.DATABASE_OWNER_URL ?? "postgres://tickzy_owner:tickzy@localhost:5432/postgres");
ownerUrl.pathname = "/postgres";
const admin = new pg.Client({ connectionString: ownerUrl.toString() });
await admin.connect();
await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
await admin.query(`CREATE DATABASE ${database}`);
await admin.end();
ownerUrl.pathname = `/${database}`;
const appUrl = appUrlFrom(ownerUrl.toString());

let failed = 0;
try {
  if (await start("migrate", "node", ["packages/db/src/cli/migrate.ts", "--app-login"], { env: { ...process.env, DATABASE_OWNER_URL: ownerUrl.toString(), DATABASE_URL: appUrl } }).done) throw new Error(`migrations failed\n${log("migrate")}`);
  let issuer;
  if (oidc) {
    start("oidc", "node", ["apps/server/scripts/mock-oidc.ts", "e2e-client", "e2e-secret"]);
    await until("the sign-in provider", async () => (issuer = log("oidc").split("\n").find((l) => l.startsWith("http"))));
  }
  const server = { ...process.env, ...env, DATABASE_URL: appUrl, COOKIE_SECURE: "false", APP_ORIGIN: "http://localhost:4173", RATE_LIMIT_AUTH_PER_MIN: "1000", ...(env.ATTACHMENT_STORAGE && { ATTACHMENT_FS_DIR: path.join(out, "attachments") }),
    ...(issuer && { GOOGLE_ISSUER: issuer, MICROSOFT_ISSUER: issuer, GOOGLE_CLIENT_ID: "e2e-client", GOOGLE_CLIENT_SECRET: "e2e-secret", MICROSOFT_CLIENT_ID: "e2e-client", MICROSOFT_CLIENT_SECRET: "e2e-secret" }) };
  delete server.DATABASE_OWNER_URL;
  let running;
  const serve = async () => { running = start("server", "node", ["src/main.ts", "--role=all"], { cwd: path.join(ROOT, "apps/server"), env: server }); await until("the server", answers("http://localhost:3000/readyz")); };
  await serve();
  start("web", "node", ["node_modules/vite/bin/vite.js", "preview", "--port", "4173", "--strictPort"], { cwd: path.join(ROOT, "apps/web"), env: { ...process.env, ...(env.FILES_ORIGIN && { TICKZY_FILES_ORIGIN: env.FILES_ORIGIN }) } });
  await until("the web app", answers("http://localhost:4173/"));

  const run = async (suite, ...args) => {
    const began = Date.now();
    const shots = path.join(out, "shots", suite);
    mkdirSync(shots, { recursive: true });
    const child = spawn("node", [path.join(ROOT, `apps/web/scripts/e2e-${suite}.cjs`), path.join(out, "server.log"), shots, ...args], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, DATABASE_OWNER_URL: ownerUrl.toString() } });
    children.add(child);
    const file = createWriteStream(path.join(out, `${suite}.log`), { flags: "a" });
    let text = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => { text += d; file.write(d); });
    const timer = setTimeout(() => { text += "\nFAIL took longer than 6 minutes"; child.kill("SIGKILL"); }, 360_000);
    const code = await new Promise((r) => child.on("close", (c) => r(c ?? 1)));
    clearTimeout(timer); children.delete(child);
    const passed = (text.match(/^PASS /gm) ?? []).length;
    if (code) { failed++; console.log(`FAIL ${suite} (${passed} checks passed)\n${text.split("\n").filter((l) => !l.startsWith("PASS ")).slice(-25).join("\n")}`); }
    else console.log(`ok   ${suite}: ${passed} checks, ${Math.round((Date.now() - began) / 1000)} s`);
  };
  for (const suite of only.length ? only : suites) {
    if (suite === "auto-close") {
      // The worker closes old issues when it starts: prepare one, restart, look.
      await run(suite, "prepare"); running.kill("SIGTERM"); await running.done; await serve(); await run(suite, "verify");
    } else await run(suite, ...(suite === "oauth" ? [issuer] : []));
  }
} catch (err) { failed++; console.error(`FAIL ${err.message}`); }
for (const child of children) child.kill("SIGTERM");
console.log(failed ? `\n${group}: ${failed} FAILED (logs and screenshots in ${out})` : `\n${group}: ALL PASSED`);
process.exit(failed ? 1 : 0);
