import { afterAll, beforeAll, describe, expect, it } from "vitest";
import net from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { schema, withWorkspace } from "@tickzy/db";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../app.ts";
import { loadConfig } from "../../config.ts";
import { auth, setupTestApp, testConfig } from "../../test-helpers.ts";
import { createIngestRegistry } from "../ingest/channel.ts";
import { processInboundEvent } from "../ingest/processor.ts";
import { postmarkInboundChannel, safeFilename } from "../email/inbound-channel.ts";
import type { PostmarkInbound } from "../email/parse.ts";
import { createFsStore, createS3Store, inboundFilesPrefix, type ObjectStore } from "../../lib/storage.ts";
import { createClamdScanner, sniffType, type Scanner } from "../../lib/scanner.ts";
import { scanAttachment } from "./scan.ts";

/** T-302b-2a (ADR-036): attachment bytes → object storage at ingest, records + virus scan in the worker. */
const DOMAIN = "inbound.tickzy.test";
const USER = "postmark-inbound";
const PASS = "a-very-long-random-webhook-password-123";
const basic = `Basic ${Buffer.from(`${USER}:${PASS}`).toString("base64")}`;
// The EICAR anti-virus test string, assembled at runtime so no file in the repository trips a scanner.
const EICAR = Buffer.from(["X5O!P%@AP[4\\PZX54(P^)7CC)7}$", "EICAR-STANDARD-ANTIVIRUS-", "TEST-FILE!$H+H*"].join(""));
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("rest-of-png")]);
const ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("zip-body")]);

/** A clamd stand-in speaking the real INSTREAM protocol (length-prefixed chunks, zero terminator). */
let clamdMode: "normal" | "error" = "normal";
const fakeClamd = net.createServer((sock) => {
  let buf = Buffer.alloc(0);
  sock.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    const cmd = "zINSTREAM\0";
    if (buf.length < cmd.length) return;
    if (buf.subarray(0, cmd.length).toString() !== cmd) { sock.end("UNKNOWN COMMAND\0"); return; }
    let off = cmd.length;
    const parts: Buffer[] = [];
    while (off + 4 <= buf.length) {
      const len = buf.readUInt32BE(off);
      if (len === 0) {
        const data = Buffer.concat(parts);
        sock.end(clamdMode === "error" ? "INSTREAM size limit exceeded. ERROR\0" : data.includes(EICAR) ? "stream: Eicar-Test-Signature FOUND\0" : "stream: OK\0");
        return;
      }
      if (off + 4 + len > buf.length) return;
      parts.push(buf.subarray(off + 4, off + 4 + len));
      off += 4 + len;
    }
  });
});

let t: Awaited<ReturnType<typeof setupTestApp>>;
let app: FastifyInstance;
let dir: string;
let store: ObjectStore;
let scanner: Scanner;
let alice: string; let ws: string; let other: string; let address = "";
let ingest: ReturnType<typeof createIngestRegistry>;
let seq = 0;
const FILES = "http://files.tickzy.test";
const CONFIG = { ...testConfig, INBOUND_EMAIL_DOMAIN: DOMAIN, FILES_ORIGIN: FILES, FILES_SIGNING_SECRET: "test-file-link-secret-0123456789abcdef" };

const b64 = (b: Buffer) => b.toString("base64");
function mail(attachments: PostmarkInbound["Attachments"], over: Partial<PostmarkInbound> = {}, messageId = `<att-${++seq}-${Date.now()}@globex.com>`): PostmarkInbound {
  return {
    MessageID: `pm-att-${seq}-${Date.now()}`, FromFull: { Email: "hank@globex.com", Name: "Hank" }, OriginalRecipient: address,
    Subject: `Files ${seq}`, TextBody: "See attached.", Headers: [{ Name: "Message-ID", Value: messageId }, { Name: "X-Spam-Tests", Value: "DKIM_VALID_AU" }],
    Attachments: attachments, ...over,
  };
}
async function deliver(p: PostmarkInbound) {
  const res = await app.inject({ method: "POST", url: "/ingest/email", payload: JSON.stringify(p), headers: { "content-type": "application/json", authorization: basic } });
  expect(res.statusCode).toBe(200);
  const pending = await t.owner.query("SELECT id, workspace_id FROM inbound_events WHERE status = 'received' ORDER BY received_at");
  for (const ev of pending.rows) await processInboundEvent(t.database.db, ingest, { workspaceId: ev.workspace_id, inboundEventId: ev.id, finalAttempt: true }, () => undefined, store);
  return res.json();
}
const rowsFor = async (subject: string) => {
  const r = await t.owner.query("SELECT a.* FROM attachments a JOIN messages m ON m.id = a.message_id WHERE m.meta->>'subject' = $1 ORDER BY a.position", [subject]);
  return r.rows;
};

