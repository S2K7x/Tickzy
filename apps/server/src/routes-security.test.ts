import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { auth, setupTestApp, TEST_ORIGIN } from "./test-helpers.ts";

// Input checks run before a handler and would answer 422 first. They are switched off here, so every handler is reached
// and has to refuse by itself (SEC-3, SEC-4; T-604).
vi.mock("fastify-type-provider-zod", async (original) => ({ ...(await original<typeof import("fastify-type-provider-zod")>()), validatorCompiler: () => (data: unknown) => ({ value: data ?? {} }) }));

/** Reachable without signing in, each for a reason. A new route belongs here only after thinking about it. */
const PUBLIC = [
  "GET /v1/auth/providers", "GET /v1/auth/oauth/{provider}/start", "GET /v1/auth/oauth/{provider}/callback", // signing in
  "POST /v1/auth/magic-link", "POST /v1/auth/magic-link/verify",
  "POST /v1/invitations/preview", // the token in the body is the permission
  "POST /v1/notification-preferences/unsubscribe", // so is the one in an email's unsubscribe link
  "POST /v1/client-errors", // browser errors before sign-in
  "GET /v1/channels/slack/oauth/callback", // a browser redirect: without the session that started it, it only redirects to an error
];
/** What a viewer may change: their own things, and notes. Everything else must answer 403. */
const OWN = [
  /^(POST|PATCH|DELETE|PUT) \/v1\/(views|notifications|notification-preferences|auth|invitations\/accept)/, /^POST \/v1\/workspaces$/, /^POST \/v1\/issues\/\{ref\}\/(messages|notes)$/,
];

let t: Awaited<ReturnType<typeof setupTestApp>>;
let routes: { method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; path: string; name: string }[];
let viewer: string;
let ws: string;
const call = (r: (typeof routes)[number], headers: Record<string, string>) =>
  t.app.inject({ method: r.method, url: r.path.replace(/\{[^}]+\}/g, "xxx_01ARZ3NDEKTSV4RRFFQ69G5FAV"), headers: { origin: TEST_ORIGIN, ...headers }, ...(r.method === "GET" ? {} : { payload: {} }) });

beforeAll(async () => {
  t = await setupTestApp();
  const doc = (await t.app.inject({ url: "/v1/openapi.json" })).json() as { paths: Record<string, Record<string, unknown>> };
  routes = Object.entries(doc.paths).flatMap(([path, methods]) => Object.keys(methods).map((m) => ({ method: m.toUpperCase() as "GET", path, name: `${m.toUpperCase()} ${path}` })))
    .filter((r) => !r.path.startsWith("/widget/")); // visitors, with their own tokens: widget.test.ts
  const admin = await t.createUser("admin@routes.test");
  viewer = await t.createUser("viewer@routes.test");
  ws = (await t.app.inject({ method: "POST", url: "/v1/workspaces", headers: { ...auth(admin), origin: TEST_ORIGIN }, payload: { name: "Routes", slug: "routes", issue_prefix: "RTS" } })).json().id;
  await t.owner.query("INSERT INTO memberships (id, workspace_id, user_id, role, status) VALUES ('mem_01ARZ3NDEKTSV4RRFFQ69G5FAV', $1, $2, 'viewer', 'active')", [ws, viewer]);
});
afterAll(() => t.teardown());

describe("every route of the API (T-604)", () => {
  it("refuses callers it does not know, except the listed public ones", async () => {
    expect(routes.length).toBeGreaterThan(90);
    const open: string[] = [];
    for (const r of routes) {
      if (PUBLIC.includes(r.name)) continue;
      const status = (await call(r, {})).statusCode;
      if (status !== 401) open.push(`${r.name} → ${status}`);
    }
    expect(open).toEqual([]);
    expect(PUBLIC.filter((name) => !routes.some((r) => r.name === name))).toEqual([]); // no stale exceptions
  });

  it("refuses members of another workspace", async () => {
    const stranger = await t.createUser("stranger@routes.test");
    const open: string[] = [];
    for (const r of routes.filter((r) => !PUBLIC.includes(r.name))) {
      const res = await call(r, auth(stranger, ws));
      if (res.statusCode < 300) open.push(`${r.name} → ${res.statusCode} ${res.body.slice(0, 80)}`);
    }
    // These concern the person, not a workspace.
    expect(open.filter((o) => !/ \/v1\/(auth\/|me\/|workspaces )/.test(o))).toEqual([]);
  });

  it("lets a viewer change nothing but their own things and notes", async () => {
    const open: string[] = [];
    for (const r of routes.filter((r) => r.method !== "GET" && !PUBLIC.includes(r.name) && !OWN.some((o) => o.test(r.name)))) {
      const status = (await call(r, auth(viewer, ws))).statusCode;
      if (status !== 403) open.push(`${r.name} → ${status}`);
    }
    expect(open).toEqual([]);
  });
});
