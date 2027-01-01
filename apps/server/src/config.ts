import { z } from "zod";
import { parseDsn } from "./lib/error-reporter.ts";
import { parseKeyring } from "./lib/vault.ts";
import { SLACK_FILES_ORIGIN } from "./lib/slack-files.ts";

const ConfigSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    HOST: z.string().default("0.0.0.0"),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
    DATABASE_URL: z.string().url(),
    /** Folder of the built web app (ADR-065): served by the api/web roles on APP_ORIGIN. Unset in development (Vite serves it). */
    WEB_DIR: z.string().min(1).optional(),
    /** What is running (the git commit), set by the image build; shown by /healthz. */
    RELEASE: z.string().regex(/^[\w.-]{1,64}$/).default("dev"),
    /** Where this runs, for error reports and metrics: "staging", "production"… */
    ENVIRONMENT: z.string().regex(/^[\w-]{1,40}$/).default("development"),
    /** Error tracking (ADR-066): the project's DSN. Unset = errors are only logged. */
    SENTRY_DSN: z.url().optional(),
    /** Prometheus metrics on a port of their own, never on the public one. Unset = off. */
    METRICS_PORT: z.coerce.number().int().min(1).max(65535).optional(),
    AUTH_DEV_MODE: z
      .enum(["true", "false"])
      .default("false")
      .transform((v) => v === "true"),
    /** Web app origin: used in sign-in links and as the CSRF Origin allow-list (comma-separate extra origins in ALLOWED_ORIGINS). */
    APP_ORIGIN: z.url().default("http://localhost:5173"),
    ALLOWED_ORIGINS: z.string().default(""),
    COOKIE_SECURE: z
      .enum(["true", "false"])
      .default("true")
      .transform((v) => v === "true"),
    /** System email and email replies (ADR-015, ADR-034): "console" (development only) or "postmark". */
    EMAIL_TRANSPORT: z.enum(["console", "postmark"]).default("console"),
    POSTMARK_SERVER_TOKEN: z.string().min(10).max(200).optional(),
    /** Postmark API base (tests point it at a fake); https required in production. */
    POSTMARK_API_URL: z.url().default("https://api.postmarkapp.com"),
    /** Account-level token for the Domains API (custom sending domains, T-303b-1). Never sent by the sending path. */
    POSTMARK_ACCOUNT_TOKEN: z.string().min(10).max(200).optional(),
    /** Verified sender address (a confirmed Postmark sender signature/domain) for system email and replies. */
    EMAIL_FROM_ADDRESS: z.email().optional(),
    EMAIL_FROM_NAME: z.string().trim().min(1).max(80).default("Tickzy"),
    /**
     * Which proxies may set X-Forwarded-For (client IP drives rate limits). "false" (default) = use the socket
     * address; a number = trust that many hops; otherwise a comma-separated list of proxy addresses/CIDRs.
     */
    TRUST_PROXY: z.string().default("false"),
    RATE_LIMIT_PER_MIN: z.coerce.number().int().min(1).default(600),
    RATE_LIMIT_IP_PER_MIN: z.coerce.number().int().min(1).default(1200),
    RATE_LIMIT_AUTH_PER_MIN: z.coerce.number().int().min(1).default(20),
    /** Provider webhooks accepted per workspace per minute (T-301; one noisy customer cannot starve the others). */
    INGEST_PER_WORKSPACE_PER_MIN: z.coerce.number().int().min(1).default(600),
    /** Days raw provider payloads (inbound_events) are kept once handled (threat model §6.1). */
    INBOUND_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
    /**
     * Inbound email (T-302a, ADR-033). The domain whose MX points at Postmark (forwarding addresses live on it) and
     * the HTTP Basic credentials embedded in Postmark's inbound webhook URL. Email is enabled only when all are set.
     */
    // Operator-supplied config (not request input), length-capped by the lookahead.
    // eslint-disable-next-line security/detect-unsafe-regex
    INBOUND_EMAIL_DOMAIN: z.string().regex(/^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "a lower-case domain name").optional(),
    POSTMARK_INBOUND_USER: z.string().min(8).max(100).optional(),
    POSTMARK_INBOUND_PASSWORD: z.string().min(24, "use at least 24 random characters").max(200).optional(),
    /**
     * Attachment import (T-302b-2, ADR-036). Storage: `none` (files recorded as not stored), `s3` (R2 or any S3 API),
     * `fs` (development/tests only). Scanner: `clamav` (clamd TCP) or `none` (development only — files stay
     * `unscanned`). Production requires https S3 storage with a scanner, or no storage at all.
     */
    ATTACHMENT_STORAGE: z.enum(["none", "s3", "fs"]).default("none"),
    S3_ENDPOINT: z.url().optional(),
    S3_BUCKET: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, "an S3 bucket name").optional(),
    S3_ACCESS_KEY_ID: z.string().min(1).max(200).optional(),
    S3_SECRET_ACCESS_KEY: z.string().min(1).max(200).optional(),
    S3_REGION: z.string().min(1).max(50).default("auto"),
    ATTACHMENT_FS_DIR: z.string().min(1).optional(),
    ATTACHMENT_SCANNER: z.enum(["none", "clamav"]).default("none"),
    /** Separate origin that serves attachment bytes (ADR-036, SEC-14) and the key that signs its short-lived links. */
    FILES_ORIGIN: z.url().optional(),
    /** Separate origin that serves the chat widget's iframe, loader and visitor API (ADR-043, T-308b). */
    WIDGET_ORIGIN: z.url().optional(),
    /** How long a team reply may stay unseen in the widget before it is emailed to a verified visitor (T-308c). */
    WIDGET_EMAIL_DELAY_SECONDS: z.coerce.number().int().min(10).max(86_400).optional(),
    FILES_SIGNING_SECRET: z.string().min(32, "use at least 32 random characters").max(200).optional(),
    CLAMD_HOST: z.string().min(1).default("127.0.0.1"),
    CLAMD_PORT: z.coerce.number().int().min(1).max(65535).default(3310),
    /**
     * Slack app (T-304, ADR-038): OAuth client of the operator's Slack app; the signing secret verifies events (T-305).
     * Provider tokens are envelope-encrypted with TOKEN_ENCRYPTION_KEYS (`kid:base64-32-bytes,…`, first = current).
     */
    SLACK_CLIENT_ID: z.string().min(5).max(100).optional(),
    SLACK_CLIENT_SECRET: z.string().min(10).max(200).optional(),
    SLACK_SIGNING_SECRET: z.string().min(10).max(200).optional(),
    /** Where Slack serves file bytes; the bot token is only ever sent there. Another origin is for local tests only. */
    SLACK_FILES_ORIGIN: z.url().default(SLACK_FILES_ORIGIN),
    SLACK_API_URL: z.url().default("https://slack.com"),
    TOKEN_ENCRYPTION_KEYS: z.string().min(10).max(4000).optional(),
    /**
     * AI provider (T-501a, ADR-059): "none" (default: AI features are unavailable), "anthropic", or "fake" (development
     * and tests: fixed answers, no network). Each workspace admin still has to turn AI on.
     */
    AI_PROVIDER: z.enum(["none", "fake", "anthropic"]).default("none"),
    ANTHROPIC_API_KEY: z.string().min(10).max(300).optional(),
    ANTHROPIC_API_URL: z.url().default("https://api.anthropic.com"),
    /** The most a workspace may spend on AI per month, whatever cap its admin sets: the operator pays the provider. */
    AI_MAX_MONTHLY_CAP_USD: z.coerce.number().int().min(0).max(100_000).default(100),
    /** Google / Microsoft sign-in (T-101b, ADR-024). A provider is offered only when its client id and secret are set. */
    GOOGLE_CLIENT_ID: z.string().optional(),
    GOOGLE_CLIENT_SECRET: z.string().optional(),
    GOOGLE_ISSUER: z.url().default("https://accounts.google.com"),
    MICROSOFT_CLIENT_ID: z.string().optional(),
    MICROSOFT_CLIENT_SECRET: z.string().optional(),
    MICROSOFT_ISSUER: z.url().default("https://login.microsoftonline.com/common/v2.0"),
  })
  .superRefine((c, ctx) => {
    if (c.NODE_ENV === "production" && c.AUTH_DEV_MODE) {
      ctx.addIssue({ code: "custom", path: ["AUTH_DEV_MODE"], message: "AUTH_DEV_MODE must never be enabled in production" });
    }
    if (c.NODE_ENV === "production" && !c.APP_ORIGIN.startsWith("https://")) {
      ctx.addIssue({ code: "custom", path: ["APP_ORIGIN"], message: "APP_ORIGIN must be set, with https, in production" });
    }
    if (c.SENTRY_DSN) {
      try { parseDsn(c.SENTRY_DSN); } catch (err) { ctx.addIssue({ code: "custom", path: ["SENTRY_DSN"], message: (err as Error).message }); }
      if (c.NODE_ENV === "production" && !c.SENTRY_DSN.startsWith("https://")) ctx.addIssue({ code: "custom", path: ["SENTRY_DSN"], message: "SENTRY_DSN must use https in production" });
    }
    if (c.METRICS_PORT !== undefined && c.METRICS_PORT === c.PORT) {
      ctx.addIssue({ code: "custom", path: ["METRICS_PORT"], message: "METRICS_PORT must not be the public port" });
    }
    if (c.NODE_ENV === "production" && c.EMAIL_TRANSPORT === "console") {
      ctx.addIssue({ code: "custom", path: ["EMAIL_TRANSPORT"], message: "console email transport is for development only; use EMAIL_TRANSPORT=postmark" });
    }
    if (c.EMAIL_TRANSPORT === "postmark" && (!c.POSTMARK_SERVER_TOKEN || !c.EMAIL_FROM_ADDRESS)) {
      ctx.addIssue({ code: "custom", path: ["POSTMARK_SERVER_TOKEN"], message: "EMAIL_TRANSPORT=postmark needs POSTMARK_SERVER_TOKEN and EMAIL_FROM_ADDRESS" });
    }
    if (c.NODE_ENV === "production" && !c.POSTMARK_API_URL.startsWith("https://")) {
      ctx.addIssue({ code: "custom", path: ["POSTMARK_API_URL"], message: "POSTMARK_API_URL must use https in production" });
    }
    for (const key of ["GOOGLE_ISSUER", "MICROSOFT_ISSUER"] as const) {
      if (c.NODE_ENV === "production" && !c[key].startsWith("https://")) {
        ctx.addIssue({ code: "custom", path: [key], message: "identity provider issuers must use https in production" });
      }
    }
    const email = [c.INBOUND_EMAIL_DOMAIN, c.POSTMARK_INBOUND_USER, c.POSTMARK_INBOUND_PASSWORD].filter(Boolean).length;
    if (email !== 0 && email !== 3) {
      ctx.addIssue({ code: "custom", path: ["INBOUND_EMAIL_DOMAIN"], message: "set INBOUND_EMAIL_DOMAIN, POSTMARK_INBOUND_USER and POSTMARK_INBOUND_PASSWORD together" });
    }
    if (c.ATTACHMENT_STORAGE === "s3" && (!c.S3_ENDPOINT || !c.S3_BUCKET || !c.S3_ACCESS_KEY_ID || !c.S3_SECRET_ACCESS_KEY)) {
      ctx.addIssue({ code: "custom", path: ["ATTACHMENT_STORAGE"], message: "ATTACHMENT_STORAGE=s3 needs S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY" });
    }
    if (c.ATTACHMENT_STORAGE === "fs" && !c.ATTACHMENT_FS_DIR) {
      ctx.addIssue({ code: "custom", path: ["ATTACHMENT_FS_DIR"], message: "ATTACHMENT_STORAGE=fs needs ATTACHMENT_FS_DIR" });
    }
    if (c.NODE_ENV === "production" && c.ATTACHMENT_STORAGE === "fs") {
      ctx.addIssue({ code: "custom", path: ["ATTACHMENT_STORAGE"], message: "filesystem attachment storage is for development only; use s3" });
    }
    if (c.NODE_ENV === "production" && c.ATTACHMENT_STORAGE === "s3" && !c.S3_ENDPOINT?.startsWith("https://")) {
      ctx.addIssue({ code: "custom", path: ["S3_ENDPOINT"], message: "S3_ENDPOINT must use https in production" });
    }
    if (c.NODE_ENV === "production" && c.ATTACHMENT_STORAGE !== "none" && c.ATTACHMENT_SCANNER === "none") {
      ctx.addIssue({ code: "custom", path: ["ATTACHMENT_SCANNER"], message: "stored attachments must be virus-scanned in production; set ATTACHMENT_SCANNER=clamav" });
    }
    if (c.ATTACHMENT_STORAGE !== "none" && (!c.FILES_ORIGIN || !c.FILES_SIGNING_SECRET)) {
      ctx.addIssue({ code: "custom", path: ["FILES_ORIGIN"], message: "attachment storage needs FILES_ORIGIN and FILES_SIGNING_SECRET (downloads are served from a separate origin)" });
    }
    if (c.FILES_ORIGIN) {
      const files = new URL(c.FILES_ORIGIN);
      if (allowedOrigins(c).some((o) => new URL(o).host === files.host)) {
        ctx.addIssue({ code: "custom", path: ["FILES_ORIGIN"], message: "FILES_ORIGIN must be a different host from the app (files must never run on the app's origin)" });
      }
      if (c.NODE_ENV === "production" && files.protocol !== "https:") {
        ctx.addIssue({ code: "custom", path: ["FILES_ORIGIN"], message: "FILES_ORIGIN must use https in production" });
      }
    }
    if (c.WIDGET_ORIGIN) {
      const widget = new URL(c.WIDGET_ORIGIN);
      const others = [...allowedOrigins(c), ...(c.FILES_ORIGIN ? [c.FILES_ORIGIN] : [])];
      if (others.some((o) => new URL(o).host === widget.host)) {
        ctx.addIssue({ code: "custom", path: ["WIDGET_ORIGIN"], message: "WIDGET_ORIGIN must be a different host from the app and the files origin (the widget runs inside customers' sites)" });
      }
      if (c.NODE_ENV === "production" && widget.protocol !== "https:") {
        ctx.addIssue({ code: "custom", path: ["WIDGET_ORIGIN"], message: "WIDGET_ORIGIN must use https in production" });
      }
    }
    if (!!c.SLACK_CLIENT_ID !== !!c.SLACK_CLIENT_SECRET || (!!c.SLACK_CLIENT_ID && !c.SLACK_SIGNING_SECRET)) {
      ctx.addIssue({ code: "custom", path: ["SLACK_CLIENT_ID"], message: "set SLACK_CLIENT_ID, SLACK_CLIENT_SECRET and SLACK_SIGNING_SECRET together" });
    }
    if (c.SLACK_CLIENT_ID && !c.TOKEN_ENCRYPTION_KEYS) {
      ctx.addIssue({ code: "custom", path: ["TOKEN_ENCRYPTION_KEYS"], message: "Slack needs TOKEN_ENCRYPTION_KEYS (provider tokens are stored encrypted)" });
    }
    if (c.TOKEN_ENCRYPTION_KEYS) {
      try { parseKeyring(c.TOKEN_ENCRYPTION_KEYS); } catch (err) { ctx.addIssue({ code: "custom", path: ["TOKEN_ENCRYPTION_KEYS"], message: (err as Error).message }); }
    }
    if (c.NODE_ENV === "production" && !c.SLACK_API_URL.startsWith("https://")) {
      ctx.addIssue({ code: "custom", path: ["SLACK_API_URL"], message: "SLACK_API_URL must use https in production" });
    }
    if (c.NODE_ENV === "production" && new URL(c.SLACK_FILES_ORIGIN).origin !== SLACK_FILES_ORIGIN) {
      ctx.addIssue({ code: "custom", path: ["SLACK_FILES_ORIGIN"], message: `SLACK_FILES_ORIGIN must be ${SLACK_FILES_ORIGIN} in production` });
    }
    if (c.AI_PROVIDER === "anthropic" && !c.ANTHROPIC_API_KEY) {
      ctx.addIssue({ code: "custom", path: ["ANTHROPIC_API_KEY"], message: "AI_PROVIDER=anthropic needs ANTHROPIC_API_KEY" });
    }
    if (c.NODE_ENV === "production" && c.AI_PROVIDER === "fake") {
      ctx.addIssue({ code: "custom", path: ["AI_PROVIDER"], message: "the fake AI provider is for development only" });
    }
    if (c.NODE_ENV === "production" && !c.ANTHROPIC_API_URL.startsWith("https://")) {
      ctx.addIssue({ code: "custom", path: ["ANTHROPIC_API_URL"], message: "ANTHROPIC_API_URL must use https in production" });
    }
    if (c.NODE_ENV === "production" && !c.COOKIE_SECURE) {
      ctx.addIssue({ code: "custom", path: ["COOKIE_SECURE"], message: "cookies must be Secure in production" });
    }
  });

export type Config = z.infer<typeof ConfigSchema>;

export function allowedOrigins(c: Pick<Config, "APP_ORIGIN" | "ALLOWED_ORIGINS">): string[] {
  const extra = c.ALLOWED_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean);
  return [...new Set([new URL(c.APP_ORIGIN).origin, ...extra.map((o) => new URL(o).origin)])];
}

/** Fastify `trustProxy` value from TRUST_PROXY. Never `true` (that would let any client pick its IP). */
export function trustProxySetting(value: string): false | string[] | ((address: string, hop: number) => boolean) {
  const v = value.trim();
  if (v === "" || v === "false") return false;
  if (/^\d+$/.test(v)) {
    const hops = Number(v);
    return (_address, hop) => hop < hops; // trust exactly `hops` proxies in front of us
  }
  if (v === "true") throw new Error("TRUST_PROXY=true would trust spoofed X-Forwarded-For; set a hop count or proxy addresses");
  return v.split(",").map((s) => s.trim()).filter(Boolean);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration: ${issues}`);
  }
  trustProxySetting(parsed.data.TRUST_PROXY); // fail fast on an unsafe value
  return parsed.data;
}
