/**
 * Security headers of the web app's document and files (T-110, threat model TM-4). One definition for everything that
 * serves the build: the API server in production (ADR-065) and `vite preview` in the browser suites. Everything is
 * same-origin: fonts are self-hosted, there is no inline script.
 * `filesOrigin` (ADR-036, SEC-14) is the only other origin images may come from: an exact origin, no wildcard.
 */
export function webSecurityHeaders(filesOrigin?: string): Record<string, string> {
  const files = filesOrigin ? ` ${new URL(filesOrigin).origin}` : "";
  return {
    "Content-Security-Policy": [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      `img-src 'self' data:${files}`,
      "font-src 'self'",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join("; "),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "DENY",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
    "Cross-Origin-Opener-Policy": "same-origin",
  };
}
