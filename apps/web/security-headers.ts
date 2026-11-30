/**
 * Security headers for the web app (T-110, threat model TM-4). One definition: `vite preview` serves the build with
 * it (so every browser suite runs under the real policy), and production hosting must send exactly these headers
 * (docs/operations/security-headers.md). Everything is same-origin: fonts are self-hosted, there is no inline script.
 */
/**
 * Attachment images are served from a separate files origin (ADR-036, SEC-14); it is the only other origin images may
 * come from. Set TICKZY_FILES_ORIGIN for `vite preview`/hosting to the server's FILES_ORIGIN (no wildcard, exact origin).
 */
// Build-time configuration, read by Vite's Node process (undefined in the browser bundle).
const FILES_ORIGIN = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.TICKZY_FILES_ORIGIN;
const filesOrigin = FILES_ORIGIN ? new URL(FILES_ORIGIN).origin : "";

export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  `img-src 'self' data:${filesOrigin ? ` ${filesOrigin}` : ""}`,
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export const WEB_SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": CONTENT_SECURITY_POLICY,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "Cross-Origin-Opener-Policy": "same-origin",
};
