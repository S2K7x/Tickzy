import { webSecurityHeaders } from "@tickzy/shared/web-security";

/**
 * `vite preview` serves the build with the production headers, so every browser suite runs under the real policy.
 * Set TICKZY_FILES_ORIGIN to the server's FILES_ORIGIN to allow inline email images (ADR-036).
 */
// Read by Vite's Node process (undefined in the browser bundle).
const FILES_ORIGIN = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.TICKZY_FILES_ORIGIN;

export const WEB_SECURITY_HEADERS: Record<string, string> = webSecurityHeaders(FILES_ORIGIN || undefined);
export const CONTENT_SECURITY_POLICY = WEB_SECURITY_HEADERS["Content-Security-Policy"]!;
