import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { eq } from "drizzle-orm";
import { schema, withWorkspace, type Db } from "@tickzy/db";
import { resolveWidgetKey } from "./service.ts";
import { unsubscribeWidgetEmails } from "./notify.ts";

/**
 * Chat widget bundle (T-308b, ADR-043): plain browser files from `apps/widget/src`, served only on WIDGET_ORIGIN.
 * Read once at startup. The loader is versioned (`loader.v1.js`) and never changes, so customers can pin it with SRI.
 */
const ASSETS = new URL("../../../../widget/src/", import.meta.url);
const asset = (name: "loader.v1.js" | "frame.js" | "frame.css") =>
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed module-relative directory + one of three literal names
  readFileSync(new URL(name, ASSETS), "utf8");

export interface WidgetBundle { origin: string; loader: string; frameJs: string; frameCss: string; integrity: string }

export function loadWidgetBundle(origin: string): WidgetBundle {
  const loader = asset("loader.v1.js");
  return { origin: new URL(origin).origin, loader, frameJs: asset("frame.js"), frameCss: asset("frame.css"), integrity: `sha384-${createHash("sha384").update(loader).digest("base64")}` };
}

/** What Settings › Chat widget shows as the install snippet (null when this server has no widget origin). */
export const installInfo = (b: WidgetBundle | null) => (b ? { loader_url: `${b.origin}/widget/loader.v1.js`, integrity: b.integrity } : null);

/**
 * Root-level guard (like the files host, ADR-036): the widget host serves nothing but /widget/, and /widget/ is served on
 * no other host — the widget never runs on the app's origin, and the app's API is not reachable from the widget's.
 */
export function registerWidgetHostGuard(app: FastifyInstance, bundle: WidgetBundle): void {
  const host = new URL(bundle.origin).host;
  app.addHook("onRequest", async (req, reply) => {
    if ((req.host === host) !== req.url.startsWith("/widget/")) return reply.code(404).send({ error: { code: "not_found", message: "Not found" } });
  });
}

const FRAME_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'";
const page = (body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Chat</title>` +
  `<link rel="stylesheet" href="/widget/frame.css"></head>${body}</html>`;

export function widgetFrameRoutes(db: Db, bundle: WidgetBundle) {
  return async function routes(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>();
    const file = (path: string, type: string, body: string, extra: Record<string, string> = {}) =>
      r.get(path, { schema: { hide: true } }, async (_req, reply) => {
        for (const [k, v] of Object.entries({ "Content-Type": type, "Cache-Control": "public, max-age=300", ...extra })) void reply.header(k, v);
        return reply.send(body);
      });
    // Host pages load the loader cross-origin (with SRI, which needs CORS); the frame's own files stay same-origin.
    file("/widget/loader.v1.js", "text/javascript; charset=utf-8", bundle.loader, { "Access-Control-Allow-Origin": "*", "Cross-Origin-Resource-Policy": "cross-origin" });
    file("/widget/frame.js", "text/javascript; charset=utf-8", bundle.frameJs);
    file("/widget/frame.css", "text/css; charset=utf-8", bundle.frameCss);

    // Unsubscribe from widget reply emails (T-308c). GET only shows a confirmation (mail scanners prefetch links);
    // the POST does it. The token is unguessable and scoped to one conversation; the workspace id is not a secret.
    const UNSUB_CSP = "default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
    const Unsub = z.object({ w: z.string().max(40), t: z.string().max(64) });
    const doc = (body: string) => page(`<body class="tz-doc"><main class="tz-page">${body}</main></body>`);
    app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 1024 }, (_req, _body, done) => done(null, {}));
    r.get("/widget/unsubscribe", { schema: { hide: true, querystring: Unsub } }, async (req, reply) => {
      const action = `/widget/unsubscribe?w=${encodeURIComponent(req.query.w)}&t=${encodeURIComponent(req.query.t)}`;
      void reply.header("Content-Security-Policy", UNSUB_CSP).header("Content-Type", "text/html; charset=utf-8");
      return reply.send(doc(`<h1>Stop emails about this chat?</h1><p>You will no longer get an email when the team replies in this chat while you are away.</p>` +
        `<form method="post" action="${action.replace(/&/g, "&amp;")}"><button type="submit" class="tz-send">Stop emails</button></form>`));
    });
    r.post("/widget/unsubscribe", { schema: { hide: true, querystring: Unsub } }, async (req, reply) => {
      const ok = await unsubscribeWidgetEmails(db, req.query.w, req.query.t);
      void reply.header("Content-Security-Policy", UNSUB_CSP).header("Content-Type", "text/html; charset=utf-8");
      return reply.code(ok ? 200 : 404).send(doc(ok
        ? `<h1>Done</h1><p role="status">You will no longer get emails about this chat.</p>`
        : `<h1>Link not valid</h1><p>This unsubscribe link is not valid or has expired.</p>`));
    });

    r.get("/widget/frame", { schema: { hide: true, querystring: z.object({ key: z.string().max(64) }) } }, async (req, reply) => {
      const target = await resolveWidgetKey(db, req.query.key);
      const origins = target
        ? await withWorkspace(db, { workspaceId: target.workspaceId }, async (tx) => {
          const [e] = await tx.select({ settings: schema.channelEndpoints.settings }).from(schema.channelEndpoints).where(eq(schema.channelEndpoints.id, target.endpointId));
          return ((e?.settings as { allowed_origins?: string[] } | undefined)?.allowed_origins ?? []);
        })
        : [];
      // Browsers render the frame only inside the widget's allowed sites; with none configured, nowhere.
      // Origins were normalised on save (scheme://host[:port]), so they are safe CSP source expressions.
      const ancestors = origins.length ? origins.join(" ") : "'none'";
      void reply.header("Content-Security-Policy", `${FRAME_CSP}; frame-ancestors ${ancestors}`).header("Content-Type", "text/html; charset=utf-8");
      if (!target) return reply.code(404).send(page(`<body><p class="tz-status">This chat is not available.</p></body>`));
      // The key matched /^wk_[a-z2-7]{26}$/ in resolveWidgetKey, so it is safe in an attribute.
      return reply.send(page(`<body data-tickzy-key="${req.query.key}"><script type="module" src="/widget/frame.js"></script></body>`));
    });
  };
}
