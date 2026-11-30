import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type { ObjectStore } from "../../lib/storage.ts";
import { contentDisposition, type FileLinks } from "../../lib/file-links.ts";
import { INLINE_IMAGE_TYPES } from "../../lib/scanner.ts";

/**
 * Root-level guard (registered before every route): nothing but /files/ is reachable on the files host, and /files/
 * is reachable on no other host — so a file can never be served from the app/API origin, nor the API from the files one.
 */
export function registerFilesHostGuard(app: FastifyInstance, links: FileLinks): void {
  const filesHost = new URL(links.origin).host;
  app.addHook("onRequest", async (req, reply) => {
    if ((req.host === filesHost) !== req.url.startsWith("/files/")) return reply.code(404).send({ error: { code: "not_found", message: "Not found" } });
  });
}

/**
 * Attachment bytes, served ONLY on the separate files origin (ADR-036, SEC-14): a file can never run as a page of the
 * app's origin, cookies of the app are never sent here, and every response forbids rendering it as a document.
 * The signed link is the only credential (issued by the RLS-scoped timeline API).
 */
export function fileRoutes(store: ObjectStore, links: FileLinks) {
  return async function routes(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>();
    r.get("/files/f", { schema: { hide: true, querystring: z.object({ t: z.string().min(10).max(4096) }) } }, async (req, reply) => {
      const claims = links.verify(req.query.t);
      if (!claims) return reply.code(404).send({ error: { code: "not_found", message: "This link has expired or is invalid." } });
      const bytes = await store.get(claims.k);
      if (!bytes) return reply.code(404).send({ error: { code: "not_found", message: "The file no longer exists." } });
      const inline = claims.d === "inline" && INLINE_IMAGE_TYPES.has(claims.t);
      return reply
        .header("Content-Type", inline ? claims.t : "application/octet-stream")
        .header("Content-Disposition", contentDisposition(inline ? "inline" : "attachment", claims.n))
        .header("Content-Security-Policy", "default-src 'none'; sandbox")
        // Inline images are embedded by the app, a different site from the files domain (isolation), so they must be
        // cross-origin readable; the short-lived signed link is the access control. Downloads are navigations (CORP
        // does not apply to them) and stay unembeddable.
        .header("Cross-Origin-Resource-Policy", inline ? "cross-origin" : "same-origin")
        .header("Cache-Control", "private, max-age=300")
        .send(bytes);
    });
  };
}
