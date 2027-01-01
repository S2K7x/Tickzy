import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { pino } from "pino";
import { sql } from "drizzle-orm";
import { withWorkspace } from "@tickzy/db";
import { buildApp } from "../../app.ts";
import { createPgBossQueue } from "../../jobs/queue.ts";
import { createErrorReporter, parseDsn } from "../../lib/error-reporter.ts";
import { loggerOptions } from "../../lib/logging.ts";
import { createMetrics, serveMetrics } from "../../lib/metrics.ts";
import { safeError, scrub } from "../../lib/safe-error.ts";
import { setupTestApp, testConfig } from "../../test-helpers.ts";
import { beat, createMonitor, LIMITS, readSignals } from "./monitor.ts";

/** T-605 (ADR-066): what goes wrong is seen, without customers' data in logs or error reports. */
let t: Awaited<ReturnType<typeof setupTestApp>>;
let sentry: Server;
let received: { headers: Record<string, unknown>; event: Record<string, unknown> & { exception?: { values: { type: string; value: string; stacktrace?: { frames: object[] } }[] }; tags: Record<string, string>; message: { formatted: string } } }[] = [];
let raw = "";
let dsn = "";

beforeAll(async () => {
  t = await setupTestApp();
  sentry = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => { raw += body; received.push({ headers: { ...req.headers, url: req.url }, event: JSON.parse(body.split("\n")[2]!) }); res.writeHead(200).end("{}"); });
  });
  await new Promise<void>((r) => sentry.listen(0, "127.0.0.1", r));
  dsn = `http://publickey@127.0.0.1:${(sentry.address() as AddressInfo).port}/42`;
});
beforeEach(() => { received = []; raw = ""; });
afterAll(async () => { sentry.close(); await t.teardown(); });

const reporterFor = (over: Partial<Parameters<typeof createErrorReporter>[0]> = {}) => createErrorReporter({ dsn, release: "abc123", environment: "test", role: "web", ...over });
function capture(reporter: ReturnType<typeof reporterFor> | null) {
  const lines: string[] = [];
  return { lines, log: pino(loggerOptions("info", reporter) as never, { write: (l: string) => { lines.push(l); } }) };
}

describe("errors without customer data", () => {
  it("a failed statement keeps what explains it and drops its values", async () => {
    const reporter = reporterFor();
    const { lines, log } = capture(reporter);
    for (const query of [sql`SELECT ${"jane@customer.example secret text"}::int`, sql`INSERT INTO users (id, email, name) VALUES ('usr_x', ${"jane@customer.example"}, ${"secret text"})`]) {
      const err = await t.database.db.execute(query).then(() => null, (e: unknown) => e);
      expect((err as Error).message).toContain("jane@customer.example"); // the library's own message does repeat it
      log.error({ err }, "query failed");
    }
    await reporter.flush(2000);
    for (const text of [lines.join(""), raw]) {
      expect(text).not.toMatch(/jane|customer\.example|secret text/);
      expect(text).toMatch(/22P02/);
      expect(text).toMatch(/ops\.test\.ts/); // where it happened
    }
    expect(received).toHaveLength(2);
  });

  it("masks addresses and credentials, keeps the cause chain", () => {
    expect(scrub(`to jane.doe+x@customer.example with Bearer abc.def and tkz_live_abc_def ${"xox"}b-1-2 https://u:p@host/x?token=abc&a=1`)).toBe(
      "to [email] with Bearer [secret] and [secret] [secret] https://[secret]@host/x?token=[secret]&a=1");
    const nested = safeError(new Error("outer", { cause: Object.assign(new TypeError("fetch failed for bob@x.example"), { code: "ECONNREFUSED" }) }));
    expect(nested).toMatchObject({ type: "Error", message: "outer", cause: { type: "TypeError", message: "fetch failed for [email]", code: "ECONNREFUSED" } });
    expect(safeError("plain")).toEqual({ type: "string", message: "plain" });
  });

  it("request logs carry the path, never the query", async () => {
    const own = capture(null);
    own.log.info({ req: { method: "GET", url: "/v1/issues?q=jane", host: "h", ip: "192.0.2.1" } }, "incoming request");
    expect(JSON.parse(own.lines[0]!).req).toEqual({ method: "GET", url: "/v1/issues", host: "h", remoteAddress: "192.0.2.1" });
  });
});

