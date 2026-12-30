import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { newId } from "@tickzy/shared";
import { schema, withWorkspace } from "@tickzy/db";
import { KNOWLEDGE_SYNC_QUEUE, registerConsumers, type OutboxJob } from "../../jobs/consumers.ts";
import { createPgBossQueue, type JobHandler, type JobQueue } from "../../jobs/queue.ts";
import { OutboxRelay } from "../../jobs/relay.ts";
import { isBlockedAddress } from "../../lib/outbound/ip-policy.ts";
import { safeFetch } from "../../lib/outbound/safe-fetch.ts";
import { auth, setupTestApp } from "../../test-helpers.ts";
import { CHUNK } from "./chunk.ts";
import { decodeHtml, inScope, type CrawlLimits, type Fetch } from "./crawl.ts";
import { CRAWLER_TOKEN } from "./robots.ts";
import { MAX_SOURCES, reasonText, SYNC_STUCK_MS } from "./service.ts";
import { syncSource } from "./sync.ts";

/** Knowledge sources (T-504a, FR-8.1, ADR-063; threat model §7, §8): real HTTP against a site on this machine. */
let t: Awaited<ReturnType<typeof setupTestApp>>;
let alice: string; let bob: string; let carl: string; let olga: string; let ws: string; let otherWs: string;
let server: http.Server; let origin: string;
type Answer = string | { status?: number; type?: string; headers?: Record<string, string>; body?: string | Buffer; hang?: true };
let site: Record<string, Answer | (() => Answer)>;
let seen: { path: string; agent: string }[] = [];

const q = async (text: string, params: unknown[] = []) => (await t.owner.query(text, params)).rows;
const api = (method: "POST" | "PATCH" | "GET" | "DELETE", url: string, payload?: object, user = alice, w = ws) => t.app.inject({ method, url: `/v1/knowledge/sources${url}`, headers: auth(user, w), ...(payload ? { payload } : {}) });
const html = (body: string, head = "") => `<html><head>${head}</head><body><main>${body}</main></body></html>`;
/** docs.test and other.test are this machine; everything else is judged by the real rules. */
const fetch: Fetch = (url, opts) => safeFetch(url, { ...opts }, {
  resolve: async (host) => { if (!host.endsWith(".test")) throw new Error("ENOTFOUND"); return [{ address: host === "inside.test" ? "10.0.0.5" : "127.0.0.1", family: 4 }]; },
  isBlocked: (ip) => ip !== "127.0.0.1" && isBlockedAddress(ip),
});
const pauses: number[] = [];
const add = async (path = "/", w = ws) => {
  const [id, syncId] = [newId("knowledgeSource"), newId("knowledgeSync")];
  await q("INSERT INTO knowledge_sources (id, workspace_id, kind, name, url, sync_id) VALUES ($1, $2, 'website', 'Docs', $3, $4)", [id, w, origin + path, syncId]);
  return id;
};
const row = async (id: string) => (await q("SELECT * FROM knowledge_sources WHERE id = $1", [id]))[0]!;
const run = async (id: string, over: { limits?: Partial<CrawlLimits>; fetch?: Fetch; finalAttempt?: boolean; workspaceId?: string } = {}) => {
  const { finalAttempt = false, workspaceId = ws, ...deps } = over;
  return syncSource({ db: t.database.db, fetch, allowHttp: true, sleep: async (ms) => { pauses.push(ms); }, ...deps }, { workspaceId, sourceId: id, syncId: (await row(id)).sync_id, finalAttempt });
};
const again = async (id: string, over: Parameters<typeof run>[1] = {}) => { expect((await api("POST", `/${id}/sync`)).statusCode).toBe(202); return run(id, over); };
const docs = async (id: string) => q("SELECT * FROM knowledge_documents WHERE source_id = $1 ORDER BY url", [id]);
const paths = async (id: string) => (await docs(id)).map((d) => String(d.url).slice(origin.length));
const chunks = async (id: string, path: string) => q("SELECT c.id, c.ordinal, c.heading, c.text FROM knowledge_chunks c JOIN knowledge_documents d ON d.id = c.document_id WHERE d.source_id = $1 AND d.url = $2 ORDER BY ordinal", [id, origin + path]);
const problems = async (id: string) => Object.fromEntries(((await row(id)).last_run.problems as { url: string; reason: string }[]).map((p) => [p.url.slice(origin.length), p.reason]));

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const path = req.url!;
    seen.push({ path, agent: String(req.headers["user-agent"]) });
    const entry = site[path];
    const a = typeof entry === "function" ? entry() : entry;
    if (a === undefined) { res.statusCode = 404; return res.end("nope"); }
    if (typeof a === "string") { res.setHeader("content-type", path.endsWith(".txt") ? "text/plain" : path.endsWith(".xml") ? "application/xml" : "text/html; charset=utf-8"); return res.end(a); }
    if (a.hang) return;
    res.writeHead(a.status ?? 200, { "content-type": a.type ?? "text/html", ...a.headers });
    return res.end(a.body ?? "");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  origin = `http://docs.test:${(server.address() as AddressInfo).port}`;
  t = await setupTestApp();
  [alice, bob, carl, olga] = await Promise.all(["alice", "bob", "carl", "olga"].map((u) => t.createUser(`${u}@example.com`))) as [string, string, string, string];
  const mk = async (u: string, slug: string) => (await t.app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(u), payload: { name: slug, slug, issue_prefix: slug.toUpperCase() } })).json().id as string;
  ws = await mk(alice, "acme"); otherWs = await mk(olga, "other");
  for (const [u, role] of [[bob, "agent"], [carl, "collaborator"]] as const) await q("INSERT INTO memberships (id, workspace_id, user_id, role) VALUES ($1, $2, $3, $4)", [newId("membership"), ws, u, role]);
});
afterAll(async () => { server.closeAllConnections(); server.close(); await t.teardown(); });
beforeEach(() => { site = {}; seen = []; pauses.length = 0; });
afterEach(async () => { await q("DELETE FROM knowledge_sources"); await q("DELETE FROM outbox"); await q("DELETE FROM audit_log"); });

