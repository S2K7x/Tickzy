import { describe, expect, it } from "vitest";
import pg from "pg";
import { migrate } from "./migrate.ts";
import { resetTestDatabase, testOwnerUrl } from "./testing.ts";

describe("migrations", () => {
  it("apply on a fresh database and are idempotent", async () => {
    const { app, owner } = await resetTestDatabase();
    const again = await migrate(testOwnerUrl());
    expect(again.applied).toEqual([]);
    expect(again.skipped.length).toBeGreaterThan(0);
    const { rows } = await owner.query(
      "SELECT relname FROM pg_class WHERE relrowsecurity AND relforcerowsecurity AND relkind = 'r' ORDER BY relname",
    );
    expect(rows.map((r) => r.relname)).toEqual([
      "account_domains",
      "accounts",
      "ai_actions",
      "ai_settings",
      "ai_usage_daily",
      "api_tokens",
      "attachments",
      "audit_log",
      "business_schedules",
      "channel_connections",
      "channel_endpoints",
      "contact_identities",
      "contacts",
      "conversations",
      "custom_field_defs",
      "erasure_log",
      "inbound_events",
      "invitations",
      "issue_events",
      "issue_labels",
      "issue_slack_notices",
      "issue_slack_threads",
      "issues",
      "knowledge_chunks",
      "knowledge_documents",
      "knowledge_sources",
      "labels",
      "login_tokens",
      "member_slack_accounts",
      "memberships",
      "messages",
      "metrics_daily",
      "metrics_dirty",
      "notification_preferences",
      "notifications",
      "outbox",
      "saved_views",
      "sending_domains",
      "sessions",
      "sla_policies",
      "sla_targets",
      "statuses",
      "team_members",
      "teams",
      "user_identities",
      "users",
      "widget_conversation_state",
      "widget_visitors",
      "workspace_counters",
      "workspaces",
    ]);
    await app.close();
    await owner.end();
  });

  it("installs the job-queue schema owned by the runtime role, without database-level CREATE", async () => {
    const { app, owner } = await resetTestDatabase();
    const owners = await owner.query(
      `SELECT DISTINCT pg_get_userbyid(c.relowner) AS owner FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'pgboss'`,
    );
    expect(owners.rows.map((r) => r.owner)).toEqual(["tickzy_app"]);
    const priv = await app.pool.query(
      "SELECT has_database_privilege(current_database(), 'CREATE') AS can_create",
    );
    expect(priv.rows[0].can_create).toBe(false);
    // re-running migrations keeps the install intact (idempotent)
    await migrate(testOwnerUrl());
    const version = await owner.query("SELECT count(*)::int AS n FROM pgboss.version");
    expect(version.rows[0].n).toBe(1);
    await app.close();
    await owner.end();
  });

  it("run with a NON-superuser owner, as on a managed production database (incl. the 0007 backfill under forced RLS)", async () => {
    // Simulates a managed DB: an owner with CREATEROLE that holds ADMIN on tickzy_app (as its creator would on PG16+)
    // but no SET membership, owning its own database. Needs a superuser test connection to set the scene.
    const admin = new pg.Client({ connectionString: testOwnerUrl() });
    await admin.connect();
    const {
      rows: [su],
    } = await admin.query("SELECT rolsuper FROM pg_roles WHERE rolname = current_user");
    if (!su.rolsuper) {
      await admin.end();
      return;
    } // cannot arrange roles without a superuser
    const db = "tickzy_nonsuper_test";
    await admin.query(`DROP DATABASE IF EXISTS ${db}`);
    await admin.query("DROP ROLE IF EXISTS tz_owner_nonsuper");
    await admin.query("CREATE ROLE tz_owner_nonsuper LOGIN PASSWORD 'x' NOSUPERUSER NOBYPASSRLS CREATEROLE");
    await admin.query("GRANT tickzy_app TO tz_owner_nonsuper WITH ADMIN TRUE, INHERIT FALSE, SET FALSE");
    await admin.query(`CREATE DATABASE ${db} OWNER tz_owner_nonsuper`);
    const url = new URL(testOwnerUrl());
    url.username = "tz_owner_nonsuper";
    url.password = "x";
    url.pathname = `/${db}`;
    try {
      // Apply everything up to 0006, create a workspace with no statuses, then apply 0007 (its backfill must reach it).
      const { readdir, mkdtemp, copyFile } = await import("node:fs/promises");
      const { tmpdir } = await import("node:os");
      const path = await import("node:path");
      const src = path.join(import.meta.dirname, "..", "migrations");
      const partial = await mkdtemp(path.join(tmpdir(), "tz-mig-"));
      for (const f of (await readdir(src)).filter((f) => f < "0007"))
        await copyFile(path.join(src, f), path.join(partial, f));
      await migrate(url.toString(), partial);
      const appUrl = new URL(url);
      appUrl.username = "tickzy_app";
      appUrl.password = process.env.TICKZY_APP_PASSWORD ?? "tickzy_app";
      const appClient = new pg.Client({ connectionString: appUrl.toString() });
      await appClient.connect();
      try {
        await appClient.query("BEGIN");
        await appClient.query("SELECT set_config('app.workspace_id', 'ws_01M83TJAQ8E484QYFY3QS2B7VM', true)");
        await appClient.query(
          "INSERT INTO workspaces (id, name, slug, issue_prefix) VALUES ('ws_01M83TJAQ8E484QYFY3QS2B7VM', 'Old', 'old', 'OLD')",
        );
        await appClient.query("COMMIT");
        const result = await migrate(url.toString());
        expect(result.applied[0]).toBe("0007_customers_and_taxonomy.sql"); // and every later migration
        await appClient.query("BEGIN");
        await appClient.query("SELECT set_config('app.workspace_id', 'ws_01M83TJAQ8E484QYFY3QS2B7VM', true)");
        const { rows } = await appClient.query("SELECT count(*)::int AS n FROM statuses WHERE is_default");
        await appClient.query("COMMIT");
        expect(rows[0].n).toBe(7);

        // ADR-031 regression: SECURITY DEFINER entry points must see rows although the owner is not a superuser
        // (FORCE RLS applies to owners; before 0013 these returned nothing on managed Postgres).
        await appClient.query("BEGIN");
        await appClient.query("SELECT set_config('app.workspace_id', 'ws_01M83TJAQ8E484QYFY3QS2B7VM', true)");
        await appClient.query(
          "INSERT INTO api_tokens (id, workspace_id, token_id, name, secret_hash, scopes) VALUES ('tok_01M83TJAQ8E484QYFY3QS2B7VM', 'ws_01M83TJAQ8E484QYFY3QS2B7VM', 'tokid', 'ci', '\\x00', ARRAY['issues:read'])",
        );
        await appClient.query("COMMIT");
        const lookup = await appClient.query("SELECT workspace_id FROM api_token_lookup('tokid')");
        expect(lookup.rows).toEqual([{ workspace_id: "ws_01M83TJAQ8E484QYFY3QS2B7VM" }]);
        const u1 = await appClient.query("SELECT upsert_user('usr_01M83TJAQ8E484QYFY3QS2B7VA', 'Owner@Example.com', 'A') AS id");
        const u2 = await appClient.query("SELECT upsert_user('usr_01M83TJAQ8E484QYFY3QS2B7VB', 'owner@example.com', 'B') AS id");
        expect(u2.rows[0].id).toBe(u1.rows[0].id); // the second call had to READ the existing user
        // …while the application role itself still sees nothing without a tenant context.
        const isolated = await appClient.query("SELECT count(*)::int AS n FROM api_tokens");
        expect(isolated.rows[0].n).toBe(0);
      } finally {
        await appClient.end();
      }
      const missing = await admin.query(
        `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity
           AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'definer_owner_access')`,
      );
      expect(missing.rows.map((r) => r.relname)).toEqual([]); // every RLS table admits the definer owner (ADR-031)
      const member = await admin.query("SELECT pg_has_role('tickzy_app', 'tz_owner_nonsuper', 'MEMBER') AS m");
      expect(member.rows[0].m).toBe(false); // so the owner policy never applies to the application role
      const forced = await admin.query(
        `SELECT bool_and(relforcerowsecurity) AS all_forced FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity`,
      );
      expect(forced.rows[0].all_forced).toBe(true);
    } finally {
      await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
      await admin.query("DROP OWNED BY tz_owner_nonsuper CASCADE").catch(() => undefined);
      await admin.query("DROP ROLE IF EXISTS tz_owner_nonsuper");
      await admin.end();
    }
  });

  it("run with an owner that is no superuser but holds BYPASSRLS, as on Neon: search keeps its index (T-606)", async () => {
    const admin = new pg.Client({ connectionString: testOwnerUrl() });
    await admin.connect();
    const { rows: [su] } = await admin.query("SELECT rolsuper FROM pg_roles WHERE rolname = current_user");
    if (!su.rolsuper) { await admin.end(); return; } // cannot arrange roles without a superuser
    const db = "tickzy_neonlike_test", role = "tz_owner_neonlike";
    const url = new URL(testOwnerUrl());
    url.username = role; url.password = "x"; url.pathname = `/${db}`;
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
      await admin.query(`DROP ROLE IF EXISTS ${role}`);
      await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD 'x' NOSUPERUSER CREATEDB CREATEROLE BYPASSRLS`);
      // What a role that created these two would hold on them.
      await admin.query(`GRANT tickzy_app, tickzy_system TO ${role} WITH ADMIN TRUE, INHERIT FALSE, SET FALSE`);
      await admin.query(`CREATE DATABASE ${db} OWNER ${role}`);
      await migrate(url.toString());
      const owner = new pg.Client({ connectionString: url.toString() });
      await owner.connect();
      try {
        const { rows: [r] } = await owner.query(
          "SELECT search_index_available() AS indexed, has_schema_privilege('tickzy_system', 'public', 'CREATE') AS can_create, pg_has_role('tickzy_app', 'tickzy_system', 'MEMBER') AS app_member");
        expect(r).toEqual({ indexed: true, can_create: false, app_member: false });
      } finally { await owner.end(); }
    } finally {
      await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
      await admin.query(`DROP OWNED BY ${role} CASCADE`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS ${role}`);
      await admin.end();
    }
  });
});
