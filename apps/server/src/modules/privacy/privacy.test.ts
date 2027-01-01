import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { newId } from "@tickzy/shared";
import { createDatabase, schema, withWorkspace } from "@tickzy/db";
import { testOwnerUrl } from "@tickzy/db/testing";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../app.ts";
import { auth, setupTestApp, testConfig } from "../../test-helpers.ts";
import { createFsStore, type ObjectStore } from "../../lib/storage.ts";
import { createPgBossQueue } from "../../jobs/queue.ts";
import { startWorker } from "../../worker.ts";
import { createDeliveryRegistry } from "../messages/delivery.ts";
import { recordInboundMessage } from "../messages/inbound.ts";
import { purgeFiles } from "../slack/files.ts";
import { runDueWorkspaceDeletions } from "./deletion.ts";
import { ERASED_PERSON_TITLE } from "./erase-contact.ts";
import { reapplyErasures } from "./reapply.ts";
import { csvCell, EXPORT_TABLES, NOT_EXPORTED, zipName } from "./export-workspace.ts";

/** T-608 (ADR-064): export, erasure of one person, deletion of a workspace. */
let t: Awaited<ReturnType<typeof setupTestApp>>;
let app: FastifyInstance;
let store: ObjectStore;
let dir = "";
let alice = ""; let bob = ""; let carol = ""; let ws = ""; let other = "";
const log = vi.fn();
// eslint-disable-next-line security/detect-non-literal-fs-filename -- files this test wrote under its own temporary folder
const read = (file: string) => readFile(file, "utf8");

async function newWorkspace(owner: string, name: string, slug: string) {
  const res = await app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(owner), payload: { name, slug, issue_prefix: "TST" } });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}
async function join(workspace: string, user: string, role: string) {
  await t.owner.query("INSERT INTO memberships (id, workspace_id, user_id, role) VALUES ($1, $2, $3, $4)", [newId("membership"), workspace, user, role]);
}
let n = 0;
const mail = (workspace: string, from: string, name: string, body: string, thread: string, title = "Help") => withWorkspace(t.database.db, { workspaceId: workspace }, (tx) => recordInboundMessage(tx, workspace, {
  channel: "email", threadKey: thread, externalId: `<m${++n}@globex.com>`, sender: { kind: "email", key: from, name }, body, title, trustSenderDomain: true, meta: { subject: title },
}));
const contactOf = async (email: string) => (await t.owner.query("SELECT contact_id FROM contact_identities WHERE external_key = $1", [email])).rows[0]?.contact_id as string;
async function attach(workspace: string, messageId: string, key: string, content: string, state = "clean") {
  await store.put(key, Buffer.from(content), "text/plain");
  await t.owner.query("INSERT INTO attachments (id, workspace_id, message_id, position, object_key, filename, mime, size, scan_state) VALUES ($1, $2, $3, 0, $4, $5, 'text/plain', $6, $7)",
    [newId("attachment"), workspace, messageId, key, "../in voice:1.txt", content.length, state]);
}
/** Every place in the database (public schema) whose row, as text, contains the needle. */
async function traces(needle: string): Promise<string[]> {
  const tables = (await t.owner.query("SELECT relname FROM pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace")).rows.map((r) => String(r.relname));
  const hits: string[] = [];
  for (const name of tables) {
    const r = await t.owner.query(`SELECT count(*)::int AS n FROM "${name}" x WHERE position(lower($1) IN lower(x::text)) > 0`, [needle]);
    if (r.rows[0].n > 0) hits.push(name);
  }
  return hits;
}

beforeAll(async () => {
  t = await setupTestApp();
  dir = await mkdtemp(path.join(tmpdir(), "tz-privacy-"));
  store = createFsStore(path.join(dir, "files"));
  app = await buildApp({ config: testConfig, database: t.database, email: t.email, files: store });
  alice = await t.createUser("alice@example.com");
  bob = await t.createUser("bob@example.com");
  carol = await t.createUser("carol@example.com");
  ws = await newWorkspace(alice, "Acme", "acme");
  other = await newWorkspace(carol, "Rival", "rival");
  await join(ws, bob, "agent");
});
afterAll(async () => { await app.close(); await t.teardown(); await rm(dir, { recursive: true, force: true }); });