describe("reading a site", () => {
  it("follows the sitemap and the links, and stores each page as passages under their headings", async () => {
    site = {
      "/robots.txt": "User-agent: *\nDisallow: /docs/secret\nSitemap: /ignored\n",
      "/docs/": html(`<h1>Docs</h1><p>Welcome.</p><a href="/docs/linked#part">L</a><a href="linked?utm=1">same</a><a href="/docs/secret/x">s</a><a href="/pricing">p</a><a href="/docs/logo.png">i</a><a href="https://other.test/docs/">o</a>`),
      "/docs/linked": html(`<h1>Linked</h1><p>First.</p><h2>More</h2><p>${"Second. ".repeat(300)}</p>`),
      "/pricing": html("Pricing"),
    };
    const id = await add("/docs/");
    expect(await run(id)).toEqual({ status: "ready" });
    expect(await paths(id)).toEqual(["/docs/", "/docs/linked"]);
    const list = await chunks(id, "/docs/linked");
    expect(list.map((c) => [c.ordinal, c.heading])).toEqual([[0, "Linked"], [1, "Linked › More"], [2, "Linked › More"]]);
    expect(list[0]!.text).toBe("First.");
    expect((await docs(id))[1]).toMatchObject({ title: "Linked", workspace_id: ws });
    expect(await row(id)).toMatchObject({ status: "ready", error: null, last_synced_at: expect.any(Date), last_run: { pages_read: 2, pages_skipped: 1, stopped: null, problems: [{ url: `${origin}/docs/secret/x`, reason: "robots" }] } });
    // Exactly the requests it had to make, each saying who asks, with a pause before every one but the first.
    expect(seen.map((s) => s.path)).toEqual(["/robots.txt", "/docs/", "/docs/linked"]);
    expect(seen.every((s) => s.agent.toLowerCase().startsWith(`${CRAWLER_TOKEN}/`))).toBe(true);
    expect(pauses).toEqual([250, 250]);
  });

  it("reads pages only the sitemap knows, through an index, also with a query; not those of other sites or sections", async () => {
    site = {
      "/sitemap.xml": `<sitemapindex><sitemap><loc>${origin}/a.xml</loc></sitemap><sitemap><loc>http://other.test/b.xml</loc></sitemap><sitemap><loc>${origin}/missing.xml</loc></sitemap></sitemapindex>`,
      "/a.xml": `<urlset><loc>${origin}/help/page?id=1&amp;v=2</loc><loc>${origin}/helpful</loc><loc>http://other.test/help/x</loc><loc>${origin}/help/deep</loc></urlset>`,
      "/help": html("<p>Start</p>"), "/help/page?id=1&v=2": html("<p>One</p>"), "/help/deep": html("<p>Deep</p>"), "/helpful": html("<p>No</p>"),
    };
    const id = await add("/help");
    await run(id);
    expect(await paths(id)).toEqual(["/help", "/help/deep", "/help/page?id=1&v=2"]);
    expect(seen.map((s) => s.path)).not.toContain("/b.xml");
  });

  it("says why pages were not read", async () => {
    site = {
      "/robots.txt": "User-agent: *\nCrawl-delay: 3",
      "/": html(["gone", "slow", "broken", "data", "empty", "private", "header", "away", "inside", "big"].map((p) => `<a href="/${p}">${p}</a>`).join(" ") + "<p>Home</p>"),
      "/slow": { hang: true }, "/broken": { status: 500 }, "/data": { type: "application/json", body: "{}" }, "/empty": html("<script>render()</script>"),
      "/private": html("Text", `<meta name="robots" content="noindex">`), "/header": { headers: { "x-robots-tag": "noindex" }, body: html("Text") },
      "/away": { status: 302, headers: { location: "http://other.test:1/x".replace(":1", `:${new URL(origin).port}`) } }, "/x": html("Other site"),
      "/inside": { status: 302, headers: { location: "http://inside.test:8080/" } }, "/big": html("x".repeat(3 * 1024 * 1024)),
    };
    const id = await add("/");
    expect(await run(id, { limits: { requestMs: 300 } })).toEqual({ status: "ready" });
    expect(await problems(id)).toEqual({ "/gone": "http_404", "/slow": "timeout", "/broken": "http_500", "/data": "not_html", "/empty": "no_text", "/private": "noindex", "/header": "noindex", "/away": "redirected_away", "/inside": "blocked_address", "/big": "too_large" });
    expect(await paths(id)).toEqual(["/"]);
    expect(new Set(pauses)).toEqual(new Set([3000])); // the site's own pace
    const dto = (await api("GET", `/${id}`)).json();
    expect(dto).toMatchObject({ status: "ready", documents: 1, error: null, last_run: { pages_read: 1, pages_skipped: 10, stopped: null } });
    expect(dto.last_run.problems[0]).toEqual({ url: `${origin}/gone`, reason: "http_404", message: "The site answered with error 404" });
  });

  it("stores a page once: under the address it moved to, and not again under a second one", async () => {
    site = {
      "/": html(`<p>Home</p><a href="/cdn-cgi/l/email-protection">@</a><a href="/old">o</a><a href="/copy">c</a><a href="/new">n</a>`), "/old": { status: 301, headers: { location: "/new" } },
      "/new": html("<h1>Page</h1><p>Text</p>"), "/copy": html("<h1>Page</h1><p>Text</p>"),
    };
    const id = await add("/");
    await run(id);
    expect(await paths(id)).toHaveLength(2);
    expect((await row(id)).last_run).toMatchObject({ pages_read: 2, pages_skipped: 0 });
    expect(await problems(id)).toEqual({});
  });

  it("does not read a page through a redirect that robots.txt forbids", async () => {
    site = { "/robots.txt": "User-agent: *\nDisallow: /secret", "/": html(`<p>Home</p><a href="/door">d</a>`), "/door": { status: 302, headers: { location: "/secret" } }, "/secret": html("<p>Secret</p>") };
    const id = await add("/");
    await run(id);
    expect(await paths(id)).toEqual(["/"]);
    expect(await problems(id)).toEqual({ "/secret": "robots" });
  });

  it("understands other charsets, and falls back to UTF-8", () => {
    const res = (body: Buffer, type: string) => decodeHtml({ body, headers: { "content-type": type } });
    expect(res(Buffer.from("Gr\xfc\xdfe", "latin1"), "text/html; charset=ISO-8859-1")).toBe("Grüße");
    expect(res(Buffer.from(`<meta charset="windows-1252">\xfc`, "latin1"), "text/html")).toContain("ü");
    expect(res(Buffer.from("ü"), "text/html; charset=klingon")).toBe("ü");
    expect(res(Buffer.from("ü"), "text/html")).toBe("ü");
  });

  it("a start address covers itself and what lies below it", () => {
    const s = (a: string, b: string) => inScope(new URL(a), new URL(b));
    expect([s("https://a.test/docs", "https://a.test/docs/x"), s("https://a.test/docs/", "https://a.test/docs"), s("https://a.test/", "https://a.test/any"), s("https://a.test/docs", "https://a.test/docs")]).toEqual([true, true, true, true]);
    expect([s("https://a.test/docs", "https://a.test/docs-old"), s("https://a.test/docs", "https://a.test/"), s("https://a.test/", "https://b.test/"), s("https://a.test/", "http://a.test/"), s("https://a.test/", "https://a.test:8443/"), s("https://a.test/", "https://u:p@a.test/")]).toEqual([false, false, false, false, false, false]);
  });
});