describe("error tracking", () => {
  it("everything logged as an error is reported, with release, role and request; warnings are not", async () => {
    const reporter = reporterFor();
    const { log } = capture(reporter);
    log.warn({ err: new Error("only a warning") }, "warned");
    log.child({ reqId: "req_123" }).error({ err: new RangeError("boom") }, "unhandled error");
    log.fatal("no error object");
    await reporter.flush(2000);
    expect(received.map((r) => r.event.message.formatted)).toEqual(["unhandled error", "no error object"]);
    expect(received[0]!.headers).toMatchObject({ url: "/api/42/envelope/", "content-type": "application/x-sentry-envelope" });
    expect(String(received[0]!.headers["x-sentry-auth"])).toContain("sentry_key=publickey");
    expect(received[0]!.event).toMatchObject({ level: "error", release: "abc123", environment: "test", tags: { role: "web", request_id: "req_123" } });
    expect(received[0]!.event.exception!.values[0]).toMatchObject({ type: "RangeError", value: "boom" });
    expect(received[0]!.event.exception!.values[0]!.stacktrace!.frames.at(-1)).toMatchObject({ filename: expect.stringContaining("ops.test.ts"), in_app: true, lineno: expect.any(Number) });
    expect(received[1]!.event).toMatchObject({ level: "fatal" });
  });

  it("limits repeats and the total per minute; a broken or slow service never throws", async () => {
    let calls = 0, clock = 0;
    const dropped: string[] = [];
    const reporter = reporterFor({ now: () => clock, onDrop: (m) => dropped.push(m), fetchImpl: async () => { calls++; if (calls % 2) throw new Error("down"); return new Response("", { status: 429 }); } });
    for (let i = 0; i < 10; i++) reporter.report({ error: undefined, message: "same" });
    expect(calls).toBe(3);
    for (let i = 0; i < 200; i++) reporter.report({ error: undefined, message: `different ${i}` });
    expect(calls).toBe(60);
    clock = 60_000;
    reporter.report({ error: undefined, message: "same" });
    expect(calls).toBe(61);
    await reporter.flush(1000);
    expect(new Set(dropped)).toEqual(new Set(["error report not sent: down", "error report refused: HTTP 429"]));
    expect(() => parseDsn("https://host/42")).toThrow(/SENTRY_DSN/);
  });

  it("a background job that fails is logged, measured and retried", async () => {
    const logged: [string, string, unknown][] = [], ran: string[] = [];
    const queue = createPgBossQueue(t.appUrl, { log: (msg, fields, level) => logged.push([level, msg, fields.queue]), ran: (q, outcome) => ran.push(`${q}:${outcome}`) });
    await queue.start();
    let done = false;
    await queue.work("ops-test", async (job: { data: { fail: boolean } }) => { if (job.data.fail) throw new Error("nope"); done = true; }, { pollSeconds: 0.5 });
    await queue.send("ops-test", { fail: true });
    await queue.send("ops-test", { fail: false });
    for (let i = 0; i < 100 && (!done || !logged.length); i++) await new Promise((r) => setTimeout(r, 50));
    await queue.stop();
    expect(logged[0]).toEqual(["warn", "job failed, will be retried", "ops-test"]);
    expect(ran.sort()).toEqual(["ops-test:done", "ops-test:failed"]);
  });
});

describe("browser errors", () => {
  let app: FastifyInstance;
  let clock = 1_000_000;
  const reporter = { reports: [] as Parameters<ReturnType<typeof reporterFor>["report"]>[0][], report(e: Parameters<ReturnType<typeof reporterFor>["report"]>[0]) { this.reports.push(e); }, flush: async () => undefined };
  beforeAll(async () => { app = await buildApp({ config: testConfig, database: t.database, email: t.email, reporter, now: () => clock }); });
  afterAll(() => app.close());
  const send = (payload: object, headers: Record<string, string> = { origin: testConfig.APP_ORIGIN }) => app.inject({ method: "POST", url: "/v1/client-errors", payload, headers });
  const good = { type: "TypeError", message: "x is undefined", path: "/inbox", stack: "    at f (https://app.test/assets/i.js:1:2)" };

  it("accepts a report without a session and passes it on", async () => {
    expect((await send(good)).statusCode).toBe(204);
    expect(safeError(reporter.reports[0]!.error)).toEqual({ type: "TypeError", message: "x is undefined", stack: "    at f (https://app.test/assets/i.js:1:2)" });
    expect(reporter.reports[0]).toMatchObject({ platform: "javascript", tags: { surface: "web", path: "/inbox" } });
  });

  it("refuses other sites, other shapes, addresses with a query, big bodies and floods", async () => {
    clock += 60_000;
    expect((await send(good, { origin: "https://evil.example" })).statusCode).toBe(403);
    for (const bad of [{ ...good, path: "/inbox?q=jane" }, { ...good, extra: 1 }, { type: "x" }]) expect((await send(bad)).statusCode).toBe(422);
    expect((await send({ ...good, stack: "x".repeat(20_000) })).statusCode).toBe(413);
    clock += 60_000;
    const codes = [];
    for (let i = 0; i < 22; i++) codes.push((await send(good)).statusCode);
    expect([codes.filter((c) => c === 204).length, codes.at(-1)]).toEqual([20, 429]);
  });
});

