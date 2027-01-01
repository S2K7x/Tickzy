import { afterAll, beforeAll, expect, it } from "vitest";
import pg from "pg";
import { ensureAppLogin } from "./app-login.ts";
import { pendingMigrations } from "./migrate.ts";
import { appUrlFrom, resetTestDatabase, TEST_APP_PASSWORD, testOwnerUrl } from "./testing.ts";

// T-606 (ADR-065): the release step gives the app role the password in DATABASE_URL.
let db: Awaited<ReturnType<typeof resetTestDatabase>>;
beforeAll(async () => { db = await resetTestDatabase(); });
afterAll(async () => {
  await db.owner.query(`ALTER ROLE tickzy_app LOGIN PASSWORD '${TEST_APP_PASSWORD}'`);
  await db.app.close();
  await db.owner.end();
});

// First: the second test changes the role's password.
it("the app role can see which migrations are applied", async () => {
  expect(await pendingMigrations(db.app.pool)).toEqual([]);
  await expect(db.app.pool.query("DELETE FROM _migrations")).rejects.toThrow(/permission denied/);
});

it("sets the password when the login fails, leaves it alone otherwise, and refuses anything but the app role", async () => {
  const owner = testOwnerUrl();
  const rotated = appUrlFrom(owner, "rotated'pass\"word\\1");
  // A cluster that trusts local connections accepts any password: then there is nothing to test here.
  const strict = await new pg.Client({ connectionString: appUrlFrom(owner, "certainly-wrong") }).connect().then(() => false, () => true);
  expect(strict).toBe(true);
  expect(await ensureAppLogin(owner, rotated)).toBe("password set");
  expect(await ensureAppLogin(owner, rotated)).toBe("unchanged");
  await expect(ensureAppLogin(owner, owner)).rejects.toThrow(/tickzy_app/);
  await expect(ensureAppLogin(owner, appUrlFrom(owner, "short"))).rejects.toThrow(/10 characters/);
});