describe("limits", () => {
  const many = (n: number) => { site["/"] = html(`<p>Home</p>${Array.from({ length: n }, (_, i) => `<a href="/p${i}">x</a>`).join("")}`); for (let i = 0; i < n; i++) site[`/p${i}`] = html(`<p>Page ${i}</p>`); };
  it("stops after so many pages, so much text, or so much time, keeps what it read and says so", async () => {
    many(8);
    const id = await add("/");
    await run(id, { limits: { pages: 3 } });
    expect(await docs(id)).toHaveLength(3);
    expect((await row(id)).last_run).toMatchObject({ pages_read: 3, stopped: "page_limit" });
    await again(id, { limits: { textChars: 10 } });
    expect((await row(id)).last_run).toMatchObject({ stopped: "text_limit" });
    await again(id, { limits: { timeMs: 0 } });
    expect(await row(id)).toMatchObject({ status: "failed" });
    await again(id, { limits: { queue: 4 } });
    expect((await row(id)).last_run).toMatchObject({ pages_read: 4, stopped: "page_limit" });
    await again(id);
    expect((await row(id)).last_run).toMatchObject({ pages_read: 9, stopped: null });
  });
  it("waits as long as the site asks, within reason", async () => {
    site = { "/robots.txt": "User-agent: *\nCrawl-delay: 86400", "/": html("<p>Home</p>") };
    await run(await add("/"));
    expect(pauses).toEqual([10_000, 10_000]);
  });
  it("leaves a site alone that is in trouble", async () => {
    many(12);
    for (let i = 0; i < 12; i++) site[`/p${i}`] = { status: 503 };
    const id = await add("/");
    await run(id);
    expect((await row(id)).last_run).toMatchObject({ pages_read: 1, pages_skipped: 5, stopped: "site_unavailable" });
    expect(seen).toHaveLength(1 + 1 + 1 + 5); // robots, sitemap, home, five attempts
  });
  it("also when it does not answer at all", async () => {
    many(12);
    for (let i = 0; i < 12; i++) site[`/p${i}`] = { hang: true };
    const id = await add("/");
    await run(id, { limits: { requestMs: 60 } });
    expect((await row(id)).last_run).toMatchObject({ pages_read: 1, pages_skipped: 5, stopped: "site_unavailable" });
  });
  it("a run that stopped early removes only what it knows to be gone or doubled", async () => {
    many(4);
    const id = await add("/");
    await run(id);
    site["/p0"] = html("<h1>Doubled</h1><p>Text of p1</p>"); site["/p1"] = html("<h1>Doubled</h1><p>Text of p1</p>");
    await again(id, { limits: { textChars: 25 } }); // "/", p0 and p1, which now says the same as p0
    expect((await row(id)).last_run).toMatchObject({ pages_read: 2, stopped: "text_limit" });
    expect(await paths(id)).toEqual(["/", "/p0", "/p2", "/p3"]);
  });
  it("pages kept from earlier runs never take a source over its limit", async () => {
    many(3);
    const id = await add("/");
    await run(id);
    site = { "/": html(`<p>New</p><a href="/q1">x</a><a href="/q2">x</a><a href="/q3">x</a>`), "/q1": html("<p>1</p>"), "/q2": html("<p>2</p>"), "/q3": html("<p>3</p>") };
    await again(id, { limits: { pages: 3 } });
    expect(await paths(id)).toEqual(["/", "/q1", "/q2"]);
  });
  it("a page of a thousand headings is cut, and listed as such", async () => {
    site["/"] = html(Array.from({ length: CHUNK.perDocument + 1 }, (_, i) => `<h2>H${i}</h2><p>x</p>`).join(""));
    const id = await add("/");
    await run(id);
    expect(await chunks(id, "/")).toHaveLength(CHUNK.perDocument);
    expect(await problems(id)).toEqual({ "/": "cut" });
  });
});

