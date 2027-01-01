import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import type { FastifyInstance } from "fastify";
import { webSecurityHeaders } from "@tickzy/shared/web-security";
import { buildApp } from "../app.ts";
import { setupTestApp, testConfig } from "../test-helpers.ts";
import { loadWebApp } from "./web-app.ts";

/** T-606 (ADR-065): the API serves the built web app on its own origin, with the web app's exact security headers. */
let t: Awaited<ReturnType<typeof setupTestApp>>;
let app: FastifyInstance;
let dir = "";
const HTML = `<!doctype html><title>Tickzy</title><div id="root"></div>${" ".repeat(2000)}`;
const files = "https://files.tickzy.test";

beforeAll(async () => {
  t = await setupTestApp();
  dir = await mkdtemp(path.join(tmpdir(), "tz-web-"));
  /* eslint-disable security/detect-non-literal-fs-filename -- this test's own temporary folder */
  await mkdir(path.join(dir, "web/assets"), { recursive: true });
  await writeFile(path.join(dir, "web/index.html"), HTML);
  await writeFile(path.join(dir, "web/theme-init.js"), "1;");
  await writeFile(path.join(dir, "web/assets/index-abc123.js"), "console.log(1);".repeat(200));
  await writeFile(path.join(dir, "secret.txt"), "outside");
  /* eslint-enable security/detect-non-literal-fs-filename */
  app = await buildApp({ config: { ...testConfig, WEB_DIR: path.join(dir, "web"), FILES_ORIGIN: files }, database: t.database, email: t.email });
});
afterAll(async () => { await app.close(); await t.teardown(); await rm(dir, { recursive: true, force: true }); });

describe("web app served by the API", () => {
  it("serves the app for every page address with exactly the web security headers and HSTS", async () => {
    for (const url of ["/", "/inbox?issue=TST-1", "/settings/privacy", "/sign-in"]) {
      const res = await app.inject({ url, headers: { cookie: "__Host-tz_session=expired.nonsense" } });
      expect(res.statusCode, url).toBe(200);
      expect(res.body, url).toBe(HTML);
      for (const [name, value] of Object.entries(webSecurityHeaders(files))) expect(res.headers[name.toLowerCase()], name).toBe(value);
      expect(res.headers["strict-transport-security"]).toContain("max-age=63072000");
      expect(res.headers["cache-control"]).toBe("no-cache");
      expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
    }
    expect((await app.inject({ method: "HEAD", url: "/" })).statusCode).toBe(200);
  });

  it("hashed assets are cached for good, others are checked again; compressed as the browser accepts", async () => {
    const asset = await app.inject({ url: "/assets/index-abc123.js", headers: { "accept-encoding": "gzip, deflate, br" } });
    expect(asset.headers).toMatchObject({ "cache-control": "public, max-age=31536000, immutable", "content-encoding": "br", "content-type": "text/javascript; charset=utf-8", vary: "Accept-Encoding" });
    expect(brotliDecompressSync(asset.rawPayload).toString()).toContain("console.log");
    const gzip = await app.inject({ url: "/", headers: { "accept-encoding": "gzip, br;q=0" } });
    expect(gzip.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(gzip.rawPayload).toString()).toBe(HTML);
    const small = await app.inject({ url: "/theme-init.js", headers: { "accept-encoding": "br" } });
    expect([small.headers["content-encoding"], small.headers["cache-control"]]).toEqual([undefined, "no-cache"]);
  });

  it("unknown API addresses and missing files stay 404; nothing outside the folder is reachable", async () => {
    for (const url of ["/v1/nope", "/v1", "/ingest/nope", "/files/x", "/widget/frame", "/assets/old-release.js", "/../secret.txt", "/..%2fsecret.txt", "/%2e%2e/secret.txt"]) {
      const res = await app.inject({ url });
      expect([res.statusCode, res.body.includes("outside"), res.body.includes("root")], url).toEqual([404, false, false]);
    }
    expect((await app.inject({ method: "POST", url: "/inbox", headers: { origin: testConfig.APP_ORIGIN } })).statusCode).toBe(404);
    expect((await app.inject({ url: "/healthz" })).json().status).toBe("ok");
  });

  it("refuses to start without an index.html", () => {
    expect(() => loadWebApp(path.join(dir, "web/assets"))).toThrow(/index\.html/);
  });
});