beforeAll(async () => {
  await new Promise<void>((r) => fakeClamd.listen(0, "127.0.0.1", () => r()));
  dir = await mkdtemp(path.join(tmpdir(), "tickzy-files-"));
  store = createFsStore(dir);
  scanner = createClamdScanner({ host: "127.0.0.1", port: (fakeClamd.address() as net.AddressInfo).port, chunkBytes: 5 });
  ingest = createIngestRegistry([postmarkInboundChannel({ inboundDomain: DOMAIN, username: USER, password: PASS, attachments: { store: true, scanner: true } })]);
  t = await setupTestApp();
  app = await buildApp({ config: CONFIG, database: t.database, email: t.email, ingest, files: store });
  alice = await t.createUser("alice@example.com");
  const mk = async (slug: string, prefix: string) => (await app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: slug, slug, issue_prefix: prefix } })).json().id as string;
  ws = await mk("acme", "ACME");
  other = await mk("other", "OTH");
  address = (await app.inject({ method: "POST", url: "/v1/channels/email/addresses", headers: auth(alice, ws), payload: { name: "Support" } })).json().address;
});
afterAll(async () => { await app.close(); await t.teardown(); fakeClamd.close(); await rm(dir, { recursive: true, force: true }); });

describe("import at ingest + records in the worker", () => {
  it("stores bytes at deterministic keys (never in Postgres), records each file, queues the scan", async () => {
    const p = mail([
      { Name: "screenshot.png", ContentType: "image/png", Content: b64(PNG), ContentLength: PNG.length, ContentID: "<ii_shot1>" },
      { Name: "../../etc/invoice\u0000.txt", ContentType: "text/plain", Content: b64(EICAR), ContentLength: EICAR.length },
      { Name: "logs.zip", ContentType: "text/html", Content: b64(ZIP), ContentLength: ZIP.length },
    ]);
    await deliver(p);
    const rows = await rowsFor(p.Subject!);
    expect(rows.map((r) => [r.position, r.filename, r.mime, Number(r.size), r.content_id, r.inline, r.scan_state])).toEqual([
      [0, "screenshot.png", "image/png", PNG.length, "ii_shot1", true, "pending"],
      [1, "invoice.txt", "text/plain", EICAR.length, null, false, "pending"],
      [2, "logs.zip", "text/html", ZIP.length, null, false, "pending"],
    ]);
    const prefix = inboundFilesPrefix(ws, "email", p.MessageID!);
    expect(rows.map((r) => r.object_key)).toEqual([0, 1, 2].map((i) => `${prefix}/${i}`));
    expect(await store.get(`${prefix}/0`)).toEqual(PNG);
    const stored = await t.owner.query("SELECT payload::text AS p FROM inbound_events WHERE provider_event_id = $1", [p.MessageID]);
    expect(stored.rows[0].p).not.toContain(b64(EICAR));
    expect(stored.rows[0].p).toContain('"TickzyStoredBytes": 8'.replace(" 8", ` ${PNG.length}`));
    const events = await t.owner.query("SELECT payload FROM outbox WHERE type = 'attachment.received' AND payload->>'attachment_id' = ANY($1)", [rows.map((r) => r.id)]);
    expect(events.rows).toHaveLength(3);
  });

  it("the scan job: clean files get their real type and hash; malware is deleted and marked infected", async () => {
    const rows = await rowsFor(`Files ${seq}`);
    const outcomes = [];
    for (const r of rows) outcomes.push(await scanAttachment(t.database.db, store, scanner, { workspaceId: ws, attachmentId: r.id, finalAttempt: false }, () => undefined));
    expect(outcomes).toEqual(["clean", "infected", "clean"]);
    const after = await rowsFor(`Files ${seq}`);
    expect(after.map((r) => [r.scan_state, r.detected_type])).toEqual([["clean", "image/png"], ["infected", null], ["clean", "application/zip"]]);
    expect(after[1].scan_detail).toBe("Malware detected: Eicar-Test-Signature");
    expect(await store.get(after[1].object_key)).toBeNull(); // the infected bytes are gone
    expect(after[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(await scanAttachment(t.database.db, store, scanner, { workspaceId: ws, attachmentId: after[0].id, finalAttempt: false }, () => undefined)).toBe("skipped"); // idempotent
  });

  it("scanner errors are retried; after the last attempt the file is marked error (never downloadable)", async () => {
    const p = mail([{ Name: "big.bin", ContentType: "application/octet-stream", Content: b64(Buffer.from("x".repeat(100))), ContentLength: 100 }]);
    await deliver(p);
    const [row] = await rowsFor(p.Subject!);
    clamdMode = "error";
    try {
      await expect(scanAttachment(t.database.db, store, scanner, { workspaceId: ws, attachmentId: row.id, finalAttempt: false }, () => undefined)).rejects.toThrow(/clamd: INSTREAM size limit exceeded/);
      expect((await rowsFor(p.Subject!))[0].scan_state).toBe("pending");
      expect(await scanAttachment(t.database.db, store, scanner, { workspaceId: ws, attachmentId: row.id, finalAttempt: true }, () => undefined)).toBe("error");
      expect((await rowsFor(p.Subject!))[0]).toMatchObject({ scan_state: "error", scan_detail: "The file could not be virus-scanned." });
    } finally { clamdMode = "normal"; }
  });

  it("a Postmark redelivery overwrites the same objects; the same email under a new Postmark id is ignored and its files removed", async () => {
    const p = mail([{ Name: "a.txt", ContentType: "text/plain", Content: b64(Buffer.from("one")), ContentLength: 3 }]);
    await deliver(p);
    expect(await deliver(p)).toEqual({ ok: true, duplicate: true });
    expect(await rowsFor(p.Subject!)).toHaveLength(1);
    const again = { ...p, MessageID: `${p.MessageID}-redelivered` };
    await deliver(again);
    const ev = await t.owner.query("SELECT status FROM inbound_events WHERE provider_event_id = $1", [again.MessageID]);
    expect(ev.rows[0].status).toBe("ignored");
    expect(await store.get(`${inboundFilesPrefix(ws, "email", again.MessageID!)}/0`)).toBeNull();
    expect(await store.get(`${inboundFilesPrefix(ws, "email", p.MessageID!)}/0`)).toEqual(Buffer.from("one"));
    expect(await rowsFor(p.Subject!)).toHaveLength(1);
  });

  it("over the limits (more than 50 files, empty content) → recorded as not stored, with the reason", async () => {
    const many = Array.from({ length: 52 }, (_, i) => ({ Name: `f${i}.txt`, ContentType: "text/plain", Content: b64(Buffer.from(`f${i}`)), ContentLength: 2 }));
    many[3] = { Name: "empty.txt", ContentType: "text/plain", Content: "", ContentLength: 0 };
    const p = mail(many);
    await deliver(p);
    const rows = await rowsFor(p.Subject!);
    expect(rows).toHaveLength(52);
    expect(rows.filter((r) => r.scan_state === "pending")).toHaveLength(49);
    expect(rows[3]).toMatchObject({ scan_state: "not_stored", object_key: null, scan_detail: "The file was empty or too large (25 MB limit)." });
    expect(rows[51]).toMatchObject({ scan_state: "not_stored", scan_detail: "More than 50 files in one message." });
  });

  it("without storage the files are listed as not stored; without a scanner (development) they are unscanned", async () => {
    for (const [cfg, expected] of [[{ store: false, scanner: false }, ["not_stored", "File storage is not configured."]], [{ store: true, scanner: false }, ["unscanned", null]]] as const) {
      ingest = createIngestRegistry([postmarkInboundChannel({ inboundDomain: DOMAIN, username: USER, password: PASS, attachments: cfg })]);
      await app.close();
      app = await buildApp({ config: CONFIG, database: t.database, email: t.email, ingest, files: cfg.store ? store : null });
      const p = mail([{ Name: "x.txt", ContentType: "text/plain", Content: b64(Buffer.from("x")), ContentLength: 1 }]);
      await deliver(p);
      expect((await rowsFor(p.Subject!)).map((r) => [r.scan_state, r.scan_detail])).toEqual([expected]);
    }
  });

  it("attachments are tenant-isolated (RLS)", async () => {
    const [mine] = await t.owner.query("SELECT id FROM attachments WHERE workspace_id = $1 LIMIT 1", [ws]).then((r) => r.rows);
    const fromOther = await withWorkspace(t.database.db, { workspaceId: other }, (tx) => tx.select().from(schema.attachments).where(eq(schema.attachments.id, mine.id)));
    expect(fromOther).toEqual([]);
    const fromOwn = await withWorkspace(t.database.db, { workspaceId: ws }, (tx) => tx.select().from(schema.attachments).where(eq(schema.attachments.id, mine.id)));
    expect(fromOwn).toHaveLength(1);
    await expect(withWorkspace(t.database.db, { workspaceId: other }, (tx) => tx.insert(schema.attachments).values({
      id: "att_01JXTEST000000000000000000", workspaceId: ws, messageId: "msg_x", filename: "x", mime: "x", size: 1, objectKey: "k/1", scanState: "pending",
    }))).rejects.toThrow();
  });
});

describe("downloads from the separate files origin (T-302b-2b, SEC-14)", () => {
  const fetchFile = (url: string, host = "files.tickzy.test") => app.inject({ url: new URL(url).pathname + new URL(url).search, headers: { host } });
  const timelineFiles = async (subject: string) => {
    const [row] = (await rowsFor(subject));
    const m = await t.owner.query("SELECT issue_id FROM messages WHERE id = $1", [row.message_id]);
    const tl = (await app.inject({ url: `/v1/issues/${m.rows[0].issue_id}/timeline`, headers: auth(alice, ws) })).json();
    return tl.data.find((i: { kind: string; id: string }) => i.kind === "message" && i.id === row.message_id).message.attachments;
  };
  let files: { name: string; state: string; download_url: string | null; inline_url: string | null }[] = [];

  it("the timeline links only clean files; inline only for byte-verified images; infected and pending files have no link", async () => {
    await app.close();
    ingest = createIngestRegistry([postmarkInboundChannel({ inboundDomain: DOMAIN, username: USER, password: PASS, attachments: { store: true, scanner: true } })]);
    app = await buildApp({ config: CONFIG, database: t.database, email: t.email, ingest, files: store });
    const p = mail([
      { Name: "screenshot.png", ContentType: "image/png", Content: b64(PNG), ContentLength: PNG.length, ContentID: "<ii_dl>" },
      { Name: "évil \"name\".html", ContentType: "text/html", Content: b64(Buffer.from("<script>alert(1)</script>")), ContentLength: 25 },
      { Name: "virus.txt", ContentType: "text/plain", Content: b64(EICAR), ContentLength: EICAR.length },
      { Name: "fake.png", ContentType: "image/png", Content: b64(Buffer.from("<svg onload=alert(1)>")), ContentLength: 21, ContentID: "<ii_fake>" },
    ], { Subject: "Downloads" });
    await deliver(p);
    expect((await timelineFiles("Downloads")).map((f: { state: string; download_url: string | null }) => [f.state, f.download_url])).toEqual([["pending", null], ["pending", null], ["pending", null], ["pending", null]]);
    for (const r of await rowsFor("Downloads")) await scanAttachment(t.database.db, store, scanner, { workspaceId: ws, attachmentId: r.id, finalAttempt: false }, () => undefined);
    files = await timelineFiles("Downloads");
    expect(files.map((f) => [f.name, f.state, !!f.download_url, !!f.inline_url])).toEqual([
      ["screenshot.png", "clean", true, true], ['évil "name".html', "clean", true, false], ["virus.txt", "infected", false, false], ["fake.png", "clean", true, false],
    ]);
    expect(files[0]!.download_url!.startsWith(`${FILES}/files/`)).toBe(true);
    const scanned = await t.owner.query("SELECT payload FROM outbox WHERE type = 'attachment.scanned' AND payload->>'message_id' = (SELECT message_id FROM attachments WHERE filename = 'virus.txt' ORDER BY created_at DESC LIMIT 1)");
    expect(scanned.rows.length).toBeGreaterThanOrEqual(4); // realtime: the open timeline refreshes
    expect(scanned.rows[0].payload.issue_id).toMatch(/^iss_/);
  });

  it("downloads are forced (octet-stream, attachment, sandbox CSP, nosniff); only verified images render inline", async () => {
    const html = await fetchFile(files[1]!.download_url!);
    expect(html.statusCode).toBe(200);
    expect(html.body).toBe("<script>alert(1)</script>");
    expect(html.headers).toMatchObject({
      "content-type": "application/octet-stream", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox",
      "cross-origin-resource-policy": "same-origin", "cache-control": "private, max-age=300",
    });
    expect(html.headers["content-disposition"]).toBe(`attachment; filename="_vil _name_.html"; filename*=UTF-8''%C3%A9vil%20%22name%22.html`);
    const img = await fetchFile(files[0]!.inline_url!);
    expect(img.headers["content-type"]).toBe("image/png");
    expect(img.headers["content-disposition"]).toMatch(/^inline; /);
    expect(img.headers["cross-origin-resource-policy"]).toBe("cross-origin"); // embedded by the app, a different site
    expect(img.rawPayload).toEqual(PNG);
    expect((await fetchFile(files[3]!.download_url!)).headers["content-type"]).toBe("application/octet-stream"); // declared png, bytes are not
  });

  it("tampered, expired or misplaced links are refused; the files host serves nothing else and the API host serves no files", async () => {
    const url = new URL(files[1]!.download_url!);
    const token = url.searchParams.get("t")!;
    const [body, sig] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body!, "base64url").toString()), k: "inbound/other/secret/0" })).toString("base64url");
    expect((await app.inject({ url: `/files/f?t=${forged}.${sig}`, headers: { host: "files.tickzy.test" } })).statusCode).toBe(404);
    expect((await app.inject({ url: `/files/f?t=${body}.${"A".repeat(43)}`, headers: { host: "files.tickzy.test" } })).statusCode).toBe(404);
    expect((await fetchFile(url.href, "localhost:3000")).statusCode).toBe(404); // a file on the app/API host: never
    for (const path of ["/v1/issues", "/healthz", "/ingest/email", "/v1/auth/session"]) {
      expect((await app.inject({ url: path, headers: { host: "files.tickzy.test" } })).statusCode, path).toBe(404);
    }
    const later = await buildApp({ config: CONFIG, database: t.database, email: t.email, ingest, files: store, now: () => Date.now() + 31 * 60_000 });
    expect((await later.inject({ url: url.pathname + url.search, headers: { host: "files.tickzy.test" } })).statusCode).toBe(404); // links live 30 minutes
    await later.close();
  });
});