describe("reading again", () => {
  it("unchanged pages keep their passages, changed ones are replaced, vanished ones go", async () => {
    site = { "/": html(`<p>Home</p><a href="/a">a</a><a href="/b">b</a>`), "/a": html("<p>Same</p>"), "/b": html("<p>Before</p>") };
    const id = await add("/");
    await run(id);
    const [a, b] = [await chunks(id, "/a"), await chunks(id, "/b")];
    const changed = (await docs(id)).map((d) => +d.changed_at);
    site["/b"] = html("<p>After</p>");
    await again(id);
    expect(await chunks(id, "/a")).toEqual(a);
    const now = await chunks(id, "/b");
    expect(now.map((c) => c.text)).toEqual(["After"]);
    expect(now[0]!.id).not.toBe(b[0]!.id);
    const after = await docs(id);
    expect(after.map((d, i) => +d.changed_at > changed[i]!)).toEqual([false, false, true]);
    site["/"] = html("<p>Home</p>"); // nothing links to a and b any more
    await again(id);
    expect(await paths(id)).toEqual(["/"]);
    expect(await q("SELECT count(*)::int AS n FROM knowledge_chunks")).toEqual([{ n: 1 }]);
  });

  it("a page that cannot be fetched right now stays, and so does what only it links to; one that is gone goes", async () => {
    site = { "/": html(`<p>Home</p><a href="/index">i</a><a href="/gone">g</a>`), "/index": html(`<p>Index</p><a href="/leaf">l</a>`), "/leaf": html("<p>Leaf</p>"), "/gone": html("<p>Gone</p>") };
    const id = await add("/");
    await run(id);
    site["/index"] = { status: 503 };
    delete site["/gone"];
    await again(id);
    expect(await paths(id)).toEqual(["/", "/index", "/leaf"]);
    site["/index"] = { hang: true };
    await again(id, { limits: { requestMs: 100 } });
    expect(await paths(id)).toEqual(["/", "/index", "/leaf"]);
    site["/index"] = html("Hidden now", `<meta name="robots" content="noindex">`);
    await again(id);
    expect(await paths(id)).toEqual(["/"]);
  });

  it("a page found under a new address, without a redirect, takes the place of the old one", async () => {
    site = { "/": html(`<p>Home</p><a href="/a">a</a>`), "/a": html("<h1>T</h1><p>Same</p>") };
    const id = await add("/");
    await run(id);
    site = { "/": html(`<p>Home</p><a href="/b">b</a>`), "/b": html("<h1>T</h1><p>Same</p>") };
    await again(id);
    expect(await paths(id)).toEqual(["/", "/b"]);
  });

  it.each([
    ["the site is down", () => { site = { "/robots.txt": { status: 503 } }; }, "site_unavailable"],
    ["the start page is gone", () => { site = {}; }, "http_404"],
    ["robots.txt forbids it", () => { site["/robots.txt"] = "User-agent: *\nDisallow: /"; }, "robots"],
    ["it moved to another site", () => { site["/"] = { status: 301, headers: { location: `http://other.test:${new URL(origin).port}/x` } }; site["/x"] = "x"; }, "redirected_away"],
  ])("fails as a whole when %s, and keeps what it had", async (_, change, reason) => {
    site = { "/": html(`<p>Home</p>`) };
    const id = await add("/");
    await run(id);
    change();
    expect(await again(id)).toEqual({ status: "failed" });
    expect(await paths(id)).toEqual(["/"]);
    expect((await api("GET", `/${id}`)).json()).toMatchObject({ status: "failed", error: { code: reason, message: reasonText(reason) }, documents: 1, last_run: { pages_read: 1 } });
    site = { "/": html(`<p>Home</p>`) };
    expect(await again(id)).toEqual({ status: "ready" });
    expect((await api("GET", `/${id}`)).json()).toMatchObject({ status: "ready", error: null });
  });

  it("an address on an internal network is refused (SSRF), before a single request", async () => {
    const id = await add("/");
    await q("UPDATE knowledge_sources SET url = 'http://inside.test/' WHERE id = $1", [id]);
    expect(await run(id)).toEqual({ status: "failed" });
    expect((await row(id)).error).toBe("blocked_address");
    await again(id, {});
    expect(seen).toEqual([]);
    await q("UPDATE knowledge_sources SET url = 'http://169.254.169.254/latest/meta-data/' WHERE id = $1", [id]);
    await again(id);
    expect((await row(id)).error).toBe("blocked_address");
  });
});

