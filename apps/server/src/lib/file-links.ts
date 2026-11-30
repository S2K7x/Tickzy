import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Short-lived signed links to attachment bytes on the separate files origin (ADR-036, SEC-14). The link is the only
 * credential: it names the object, the forced filename and type, how it may be shown, and when it expires, all under
 * an HMAC-SHA256 of FILES_SIGNING_SECRET. It is issued only by the authenticated, RLS-scoped API, and only for files
 * that are safe to serve (scanned clean; `unscanned` in development).
 */
export interface FileLinkClaims {
  /** Object key. */ k: string;
  /** Filename for Content-Disposition. */ n: string;
  /** Content-Type to send (only used inline; downloads are always application/octet-stream). */ t: string;
  /** "inline" only for byte-verified raster images; everything else downloads. */ d: "attachment" | "inline";
  /** Expiry, epoch seconds. */ e: number;
}
export interface FileLinks {
  readonly origin: string;
  url(claims: Omit<FileLinkClaims, "e">, ttlSeconds?: number): string;
  verify(token: string): FileLinkClaims | null;
}

const b64url = (b: Buffer) => b.toString("base64url");

export function createFileLinks(opts: { origin: string; secret: string; now?: () => number; defaultTtlSeconds?: number }): FileLinks {
  const origin = new URL(opts.origin).origin;
  const now = opts.now ?? Date.now;
  const mac = (data: string) => createHmac("sha256", opts.secret).update(`tickzy-file-link\n${data}`).digest();
  return {
    origin,
    url(claims, ttlSeconds = opts.defaultTtlSeconds ?? 1800) {
      const body = b64url(Buffer.from(JSON.stringify({ ...claims, e: Math.floor(now() / 1000) + ttlSeconds })));
      // In the query string: Fastify caps path parameters at 100 characters; the route validates the length itself.
      return `${origin}/files/f?t=${body}.${b64url(mac(body))}`;
    },
    verify(token) {
      if (token.length > 4096) return null;
      const dot = token.indexOf(".");
      if (dot <= 0) return null;
      const body = token.slice(0, dot);
      const sig = Buffer.from(token.slice(dot + 1), "base64url");
      const expected = mac(body);
      if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) return null;
      try {
        const c = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as FileLinkClaims;
        if (typeof c.k !== "string" || typeof c.n !== "string" || typeof c.t !== "string" || (c.d !== "attachment" && c.d !== "inline") || typeof c.e !== "number") return null;
        return c.e * 1000 > now() ? c : null;
      } catch {
        return null;
      }
    },
  };
}

/** RFC 6266 Content-Disposition with an ASCII fallback and the exact UTF-8 name. */
export function contentDisposition(kind: "attachment" | "inline", filename: string): string {
  const ascii = [...filename].map((ch) => (ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) < 0x7f && ch !== '"' && ch !== "\\" ? ch : "_")).join("");
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}