describe("NUL characters (Postgres jsonb/text cannot store U+0000)", () => {
  it("a NUL in the subject or body no longer makes the webhook fail (it used to answer 500 → retries → lost email)", async () => {
    const p = mail([], { Subject: "Null\u0000 subject", TextBody: "Body with a \u0000 NUL" });
    await deliver(p);
    const m = await t.owner.query("SELECT body_text, meta->>'subject' AS subject FROM messages WHERE external_id = $1", [p.Headers![0]!.Value]);
    expect(m.rows[0]).toEqual({ body_text: "Body with a  NUL", subject: "Null subject" });
  });
});

describe("helpers and configuration", () => {
  it("filenames lose paths and control characters; types come from the bytes", () => {
    expect(safeFilename("C:\\Users\\me\\report.pdf")).toBe("report.pdf");
    expect(safeFilename("..\u0007hidden")).toBe("hidden");
    expect(safeFilename("")).toBe("attachment");
    expect(sniffType(PNG)).toBe("image/png");
    expect(sniffType(Buffer.from("<svg onload=alert(1)>"))).toBe("application/octet-stream");
    expect(sniffType(Buffer.from("%PDF-1.7"))).toBe("application/pdf");
  });

  it("refuses unsafe production setups and incomplete storage settings", () => {
    const base = { DATABASE_URL: "postgres://a@b/c", NODE_ENV: "development" };
    const prod = { ...base, NODE_ENV: "production", COOKIE_SECURE: "true", EMAIL_TRANSPORT: "postmark", POSTMARK_SERVER_TOKEN: "server-token-0123456789", EMAIL_FROM_ADDRESS: "a@b.co" };
    const s3 = { ATTACHMENT_STORAGE: "s3", S3_ENDPOINT: "https://acc.r2.cloudflarestorage.com", S3_BUCKET: "tickzy-files", S3_ACCESS_KEY_ID: "k", S3_SECRET_ACCESS_KEY: "s",
      APP_ORIGIN: "https://app.tickzy.example", FILES_ORIGIN: "https://files.tickzy-usercontent.example", FILES_SIGNING_SECRET: "x".repeat(32) };
    expect(() => loadConfig({ ...base, ATTACHMENT_STORAGE: "s3" })).toThrow(/needs S3_ENDPOINT/);
    expect(() => loadConfig({ ...base, ATTACHMENT_STORAGE: "fs" })).toThrow(/ATTACHMENT_FS_DIR/);
    expect(() => loadConfig({ ...base, ATTACHMENT_STORAGE: "fs", ATTACHMENT_FS_DIR: "/tmp/x" })).toThrow(/needs FILES_ORIGIN and FILES_SIGNING_SECRET/);
    expect(() => loadConfig({ ...base, ATTACHMENT_STORAGE: "fs", ATTACHMENT_FS_DIR: "/tmp/x", APP_ORIGIN: "http://localhost:5173", FILES_ORIGIN: "http://localhost:5173", FILES_SIGNING_SECRET: "x".repeat(32) }))
      .toThrow(/different host from the app/);
    expect(() => loadConfig({ ...prod, ...s3 })).toThrow(/must be virus-scanned/);
    expect(() => loadConfig({ ...prod, ...s3, ATTACHMENT_SCANNER: "clamav" })).not.toThrow();
    expect(() => loadConfig({ ...prod, ...s3, ATTACHMENT_SCANNER: "clamav", S3_ENDPOINT: "http://minio:9000" })).toThrow(/S3_ENDPOINT must use https/);
    expect(() => loadConfig({ ...prod, ...s3, ATTACHMENT_SCANNER: "clamav", FILES_ORIGIN: "http://files.example" })).toThrow(/FILES_ORIGIN must use https/);
    expect(() => loadConfig({ ...prod, ATTACHMENT_STORAGE: "fs", ATTACHMENT_FS_DIR: "/tmp/x", ATTACHMENT_SCANNER: "clamav" })).toThrow(/development only/);
  });
});