describe("runs", () => {
  it("a deleted source ends its run at the next page and leaves nothing behind", async () => {
    const id = await add("/");
    site = { "/": () => html(`<p>Home</p><a href="/a">a</a><a href="/b">b</a>`), "/a": html("<p>A</p>"), "/b": html("<p>B</p>") };
    const during: Fetch = async (url, opts) => { if (url.endsWith("/a")) expect((await api("DELETE", `/${id}`)).statusCode).toBe(204); return fetch(url, opts); };
    expect(await run(id, { fetch: during })).toEqual({ status: "superseded" });
    expect(seen.map((s) => s.path)).not.toContain("/b");
    expect(await q("SELECT 1 FROM knowledge_documents")).toEqual([]);
    expect(await q("SELECT 1 FROM knowledge_chunks")).toEqual([]);
  });
  it("only the newest run writes; a job delivered twice does nothing the second time", async () => {
    site = { "/": html("<p>Home</p>") };
    const id = await add("/");
    const old = (await row(id)).sync_id as string;
    await run(id);
    const repeat = () => syncSource({ db: t.database.db, fetch, allowHttp: true, sleep: async () => undefined }, { workspaceId: ws, sourceId: id, syncId: old, finalAttempt: true });
    seen = [];
    expect(await repeat()).toEqual({ status: "superseded" });
    await api("POST", `/${id}/sync`);
    expect(await repeat()).toEqual({ status: "superseded" });
    expect(seen).toEqual([]);
    expect((await row(id)).status).toBe("pending");
  });
  it("a fault of ours is tried again by the queue, and after the last attempt the source says so", async () => {
    site = { "/": html("<p>Home</p>") };
    const id = await add("/");
    await t.owner.query("REVOKE INSERT ON knowledge_chunks FROM tickzy_app");
    try {
      await expect(run(id)).rejects.toThrow();
      expect((await row(id)).status).toBe("syncing");
      expect(await run(id, { finalAttempt: true })).toEqual({ status: "failed" });
      expect(await row(id)).toMatchObject({ status: "failed", error: "internal" });
      expect(await docs(id)).toEqual([]); // a page is stored whole or not at all
    } finally { await t.owner.query("GRANT INSERT ON knowledge_chunks TO tickzy_app"); }
  });
  it("the job is subscribed to the request and hands over its last attempt", async () => {
    const handlers = new Map<string, JobHandler<OutboxJob>>();
    const queue = { work: async (name: string, h: JobHandler<OutboxJob>) => { handlers.set(name, h); } } as unknown as JobQueue;
    const consumers = registerConsumers({ database: t.database, queue, channels: { get: () => undefined } as never, log: () => undefined });
    await consumers.start();
    expect(consumers.subscriptions.queuesFor("knowledge.sync_requested")).toEqual([KNOWLEDGE_SYNC_QUEUE]);
    // Without test DNS the name does not exist: the real client says so, and the source shows it.
    const id = (await api("POST", "", { url: "https://knowledge.invalid/" })).json().id as string;
    const [ev] = await q("SELECT payload FROM outbox WHERE type = 'knowledge.sync_requested'");
    await handlers.get(KNOWLEDGE_SYNC_QUEUE)!({ id: "x", queue: KNOWLEDGE_SYNC_QUEUE, retryCount: 0, data: { event_id: 1, workspace_id: ws, type: "knowledge.sync_requested", payload: ev!.payload, created_at: "" } });
    expect((await api("GET", `/${id}`)).json()).toMatchObject({ status: "failed", error: { code: "unreachable" } });
  });
  it("adding a source reaches the worker through the real queue", async () => {
    const queue = createPgBossQueue(t.appUrl);
    await queue.start();
    const consumers = registerConsumers({ database: t.database, queue, channels: { get: () => undefined } as never, log: () => undefined });
    await consumers.start();
    const relay = new OutboxRelay(t.database.pool, queue, consumers.subscriptions, { pollMs: 200 });
    await relay.start();
    try {
      const id = (await api("POST", "", { url: "https://knowledge.invalid/" })).json().id as string;
      await expect.poll(async () => (await row(id)).status, { timeout: 15_000 }).toBe("failed");
    } finally { await relay.stop(); await queue.stop(); }
  });
});