describe("service monitor", () => {
  it("alerts once when a signal stays over its limit, reminds after six hours, and says when it is over", async () => {
    const log: string[] = [];
    let clock = 0;
    const metrics = createMetrics({ role: "web", release: "x" });
    const monitor = createMonitor({ db: t.database.db, metrics, now: () => clock, log: { error: (f, m) => log.push(`error ${(f as { alert: string }).alert}: ${m}`), info: (_f, m) => log.push(`info ${m}`) } });
    await beat(t.database.db);
    await monitor.check();
    await monitor.check();
    expect(log).toEqual([]);
    await t.owner.query("UPDATE ops_heartbeats SET seen_at = now() - interval '10 minutes'");
    await monitor.check();
    expect(log).toEqual([]); // once can be a restart
    await monitor.check();
    await monitor.check();
    expect(log).toEqual([`error worker_silent_seconds: service alert: ${LIMITS.worker_silent_seconds!.means}`]);
    expect(await metrics.registry.metrics()).toMatch(/tickzy_health_alerting\{[^}]*signal="worker_silent_seconds"[^}]*\} 1/);
    clock += 6 * 3600_000;
    await monitor.check();
    expect(log).toHaveLength(2);
    await beat(t.database.db);
    await monitor.check();
    expect(log.at(-1)).toBe("info service recovered: worker_silent_seconds");
  });

  it("measures stuck and failed work across workspaces, without a tenant context", async () => {
    const user = await t.createUser("ops@example.com");
    const ws = (await t.app.inject({ method: "POST", url: "/v1/workspaces", payload: { name: "Ops", slug: "ops-co", issue_prefix: "OPS" }, headers: { authorization: `Bearer dev_${user}` } })).json().id as string;
    await withWorkspace(t.database.db, { workspaceId: ws }, async (tx) => {
      await tx.execute(sql`INSERT INTO outbox (workspace_id, type, payload, created_at) VALUES (${ws}, 'x', '{}', now() - interval '5 minutes')`);
      await tx.execute(sql`INSERT INTO inbound_events (id, workspace_id, channel, provider_event_id, payload, received_at) VALUES ('ine_01M83TJAQ8E484QYFY3QS2B7VM', ${ws}, 'email', 'a', '{}', now() - interval '20 minutes')`);
      await tx.execute(sql`INSERT INTO inbound_events (id, workspace_id, channel, provider_event_id, payload, status) VALUES ('ine_01M83TJAQ8E484QYFY3QS2B7VN', ${ws}, 'email', 'b', '{}', 'failed')`);
    });
    const s = await readSignals(t.database.db);
    expect([...s.keys()].sort()).toEqual(Object.keys(LIMITS).sort());
    expect(Math.round(s.get("outbox_oldest_seconds")! / 60)).toBe(5);
    expect(Math.round(s.get("inbound_oldest_seconds")! / 60)).toBe(20);
    expect(s.get("inbound_failed_last_hour")).toBe(1);
    expect(s.get("delivery_failed_last_hour")).toBe(0);
  });

  it("alerts when the database does not answer", async () => {
    const log: string[] = [];
    const monitor = createMonitor({ db: { execute: async () => { throw new Error("gone"); } } as never, log: { error: (_f, m) => log.push(m), info: () => undefined } });
    await monitor.check();
    await monitor.check();
    expect(log).toEqual(["service alert: the database does not answer the service monitor"]);
  });
});

describe("metrics", () => {
  it("are served on their own port only, labelled by route pattern, not by address", async () => {
    const metrics = createMetrics({ role: "web", release: "abc" });
    const app = await buildApp({ config: testConfig, database: t.database, email: t.email, metrics });
    await app.inject({ url: "/v1/issues/TST-123?q=jane" });
    await app.inject({ url: "/v1/nope/jane" });
    expect((await app.inject({ url: "/metrics" })).statusCode).toBe(404);
    const server = await serveMetrics(metrics, 0, "127.0.0.1");
    const text = await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/metrics`)).text();
    server.close();
    await app.close();
    expect(text).toMatch(/tickzy_http_request_duration_seconds_count\{role="web",release="abc",method="GET",route="\/v1\/issues\/:ref",status="4xx"\} 1/);
    expect(text).not.toMatch(/jane|TST-123/);
    expect(text).toContain("nodejs_eventloop_lag_seconds");
  });
});