// Real services, when available locally (moto S3 server; clamd with the EICAR test signature) — see CURRENT-STATE.
describe.runIf(!!process.env.S3_TEST_ENDPOINT)("S3 store against a real S3 API", () => {
  it("put / get / missing / deletePrefix", async () => {
    const s3 = createS3Store({ endpoint: process.env.S3_TEST_ENDPOINT!, bucket: process.env.S3_TEST_BUCKET ?? "tickzy-test", accessKeyId: "test", secretAccessKey: "test", region: "us-east-1" });
    await s3.put("inbound/ws_t/p/0", PNG, "application/octet-stream");
    await s3.put("inbound/ws_t/p/1", ZIP, "application/octet-stream");
    expect(await s3.get("inbound/ws_t/p/0")).toEqual(PNG);
    expect(await s3.get("inbound/ws_t/p/9")).toBeNull();
    await s3.deletePrefix("inbound/ws_t/p");
    expect(await s3.get("inbound/ws_t/p/1")).toBeNull();
  });
});
describe.runIf(!!process.env.CLAMD_TEST_PORT)("ClamAV scanner against a real clamd", () => {
  it("clean and EICAR", async () => {
    const real = createClamdScanner({ host: "127.0.0.1", port: Number(process.env.CLAMD_TEST_PORT) });
    expect(await real.scan(ZIP)).toEqual({ clean: true });
    expect(await real.scan(EICAR)).toMatchObject({ clean: false });
  });
});
