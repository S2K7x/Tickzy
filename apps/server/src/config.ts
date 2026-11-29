import { z } from "zod";

const ConfigSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    HOST: z.string().default("0.0.0.0"),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
    DATABASE_URL: z.string().url(),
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