describe("erase one person", () => {
  it("removes every trace of them and keeps the other customer's words, the team's work and the issue records", async () => {
    const own = await mail(ws, "hank@globex.com", "Hank Scorpio", "Hank here, my card was charged twice", "t-own", "Refund for Hank Scorpio");
    const shared = await mail(ws, "lisa@globex.com", "Lisa", "We cannot log in", "t-shared", "Login broken");
    const reply = await mail(ws, "hank@globex.com", "Hank Scorpio", "Same for me, says Hank", "t-shared");
    const key = `inbound/${ws.toLowerCase()}/abc/0`;
    await attach(ws, own.messageId, key, "Hank's invoice");
    // A team reply and an internal note that name him; a raw event with his address; one that is still waiting.
    const sent = await app.inject({ method: "POST", url: `/v1/issues/${own.issueId}/messages`, headers: auth(bob, ws), payload: { body: "Dear Hank Scorpio, refunded", visibility: "internal" } });
    expect(sent.statusCode).toBe(201);
    await t.owner.query("INSERT INTO inbound_events (id, workspace_id, channel, provider_event_id, payload, status) VALUES ($1, $2, 'email', 'e1', $3, 'processed'), ($4, $2, 'email', 'e2', $5, 'received'), ($6, $2, 'email', 'e3', $5, 'processed')",
      [newId("inboundEvent"), ws, JSON.stringify({ From: "Hank@Globex.com", TextBody: "x" }), newId("inboundEvent"), JSON.stringify({ From: "lisa@globex.com" }), newId("inboundEvent")]);
    await app.inject({ method: "PATCH", url: `/v1/issues/${own.issueId}`, headers: auth(bob, ws), payload: { title: "Double charge, Hank Scorpio", version: (await app.inject({ url: `/v1/issues/${own.issueId}`, headers: auth(bob, ws) })).json().version } });
    const hank = await contactOf("hank@globex.com");
    await t.owner.query("INSERT INTO ai_actions (id, workspace_id, issue_id, route, provider, model, input_refs, status, result, cost_nano_usd, day) VALUES ($1, $2, $3, 'summary', 'fake', 'm', $4, 'succeeded', $5, 0, current_date)",
      [newId("aiAction"), ws, own.issueId, [own.messageId], JSON.stringify({ summary: "Hank Scorpio was charged twice" })]);

    // Agents may not; nor may another workspace's admin, who learns nothing.
    expect((await app.inject({ method: "POST", url: `/v1/contacts/${hank}/erase`, headers: auth(bob, ws), payload: { confirm: true } })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: `/v1/contacts/${hank}/erase`, headers: auth(carol, other), payload: { confirm: true } })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: `/v1/contacts/${hank}/erase`, headers: auth(alice, ws), payload: {} })).statusCode).toBe(422);
    expect(await traces("scorpio")).not.toEqual([]);

    const res = await app.inject({ method: "POST", url: `/v1/contacts/${hank}/erase`, headers: auth(alice, ws), payload: { confirm: true } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ messages: 3, files: 1, issues: 1, identities: 1, events: 1 });
    for (const needle of ["scorpio", "hank"]) expect(await traces(needle)).toEqual([]);

    const mine = (await app.inject({ url: `/v1/issues/${own.issueId}`, headers: auth(bob, ws) })).json();
    expect(mine.title).toBe(ERASED_PERSON_TITLE);
    const theirs = (await app.inject({ url: `/v1/issues/${shared.issueId}`, headers: auth(bob, ws) })).json();
    expect(theirs.title).toBe("Login broken");
    const kept = await t.owner.query("SELECT id, body_text, meta FROM messages WHERE issue_id = $1 ORDER BY created_at", [shared.issueId]);
    expect(kept.rows.map((r) => r.body_text)).toEqual(["We cannot log in", ""]);
    expect(kept.rows[1]).toMatchObject({ id: reply.messageId, meta: { erased: "contact_erased" } });
    // The timeline says that something was removed.
    const timeline = (await app.inject({ url: `/v1/issues/${own.issueId}/timeline`, headers: auth(bob, ws) })).json();
    expect(JSON.stringify(timeline)).toContain("contact_erased");
    // The waiting event and the one about Lisa stay.
    expect((await t.owner.query("SELECT provider_event_id FROM inbound_events WHERE workspace_id = $1 ORDER BY 1", [ws])).rows.map((r) => r.provider_event_id)).toEqual(["e2", "e3"]);
    // The file goes through the worker's queue; only this workspace's own files can be named.
    const job = (await t.owner.query("SELECT payload FROM outbox WHERE type = 'attachment.purge_requested' ORDER BY id DESC LIMIT 1")).rows[0].payload;
    expect(job).toEqual({ keys: [key] });
    await purgeFiles(store, { workspaceId: other, payload: job });
    expect(await store.get(key)).not.toBeNull();
    await purgeFiles(store, { workspaceId: ws, payload: job });
    expect(await store.get(key)).toBeNull();
    expect((await t.owner.query("SELECT kind, workspace_id, contact_id FROM erasure_log")).rows).toEqual([{ kind: "contact", workspace_id: ws, contact_id: hank }]);
    const audit = await t.owner.query("SELECT actor_id, metadata FROM audit_log WHERE action = 'contact.erased'");
    expect(audit.rows).toEqual([{ actor_id: alice, metadata: { messages: 3, files: 1, issues: 1, identities: 1, events: 1 } }]);
  });

  it("someone who writes again after the erasure is a new person, also as an answer to the old email", async () => {
    const before = (await t.owner.query("SELECT id FROM contacts WHERE name = '' AND workspace_id = $1", [ws])).rows.map((r) => r.id);
    const again = await mail(ws, "hank@globex.com", "H.", "Hello again", "t-own");
    const now = await contactOf("hank@globex.com");
    expect(before).not.toContain(now);
    expect((await t.owner.query("SELECT count(*)::int AS n FROM messages WHERE issue_id = $1", [again.issueId])).rows[0].n).toBe(1);
  });
});

