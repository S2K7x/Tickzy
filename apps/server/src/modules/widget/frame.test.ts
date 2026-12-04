import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../app.ts";
import { loadConfig } from "../../config.ts";
import { auth, setupTestApp, testConfig } from "../../test-helpers.ts";

/** T-308b (ADR-043, threat model §6.5): the widget's own origin — host guard, frame-ancestors, loader with SRI. */
const WIDGET = "http://widget.localhost:3000";
const WIDGET_HOST = "widget.localhost:3000";
let t: Awaited<ReturnType<typeof setupTestApp>>;
let app: FastifyInstance;
let alice = ""; let ws = ""; let key = "";
let clock = Date.now();

const onWidget = (url: string, headers: Record<string, string> = {}) => app.inject({ method: "GET", url, headers: { host: WIDGET_HOST, ...headers } });
const admin = (method: "GET" | "POST" | "PATCH", payload?: object) =>
  app.inject({ method, url: "/v1/channels/widget", headers: auth(alice, ws), ...(payload ? { payload } : {}) });

beforeAll(async () => {
  t = await setupTestApp();
  app = await buildApp({ config: { ...testConfig, TOKEN_ENCRYPTION_KEYS: `k1:${randomBytes(32).toString("base64")}`, WIDGET_ORIGIN: WIDGET }, database: t.database, email: t.email, now: () => clock });
  alice = await t.createUser("alice@example.com");
  ws = (await app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: "Acme", slug: "acme", issue_prefix: "ACME" } })).json().id;
  key = (await admin("POST", { allowed_origins: ["https://app.globex.com", "http://localhost:4174"] })).json().key;
});
afterAll(async () => { await app.close(); await t.teardown(); });

describe("widget origin", () => {
  it("the widget host serves only /widget/; /widget/ is served on no other host", async () => {
    expect((await onWidget("/v1/auth/session")).statusCode).toBe(404);
    expect((await onWidget("/healthz")).statusCode).toBe(404);
    expect((await app.inject({ url: "/widget/loader.v1.js" })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/widget/v1/session", headers: { "tickzy-widget-key": key }, payload: {} })).statusCode).toBe(404);
    expect((await onWidget("/widget/loader.v1.js")).statusCode).toBe(200);
  });

  it("the loader is cross-origin loadable with SRI, and its integrity is what Settings shows", async () => {
    const res = await onWidget("/widget/loader.v1.js");
    expect(res.headers["content-type"]).toMatch(/^text\/javascript/);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
    expect(res.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    const install = (await admin("GET")).json().install;
    expect(install).toEqual({ loader_url: `${WIDGET}/widget/loader.v1.js`, integrity: `sha384-${createHash("sha384").update(res.body).digest("base64")}` });
    const js = await onWidget("/widget/frame.js");
    expect(js.headers["cross-origin-resource-policy"]).toBe("same-origin");
  });

  it("the frame may be embedded only by the widget's allowed sites (frame-ancestors), with a strict CSP", async () => {
    const res = await onWidget(`/widget/frame?key=${key}`);
    expect(res.statusCode).toBe(200);
    const csp = String(res.headers["content-security-policy"]);
    expect(csp).toContain("frame-ancestors https://app.globex.com http://localhost:4174");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toMatch(/unsafe-inline|unsafe-eval/);
    expect(res.headers["x-frame-options"]).toBeUndefined();
    expect(res.headers["cache-control"]).toBe("no-store"); // a changed allowed list applies at once
    expect(res.body).toContain(`data-tickzy-key="${key}"`);
    expect(res.body).toContain(`<script type="module" src="/widget/frame.js"></script>`);
    expect(res.body).not.toMatch(/<script>/); // no inline script
  });

  it("no allowed sites → embeddable nowhere; unknown or disabled keys → 404 and not embeddable", async () => {
    await admin("PATCH", { allowed_origins: [] });
    const none = await onWidget(`/widget/frame?key=${key}`);
    expect(none.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(none.headers["x-frame-options"]).toBe("DENY");
    await admin("PATCH", { allowed_origins: ["https://app.globex.com"], status: "disabled" });
    const disabled = await onWidget(`/widget/frame?key=${key}`);
    expect(disabled.statusCode).toBe(404);
    expect(disabled.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect((await onWidget("/widget/frame?key=wk_aaaaaaaaaaaaaaaaaaaaaaaaaa")).statusCode).toBe(404);
    expect((await onWidget("/widget/frame?key=%22%3E%3Cscript%3E")).body).not.toContain("<script>");
    await admin("PATCH", { status: "active" });
  });

  it("the frame's own requests (Origin = widget origin) reach the visitor API; polling is limited per visitor", async () => {
    const s = await app.inject({ method: "POST", url: "/widget/v1/session", headers: { host: WIDGET_HOST, origin: WIDGET, "tickzy-widget-key": key }, payload: {} });
    expect(s.statusCode).toBe(200);
    const token = s.json().visitor_token as string;
    const poll = (tok: string) => onWidget("/widget/v1/messages", { origin: WIDGET, "tickzy-widget-key": key, authorization: `Visitor ${tok}` });
    let last = 0;
    for (let i = 0; i < 61; i++) last = (await poll(token)).statusCode;
    expect(last).toBe(429);
    const other = (await app.inject({ method: "POST", url: "/widget/v1/session", headers: { host: WIDGET_HOST, "tickzy-widget-key": key }, payload: {} })).json().visitor_token;
    expect((await poll(other)).statusCode).toBe(200); // one busy visitor does not block the others
    clock += 61_000;
  });

  it("config: WIDGET_ORIGIN must be its own host, https in production", () => {
    const base = { DATABASE_URL: "postgres://a@b/c", NODE_ENV: "development", APP_ORIGIN: "http://localhost:5173" };
    expect(() => loadConfig({ ...base, WIDGET_ORIGIN: "http://localhost:5173" })).toThrow(/different host/);
    expect(() => loadConfig({ ...base, WIDGET_ORIGIN: "http://files.test", FILES_ORIGIN: "http://files.test" })).toThrow(/different host/);
    expect(() => loadConfig({ ...base, WIDGET_ORIGIN: "http://widget.localhost:3000" })).not.toThrow();
    expect(() => loadConfig({ ...base, NODE_ENV: "production", COOKIE_SECURE: "true", APP_ORIGIN: "https://app.tickzy.test", WIDGET_ORIGIN: "http://widget.tickzy.test" })).toThrow(/https in production/);
  });
});