describe("API", () => {
  it("adds a source, reading starts by itself, and the change is audited", async () => {
    const res = await api("POST", "", { url: " https://Docs.Example.com/guide#top ", visibility: "internal" }, bob);
    expect(res.statusCode).toBe(201);
    const s = res.json();
    expect(s).toMatchObject({ kind: "website", name: "docs.example.com", url: "https://docs.example.com/guide", visibility: "internal", status: "pending", error: null, documents: 0, last_synced_at: null, last_run: null });
    const { sync_id } = await row(s.id);
    expect(await q("SELECT payload FROM outbox WHERE type = 'knowledge.sync_requested'")).toEqual([{ payload: { source_id: s.id, sync_id } }]);
    expect(await q("SELECT action, actor_id, target_id FROM audit_log")).toEqual([{ action: "knowledge_source.created", actor_id: bob, target_id: s.id }]);
    expect((await api("POST", "", { url: "https://docs.example.com/guide" })).json()).toMatchObject({ error: { code: "conflict", details: [{ path: "url" }] } });
    const list = (await api("GET", "")).json();
    expect(list.data.map((d: { id: string }) => d.id)).toEqual([s.id]);
    expect(list.limit).toBe(MAX_SOURCES);
  });
  it.each(["docs.example.com", "http://docs.example.com", "ftp://docs.example.com", "https://user:pw@docs.example.com", "https://localhost/", "https://127.0.0.1/", "https://2130706433/", "https://[::1]/", "https://intranet/", `https://a.com/${"x".repeat(1000)}`, ""])("refuses %s", async (url) => {
    const res = await api("POST", "", { url });
    expect(res.statusCode).toBe(422);
    expect(await q("SELECT 1 FROM outbox WHERE type LIKE 'knowledge%'")).toEqual([]);
  });
  it("has a limit per workspace, also for people adding at the same time", async () => {
    for (let i = 0; i < MAX_SOURCES - 1; i++) expect((await api("POST", "", { url: `https://s${i}.example.com` })).statusCode).toBe(201);
    const codes = (await Promise.all([1, 2, 3].map((i) => api("POST", "", { url: `https://late${i}.example.com` })))).map((r) => r.statusCode).sort();
    expect(codes).toEqual([201, 409, 409]);
    expect((await api("POST", "", { url: "https://a.example.com" }, olga, otherWs)).statusCode).toBe(201);
  });
  it("renames and changes who may see it, audited only when something changed", async () => {
    const id = await add("/");
    expect((await api("PATCH", `/${id}`, { name: "  Help   centre ", visibility: "internal" })).json()).toMatchObject({ name: "Help centre", visibility: "internal" });
    expect((await api("PATCH", `/${id}`, { visibility: "internal" })).statusCode).toBe(200);
    expect(await q("SELECT action, metadata FROM audit_log")).toEqual([{ action: "knowledge_source.updated", metadata: { changes: { name: { from: "Docs", to: "Help centre" }, visibility: { from: "public", to: "internal" } } } }]);
    for (const bad of [{}, { url: "https://x.example.com" }, { visibility: "secret" }]) expect((await api("PATCH", `/${id}`, bad)).statusCode).toBe(422);
  });
  it("deletes a source with everything read from it", async () => {
    site = { "/": html("<p>Home</p>") };
    const [id, kept] = [await add("/"), await add("/", otherWs)];
    await run(id); await run(kept, { workspaceId: otherWs });
    expect((await api("DELETE", `/${id}`)).statusCode).toBe(204);
    expect(await q("SELECT DISTINCT workspace_id FROM knowledge_chunks")).toEqual([{ workspace_id: otherWs }]);
    expect(await q("SELECT action, metadata FROM audit_log")).toEqual([{ action: "knowledge_source.deleted", metadata: { url: `${origin}/`, name: "Docs" } }]);
    expect((await api("DELETE", `/${id}`)).statusCode).toBe(404);
  });
  it("one run at a time; a run that died with its worker can be started again", async () => {
    const id = await add("/");
    const canSync = async () => (await api("GET", `/${id}`)).json().can_sync;
    expect(await canSync()).toBe(false);
    expect((await api("POST", `/${id}/sync`)).statusCode).toBe(409);
    await q("UPDATE knowledge_sources SET status = 'syncing', sync_changed_at = now() - make_interval(secs => $2) WHERE id = $1", [id, SYNC_STUCK_MS / 1000 - 30]);
    expect(await canSync()).toBe(false);
    expect((await api("POST", `/${id}/sync`)).statusCode).toBe(409);
    await q("UPDATE knowledge_sources SET sync_changed_at = now() - make_interval(secs => $2) WHERE id = $1", [id, SYNC_STUCK_MS / 1000 + 1]);
    expect(await canSync()).toBe(true);
    const before = (await row(id)).sync_id;
    expect((await api("POST", `/${id}/sync`)).json()).toMatchObject({ status: "pending", can_sync: false });
    const { sync_id } = await row(id);
    expect(sync_id).not.toBe(before);
    expect(await q("SELECT payload FROM outbox WHERE type = 'knowledge.sync_requested'")).toEqual([{ payload: { source_id: id, sync_id } }]);
    // A run that has ended can be followed by another at once.
    for (const status of ["ready", "failed"]) {
      await q("UPDATE knowledge_sources SET status = $2, sync_changed_at = now() WHERE id = $1", [id, status]);
      expect(await canSync()).toBe(true);
    }
  });
  it("lists the pages read, in parts", async () => {
    site = { "/": html(`<p>Home</p><a href="/a">a</a><a href="/b">b</a>`), "/a": html("<h1>A</h1><p>x</p><h2>B</h2><p>yy</p>"), "/b": html("<p>B</p>") };
    const id = await add("/");
    await run(id);
    const first = (await api("GET", `/${id}/documents?limit=2`)).json();
    expect(first.data.map((d: { url: string }) => d.url)).toEqual([`${origin}/`, `${origin}/a`]);
    expect(first.data[1]).toMatchObject({ title: "A", characters: 3, passages: 2 });
    const second = (await api("GET", `/${id}/documents?limit=2&cursor=${first.next_cursor}`)).json();
    expect(second).toMatchObject({ data: [{ url: `${origin}/b` }], next_cursor: null });
    expect((await api("GET", `/${id}/documents?cursor=nonsense`)).statusCode).toBe(422);
  });
  it("is for people who manage knowledge, in their own workspace only", async () => {
    site = { "/": html("<p>Home</p>") };
    const id = await add("/");
    await run(id);
    const calls: [("GET" | "POST" | "PATCH" | "DELETE"), string, object?][] = [["GET", ""], ["POST", "", { url: "https://x.example.com" }], ["GET", `/${id}`], ["PATCH", `/${id}`, { name: "Mine" }], ["DELETE", `/${id}`], ["POST", `/${id}/sync`], ["GET", `/${id}/documents`]];
    for (const [m, u, b] of calls) expect((await api(m, u, b, carl)).statusCode).toBe(403);
    expect((await api("GET", "", undefined, olga, otherWs)).json()).toEqual({ data: [], limit: MAX_SOURCES });
    for (const [m, u, b] of calls.slice(2)) expect((await api(m, u, b, olga, otherWs)).statusCode).toBe(404);
    // And in the database, whatever the code does: another tenant sees, changes and links to nothing.
    await withWorkspace(t.database.db, { workspaceId: otherWs }, async (tx) => {
      for (const table of [schema.knowledgeSources, schema.knowledgeDocuments, schema.knowledgeChunks]) expect(await tx.select().from(table)).toEqual([]);
      expect((await tx.delete(schema.knowledgeSources)).rowCount).toBe(0);
    });
    const page = (await docs(id))[0]!;
    const insert = (workspaceId: string) => withWorkspace(t.database.db, { workspaceId: otherWs }, (tx) => tx.insert(schema.knowledgeChunks).values({ id: newId("knowledgeChunk"), workspaceId, documentId: page.id as string, ordinal: 9, text: "planted" }));
    await expect(insert(ws)).rejects.toThrow();
    await expect(insert(otherWs)).rejects.toThrow();
    expect(await run(id, { workspaceId: otherWs })).toEqual({ status: "superseded" });
  });
  it("explains every reason in words, and never repeats what it does not know", () => {
    expect(reasonText("http_503")).toBe("The site answered with error 503");
    expect(reasonText("constructor")).toBe(reasonText("internal"));
    expect(reasonText("<b>site text</b>")).toBe(reasonText("internal"));
  });
});