describe("export one person", () => {
  it("gives what they wrote and the answers, not the internal notes or another customer's words; admins only", async () => {
    const first = await mail(ws, "marge@globex.com", "Marge", "Is my data safe?", "t-marge", "Question");
    await mail(ws, "ned@globex.com", "Ned", "Ned's private words", "t-marge");
    await app.inject({ method: "POST", url: `/v1/issues/${first.issueId}/messages`, headers: auth(bob, ws), payload: { body: "secret remark", visibility: "internal" } });
    const marge = await contactOf("marge@globex.com");
    expect((await app.inject({ url: `/v1/contacts/${marge}/export`, headers: auth(bob, ws) })).statusCode).toBe(403);
    expect((await app.inject({ url: `/v1/contacts/${marge}/export`, headers: auth(carol, other) })).statusCode).toBe(404);
    const res = await app.inject({ url: `/v1/contacts/${marge}/export`, headers: auth(alice, ws) });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-disposition"]).toContain("attachment");
    const data = res.json();
    expect(data).toMatchObject({ workspace: "Acme", contact: { name: "Marge" }, identities: [{ kind: "email", value: "marge@globex.com" }], internal_notes_not_included: 1 });
    expect(data.messages.map((m: { text: string }) => m.text)).toEqual(["Is my data safe?"]);
    expect(res.body).not.toContain("secret remark");
    expect(res.body).not.toContain("Ned");
  });
});

