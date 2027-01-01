import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import type { FastifyInstance } from "fastify";
import { webSecurityHeaders } from "@tickzy/shared/web-security";

/**
 * The built web app, served by the API itself (ADR-065): one origin for pages, `/v1` and the realtime socket, one
 * release for both, and the security headers from the same definition the browser suites run under. Read and
 * compressed once at startup; requests only look names up in a map, so no path can leave the folder.
 */
interface WebFile { type: string; cacheControl: string; raw: Buffer; br: Buffer | null; gzip: Buffer | null }
export interface WebApp { files: Map<string, WebFile>; headers: Record<string, string> }

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".webmanifest": "application/manifest+json", ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2",
};
const COMPRESSIBLE = new Set([".html", ".js", ".css", ".json", ".webmanifest", ".txt", ".svg"]);

export function loadWebApp(dir: string, filesOrigin?: string): WebApp {
  const files = new Map<string, WebFile>();
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- operator configuration (WEB_DIR), read at startup
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    const url = `/${path.relative(dir, full).split(path.sep).join("/")}`;
    const ext = path.extname(entry.name);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- a file listed from that folder
    const raw = readFileSync(full);
    const small = !COMPRESSIBLE.has(ext) || raw.length < 1024;
    files.set(url, {
      type: TYPES[ext] ?? "application/octet-stream",
      // Names under /assets/ contain a hash of the content; everything else must be asked for again after a release.
      cacheControl: url.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
      raw,
      br: small ? null : brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } }),
      gzip: small ? null : gzipSync(raw, { level: 9 }),
    });
  }
  if (!files.has("/index.html")) throw new Error(`WEB_DIR has no index.html: ${dir}`);
  return { files, headers: webSecurityHeaders(filesOrigin) };
}

/** Paths that belong to the API: an unknown one is a JSON 404, never the app. */
const API_PATHS = /^\/(v1|ingest|files|widget|healthz|readyz)(\/|$)/;

export function webAppRoutes(web: WebApp) {
  return async function routes(app: FastifyInstance): Promise<void> {
    app.route({
      method: ["GET", "HEAD"], url: "/*", schema: { hide: true },
      handler: async (req, reply) => {
        const pathname = req.url.split("?")[0]!;
        const known = web.files.get(pathname);
        // Anything else without a file extension is a page of the app (client-side routing).
        const file = known ?? (API_PATHS.test(pathname) || path.posix.extname(pathname) !== "" ? undefined : web.files.get("/index.html"));
        if (!file) return reply.callNotFound();
        void reply.headers(web.headers).header("Content-Type", file.type).header("Cache-Control", file.cacheControl).header("Vary", "Accept-Encoding");
        const accepted = new Set(String(req.headers["accept-encoding"] ?? "").split(",").map((e) => e.split(";").map((p) => p.trim()))
          .filter(([, q]) => q === undefined || Number(q.replace("q=", "")) > 0).map(([name]) => name!));
        if (file.br && accepted.has("br")) return reply.header("Content-Encoding", "br").send(file.br);
        if (file.gzip && accepted.has("gzip")) return reply.header("Content-Encoding", "gzip").send(file.gzip);
        return reply.send(file.raw);
      },
    });
  };
}
