import { ensureAppLogin } from "../app-login.ts";
import { migrate } from "../migrate.ts";

const url = process.env.DATABASE_OWNER_URL;
if (!url) {
  console.error("DATABASE_OWNER_URL is required");
  process.exit(1);
}
const result = await migrate(url);
console.log(`applied: ${result.applied.join(", ") || "none"}; already applied: ${result.skipped.length}`);
// Releases (ADR-065) also make sure the application can log in. Left out in development, where DATABASE_URL may be unset.
if (process.argv.includes("--app-login")) {
  if (!process.env.DATABASE_URL) { console.error("DATABASE_URL is required with --app-login"); process.exit(1); }
  console.log(`tickzy_app login: ${await ensureAppLogin(url, process.env.DATABASE_URL)}`);
}