describe("export a workspace", () => {
  it("every tenant table is exported or has a reason not to be, and no exported column is a credential", async () => {
    const tables = (await t.owner.query("SELECT DISTINCT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'workspace_id'")).rows.map((r) => String(r.table_name));
    const known = new Set([...EXPORT_TABLES.map((x) => x.table), ...Object.keys(NOT_EXPORTED)]);
    expect(tables.filter((x) => !known.has(x))).toEqual([]);
    expect(Object.keys(NOT_EXPORTED).filter((x) => !tables.includes(x))).toEqual([]);
    for (const x of EXPORT_TABLES) expect(x.columns.filter((c) => /token|secret|hash|_enc$|credential/.test(c) && !["input_tokens", "output_tokens"].includes(c)), x.table).toEqual([]);
  });

  it("is a readable ZIP with the workspace's rows and files and nothing of another workspace", async () => {
    await mail(other, "spy@rival.com", "Spy", "RIVAL-ONLY", "t-rival");
    const m = await mail(ws, "milhouse@globex.com", "Milhouse", "=HYPERLINK(\"http://evil\")", "t-file", "With a file");
    await attach(ws, m.messageId, `inbound/${ws.toLowerCase()}/def/0`, "file body");
    const infected = await mail(ws, "milhouse@globex.com", "Milhouse", "another", "t-file");
    await attach(ws, infected.messageId, `inbound/${ws.toLowerCase()}/def/1`, "BADFILE", "infected");
    // More rows than one page.
    await t.owner.query("INSERT INTO contacts (id, workspace_id, name) SELECT 'con_' || gen_ulid(), $1, 'bulk ' || g FROM generate_series(1, 1201) g", [ws]);

    expect((await app.inject({ url: "/v1/workspaces/current/export", headers: auth(bob, ws) })).statusCode).toBe(403);
    expect((await app.inject({ url: `/v1/workspaces/current/export?workspace_id=${ws}`, headers: auth(carol) })).statusCode).toBe(404);
    expect((await app.inject({ url: `/v1/workspaces/current/export?workspace_id=${ws}`, headers: { ...auth(alice), "sec-fetch-site": "cross-site" } })).statusCode).toBe(403);
    const res = await app.inject({ url: `/v1/workspaces/current/export?workspace_id=${ws}`, headers: auth(alice) });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/zip");
    const file = path.join(dir, "export.zip");
    const outDir = path.join(dir, "out");
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- this test's own temporary folder
    await writeFile(file, res.rawPayload);
    execFileSync("unzip", ["-tqq", file]);
    execFileSync("unzip", ["-qq", file, "-d", outDir]);
    const json = async (name: string) => JSON.parse(await read(path.join(outDir, "data", `${name}.json`))) as Record<string, unknown>[];
    for (const x of EXPORT_TABLES) expect(Array.isArray(await json(x.table)), x.table).toBe(true);
    const contacts = await json("contacts");
    expect(contacts.filter((c) => String(c.name).startsWith("bulk"))).toHaveLength(1201);
    expect(new Set(contacts.map((c) => c.id)).size).toBe(contacts.length);
    expect((await json("members")).map((x) => x.email).sort()).toEqual(["alice@example.com", "bob@example.com"]);
    const messages = await json("messages");
    expect(messages.find((x) => x.id === m.messageId)).toMatchObject({ body_text: "=HYPERLINK(\"http://evil\")", created_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });
    expect(await read(path.join(outDir, "csv", "messages.csv"))).toContain("\"'=HYPERLINK(\"\"http://evil\"\")\"");
    expect(await read(path.join(outDir, "files", m.messageId, "0-__in voice_1.txt"))).toBe("file body");
    expect(res.rawPayload.includes("BADFILE")).toBe(false);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- this test's own temporary folder
    for (const e of await readdir(outDir, { recursive: true, withFileTypes: true })) {
      if (e.isFile()) expect(await read(path.join(e.parentPath, e.name)), e.name).not.toMatch(/RIVAL-ONLY|spy@rival|carol@example/);
    }
  });

  it("breaks the download off when something fails, and can be started again", async () => {
    const broken: ObjectStore = { ...store, kind: "fs", get: async () => { throw new Error("storage down"); } };
    const app2 = await buildApp({ config: testConfig, database: t.database, email: t.email, files: broken });
    await app2.listen({ port: 0, host: "127.0.0.1" });
    const url = `http://127.0.0.1:${(app2.server.address() as { port: number }).port}/v1/workspaces/current/export`;
    const get = () => fetch(url, { headers: auth(alice, ws) }).then((r) => r.arrayBuffer());
    await expect(get()).rejects.toThrow();
    await expect(get()).rejects.toThrow(); // not "already being downloaded"
    await app2.close();
  });

  it("names and cells are safe", () => {
    expect(zipName("../../etc/passwd")).toBe("__.._etc_passwd");
    expect(csvCell("+1")).toBe("'+1");
    expect(csvCell(-1)).toBe("-1");
    expect(csvCell('a "b", c')).toBe('"a ""b"", c"');
  });
});

