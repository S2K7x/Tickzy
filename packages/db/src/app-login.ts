import pg from "pg";

/**
 * Gives the runtime role the password the application connects with (ADR-065): the first migration creates
 * `tickzy_app` without one. Does nothing while the login works, so the statement runs only for a new database or after
 * the password in DATABASE_URL was changed (rotation = change the secret and deploy).
 */
export async function ensureAppLogin(ownerUrl: string, appUrl: string): Promise<"unchanged" | "password set"> {
  const u = new URL(appUrl);
  if (decodeURIComponent(u.username) !== "tickzy_app") throw new Error("DATABASE_URL must connect as tickzy_app, the role without BYPASSRLS");
  const password = decodeURIComponent(u.password);
  if (password.length < 10) throw new Error("the tickzy_app password in DATABASE_URL must have at least 10 characters");
  const app = new pg.Client({ connectionString: appUrl });
  try {
    await app.connect();
    return "unchanged";
  } catch (err) {
    // 28P01 wrong password, 28000 not allowed to log in yet. Anything else (network, database name) is a real failure.
    if (!["28P01", "28000"].includes((err as { code?: string }).code ?? "")) throw err;
  } finally {
    await app.end().catch(() => undefined);
  }
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    await owner.query(`ALTER ROLE tickzy_app LOGIN PASSWORD ${pg.escapeLiteral(password)}`);
  } catch (err) {
    throw new Error(`could not set the tickzy_app password: ${(err as Error).message}`, { cause: err });
  } finally {
    await owner.end();
  }
  const again = new pg.Client({ connectionString: appUrl });
  await again.connect();
  await again.end();
  return "password set";
}