describe("delete a workspace", () => {
  const due = () => t.owner.query("UPDATE workspaces SET delete_after = now() - interval '1 minute' WHERE id = $1", [ws]);
  const run = (files: ObjectStore | null = store) => runDueWorkspaceDeletions(t.database.db, { files, slack: null, postmarkAccount: null, log });
  const request = (user: string, name: string) => app.inject({ method: "POST", url: "/v1/workspaces/current/deletion", headers: auth(user, ws), payload: { confirm_name: name } });

  it("needs an admin and the exact name, tells every admin, and can be cancelled", async () => {
    expect((await request(bob, "Acme")).statusCode).toBe(403);
    expect((await request(alice, "acme")).statusCode).toBe(422);
    const token = (await app.inject({ method: "POST", url: "/v1/api-tokens", headers: auth(alice, ws), payload: { name: "Ops", scopes: ["workspace:manage"], expires_in_days: 30 } })).json().token as string;
    expect((await app.inject({ method: "POST", url: "/v1/workspaces/current/deletion", headers: { authorization: `Bearer ${token}` }, payload: { confirm_name: "Acme" } })).statusCode).toBe(403);
    t.email.sent.length = 0;
    const ok = await request(alice, "Acme");
    expect(ok.statusCode).toBe(201);
    const days = (Date.parse(ok.json().delete_after) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(13.9); expect(days).toBeLessThan(14.1);
    expect(t.email.sent.map((m) => m.to)).toEqual(["alice@example.com"]);
    expect((await request(alice, "Acme")).statusCode).toBe(409);
    expect((await app.inject({ url: "/v1/workspaces/current", headers: auth(bob, ws) })).json().delete_after).toBe(ok.json().delete_after);
    expect(await run()).toBe(0); // not due yet
    expect((await app.inject({ method: "DELETE", url: "/v1/workspaces/current/deletion", headers: auth(alice, ws) })).statusCode).toBe(204);
    expect((await app.inject({ url: "/v1/workspaces/current", headers: auth(bob, ws) })).json().delete_after).toBeNull();
    expect((await app.inject({ method: "DELETE", url: "/v1/workspaces/current/deletion", headers: auth(alice, ws) })).statusCode).toBe(409);
  });

  it("the app role cannot delete a workspace by itself, due or not", async () => {
    await expect(withWorkspace(t.database.db, { workspaceId: ws }, (tx) => tx.delete(schema.workspaces))).rejects.toThrow();
    expect((await t.database.db.execute(sql`SELECT delete_due_workspace(${ws}) AS done`)).rows[0]!.done).toBe(false);
    await expect(t.database.db.execute(sql`SELECT * FROM erasure_log`)).rejects.toThrow();
  });

  it("when due: nothing is forgotten while storage is down; then rows, files and single-workspace users are gone, others untouched", async () => {
    await join(other, bob, "agent"); // bob also works elsewhere: he keeps his account
    await store.put(`slack/${ws.toLowerCase()}/chc_x/att_x`, Buffer.from("x"), "text/plain");
    await store.put(`inbound/${other.toLowerCase()}/keep/0`, Buffer.from("x"), "text/plain");
    await request(alice, "Acme");
    await due();
    expect((await app.inject({ method: "DELETE", url: "/v1/workspaces/current/deletion", headers: auth(alice, ws) })).statusCode).toBe(409); // too late
    const down: ObjectStore = { ...store, kind: "fs", deletePrefix: async () => { throw new Error("storage down"); } };
    expect(await run(down)).toBe(0);
    expect((await t.owner.query("SELECT 1 FROM workspaces WHERE id = $1", [ws])).rowCount).toBe(1);

    expect(await run()).toBe(1);
    expect(await traces(ws)).toEqual(["erasure_log"]);
    for (const needle of ["marge", "milhouse", "alice@example.com"]) expect(await traces(needle)).toEqual([]);
    expect(await store.get(`slack/${ws.toLowerCase()}/chc_x/att_x`)).toBeNull();
    expect(await store.get(`inbound/${ws.toLowerCase()}/def/0`)).toBeNull();
    expect(await store.get(`inbound/${other.toLowerCase()}/keep/0`)).not.toBeNull();
    expect((await t.owner.query("SELECT email FROM users ORDER BY 1")).rows.map((r) => r.email)).toEqual(["bob@example.com", "carol@example.com"]);
    expect(await traces("RIVAL-ONLY")).toEqual(["messages"]);
    expect(await run()).toBe(0);
    expect((await app.inject({ url: "/v1/workspaces/current", headers: auth(bob, ws) })).statusCode).toBe(404);
  });

  it("the worker does it, and forgets expired sessions and old sign-in links (ADR-021)", async () => {
    const doomed = await newWorkspace(carol, "Doomed", "doomed");
    await t.owner.query("UPDATE workspaces SET deletion_requested_at = now() - interval '15 days', delete_after = now() - interval '1 day' WHERE id = $1", [doomed]);
    await t.owner.query("INSERT INTO sessions (id, user_id, secret_hash, expires_at) VALUES ('old', $1, 'x', now() - interval '1 hour'), ('live', $1, 'x', now() + interval '1 day')", [carol]);
    await t.owner.query("INSERT INTO login_tokens (id, email, secret_hash, created_at, expires_at) VALUES ('old', 'someone@example.com', 'x', now() - interval '2 days', now() - interval '1 day')");
    const worker = await startWorker({ database: t.database, queue: createPgBossQueue(t.appUrl), channels: createDeliveryRegistry(), files: { store, scanner: null }, log });
    try {
      await vi.waitFor(async () => {
        expect((await t.owner.query("SELECT 1 FROM workspaces WHERE id = $1", [doomed])).rowCount).toBe(0);
        expect((await t.owner.query("SELECT id FROM sessions")).rows).toEqual([{ id: "live" }]);
        expect((await t.owner.query("SELECT id FROM login_tokens")).rows).toEqual([]);
      }, { timeout: 15_000, interval: 200 });
    } finally { await worker.stop(); }
  });

  it("after a restore, what was erased since the backup is erased again, once", async () => {
    // The "restored" database is this one: a person and a workspace that the other database's log says were erased.
    const back = await newWorkspace(carol, "Back", "back");
    await mail(other, "apu@kwik.example", "Apu", "I am back", "t-apu", "Apu's issue");
    const apu = await contactOf("apu@kwik.example");
    const entries = [
      { kind: "contact" as const, workspace_id: other, contact_id: apu }, { kind: "contact" as const, workspace_id: other, contact_id: apu },
      { kind: "contact" as const, workspace_id: other, contact_id: "con_01JD0000000000000000000000" }, // created after the backup
      { kind: "workspace" as const, workspace_id: back, contact_id: null },
      { kind: "contact" as const, workspace_id: back, contact_id: "con_01JD0000000000000000000001" },
    ];
    const owner = createDatabase(testOwnerUrl(), { max: 1 });
    const again = (files: ObjectStore) => reapplyErasures({ app: t.database.db, owner: owner.db }, entries, { files, slack: null, postmarkAccount: null, log });
    try {
      const down: ObjectStore = { ...store, kind: "fs", deletePrefix: async () => { throw new Error("storage down"); } };
      expect(await again(down)).toEqual({ contacts: 1, workspaces: 0, left: [back] });
      expect(await again(store)).toEqual({ contacts: 0, workspaces: 1, left: [] });
      expect(await again(store)).toEqual({ contacts: 0, workspaces: 0, left: [] });
    } finally { await owner.close(); }
    expect(await traces("apu")).toEqual([]);
    expect((await t.owner.query("SELECT 1 FROM workspaces WHERE id = $1", [other])).rowCount).toBe(1);
  });
});
