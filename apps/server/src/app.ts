import Fastify, { type FastifyInstance } from "fastify";
import swagger from "@fastify/swagger";
import cookie from "@fastify/cookie";
import websocket from "@fastify/websocket";
import { jsonSchemaTransform, serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import { newId } from "@tickzy/shared";
import { pendingMigrations, type Database } from "@tickzy/db";
import { allowedOrigins, trustProxySetting, type Config } from "./config.ts";
import { MemoryRateLimitStore, registerRateLimitAfterAuth, registerRateLimitBeforeAuth, type RateLimitStore } from "./http/rate-limit.ts";
import type { EmailTransport } from "./lib/email.ts";
import { createAuthService } from "./modules/auth/service.ts";
import { authRoutes } from "./modules/auth/routes.ts";
import { oauthRoutes } from "./modules/auth/oauth-routes.ts";
import { createOidc } from "./modules/auth/oidc.ts";
import { registerErrorHandling } from "./http/errors.ts";
import { registerAuth } from "./http/auth.ts";
import { workspaceRoutes } from "./modules/workspaces/routes.ts";
import { privacyRoutes } from "./modules/privacy/routes.ts";
import { auditRoutes } from "./modules/audit/routes.ts";
import { memberRoutes } from "./modules/members/routes.ts";
import { apiTokenRoutes } from "./modules/api-tokens/routes.ts";
import { customerRoutes } from "./modules/customers/routes.ts";
import { issueRoutes } from "./modules/issues/routes.ts";
import { searchRoutes } from "./modules/search/routes.ts";
import type { ErrorReporter } from "./lib/error-reporter.ts";
import { loggerOptions } from "./lib/logging.ts";
import { registerHttpMetrics, type Metrics } from "./lib/metrics.ts";
import { clientErrorRoutes } from "./modules/ops/client-errors.ts";
import { loadWebApp, webAppRoutes } from "./http/web-app.ts";
import { registerSecurityHeaders } from "./http/security-headers.ts";
import { taxonomyRoutes } from "./modules/taxonomy/routes.ts";
import { slaRoutes } from "./modules/sla/routes.ts";
import { aiRoutes } from "./modules/ai/routes.ts";
import { knowledgeRoutes } from "./modules/knowledge/routes.ts";
import type { AiGateway } from "./modules/ai/gateway.ts";
import { teamsRoutes } from "./modules/teams/routes.ts";
import { ingestRoutes } from "./modules/ingest/routes.ts";
import type { SuppressionClient } from "./lib/postmark.ts";
import { emailRoutes } from "./modules/email/routes.ts";
import { createIngestRegistry, type IngestRegistry } from "./modules/ingest/channel.ts";
import type { ObjectStore } from "./lib/storage.ts";
import type { PostmarkAccountClient } from "./lib/postmark-account.ts";
import { createFileLinks } from "./lib/file-links.ts";
import { createVault, localKeyWrapper, parseKeyring } from "./lib/vault.ts";
import { createSlackApi, type SlackApi } from "./lib/slack-api.ts";
import { createSlackService, type SlackDeps } from "./modules/slack/service.ts";
import { createMemberSlackService } from "./modules/slack/member-account.ts";
import { slackRoutes } from "./modules/slack/routes.ts";
import { installInfo, loadWidgetBundle, registerWidgetHostGuard, widgetFrameRoutes } from "./modules/widget/frame-routes.ts";
import { widgetRoutes } from "./modules/widget/routes.ts";
import { fileRoutes, registerFilesHostGuard } from "./modules/attachments/routes.ts";
import { viewRoutes } from "./modules/views/routes.ts";
import { analyticsRoutes } from "./modules/analytics/routes.ts";
import { notificationRoutes } from "./modules/notifications/routes.ts";
import { realtimeGateway } from "./modules/realtime/gateway.ts";
import { messageRoutes } from "./modules/messages/routes.ts";
import { createDeliveryRegistry, type DeliveryRegistry } from "./modules/messages/delivery.ts";
import { createApiTokenService } from "./modules/api-tokens/service.ts";

export interface AppDeps {
  config: Pick<Config, "LOG_LEVEL" | "AUTH_DEV_MODE" | "APP_ORIGIN" | "ALLOWED_ORIGINS" | "COOKIE_SECURE" | "TRUST_PROXY" | "RATE_LIMIT_PER_MIN" | "RATE_LIMIT_IP_PER_MIN" | "RATE_LIMIT_AUTH_PER_MIN"> &
    Partial<Pick<Config, "WEB_DIR" | "RELEASE" | "INGEST_PER_WORKSPACE_PER_MIN" | "INBOUND_EMAIL_DOMAIN" | "FILES_ORIGIN" | "FILES_SIGNING_SECRET" | "WIDGET_ORIGIN" | "NODE_ENV" | "EMAIL_FROM_ADDRESS" | "SLACK_CLIENT_ID" | "SLACK_CLIENT_SECRET" | "SLACK_API_URL" | "TOKEN_ENCRYPTION_KEYS" | "AI_PROVIDER" | "AI_MAX_MONTHLY_CAP_USD">> &
    Partial<Pick<Config, "GOOGLE_CLIENT_ID" | "GOOGLE_CLIENT_SECRET" | "GOOGLE_ISSUER" | "MICROSOFT_CLIENT_ID" | "MICROSOFT_CLIENT_SECRET" | "MICROSOFT_ISSUER">>;
  database: Database;
  email: EmailTransport;
  rateLimitStore?: RateLimitStore;
  /** Outbound channel adapters (ADR-012); none until the first channel ships (M3). */
  channels?: DeliveryRegistry;
  /** Inbound channels (T-301); none until the first channel ships (email T-302, Slack T-305). */
  ingest?: IngestRegistry;
  /** Slack Web API (tests inject a fake); default: built from SLACK_CLIENT_ID/SECRET + SLACK_API_URL. */
  slackApi?: SlackApi | null;
  /** Postmark account API for custom sending domains (ADR-037); null → the feature is unavailable. */
  postmarkAccount?: PostmarkAccountClient | null;
  /** Unblocking recipients at Postmark (ADR-058); null → the feature is unavailable. */
  suppressions?: SuppressionClient | null;
  /** Attachment object storage (ADR-036); null → files are recorded as not stored. */
  files?: ObjectStore | null;
  /** AI features a member asks for (summaries, T-503a); null → they are unavailable. */
  ai?: AiGateway | null;
  /** Which surfaces this process serves (process roles, architecture §3). Default: both. */
  surfaces?: { api?: boolean; ingest?: boolean };
  /** Realtime revalidation interval (tests use a short one). */
  realtimeSweepMs?: number;
  /** Error tracking and metrics (ADR-066). */
  reporter?: ErrorReporter | null;
  metrics?: Metrics | null;
  now?: () => number;
}

export async function buildApp({ config, database, email, rateLimitStore = new MemoryRateLimitStore(), now, channels = createDeliveryRegistry(), ingest = createIngestRegistry(), files = null, postmarkAccount = null, suppressions = null, slackApi, ai = null, surfaces = {}, realtimeSweepMs, reporter = null, metrics = null }: AppDeps): Promise<FastifyInstance> {
  const serveApi = surfaces.api ?? true;
  const serveIngest = surfaces.ingest ?? true;
  const app = Fastify({
    logger: config.LOG_LEVEL === "silent" ? false : loggerOptions(config.LOG_LEVEL, reporter),
    genReqId: () => newId("request"),
    requestIdHeader: false,
    trustProxy: trustProxySetting(config.TRUST_PROXY),
  });
  if (metrics) registerHttpMetrics(app, metrics);
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook("onSend", async (req, reply) => {
    void reply.header("x-request-id", req.id);
  });

  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: { title: "Tickzy API", version: "v1" },
      components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
      security: [{ bearer: [] }],
    },
    transform: jsonSchemaTransform,
  });

  registerErrorHandling(app);
  await app.register(cookie);
  await app.register(websocket, { options: { maxPayload: 8192 } });
  const auth = createAuthService({ db: database.db, email, appOrigin: new URL(config.APP_ORIGIN).origin });
  const limits = { perPrincipal: config.RATE_LIMIT_PER_MIN, perIp: config.RATE_LIMIT_IP_PER_MIN, authPerIp: config.RATE_LIMIT_AUTH_PER_MIN };
  registerSecurityHeaders(app, { https: config.COOKIE_SECURE });
  // Attachment downloads (ADR-036): signed links to the separate files origin; the guard runs before every route.
  const fileLinks = files && config.FILES_ORIGIN && config.FILES_SIGNING_SECRET
    ? createFileLinks({ origin: config.FILES_ORIGIN, secret: config.FILES_SIGNING_SECRET, ...(now ? { now } : {}) })
    : null;
  if (fileLinks) registerFilesHostGuard(app, fileLinks);
  // Chat widget bundle (T-308b, ADR-043): its own origin, guarded the same way.
  const widgetBundle = config.WIDGET_ORIGIN ? loadWidgetBundle(config.WIDGET_ORIGIN) : null;
  if (widgetBundle) registerWidgetHostGuard(app, widgetBundle);
  registerRateLimitBeforeAuth(app, limits, rateLimitStore, now);
  const apiTokens = createApiTokenService(database.db);
  registerAuth(app, { devMode: config.AUTH_DEV_MODE, sessions: auth, apiTokens, cookieSecure: config.COOKIE_SECURE, allowedOrigins: allowedOrigins(config) });
  registerRateLimitAfterAuth(app, limits, rateLimitStore, now);

  app.get("/healthz", { schema: { hide: true } }, async () => ({ status: "ok", release: config.RELEASE ?? "dev" }));
  // Ready = the database answers and has every migration this release needs (architecture §12).
  let migrated = false;
  app.get("/readyz", { schema: { hide: true } }, async (req, reply) => {
    try {
      if (migrated) await database.pool.query("SELECT 1");
      else {
        const pending = await pendingMigrations(database.pool);
        if (pending.length) { req.log.warn({ pending }, "not ready: migrations are missing"); return reply.code(503).send({ status: "migrations pending" }); }
        migrated = true;
      }
      return { status: "ready" };
    } catch {
      return reply.code(503).send({ status: "unavailable" });
    }
  });
  if (serveIngest) {
    await app.register(ingestRoutes(database.db, ingest, { store: rateLimitStore, perWorkspacePerMin: config.INGEST_PER_WORKSPACE_PER_MIN ?? 600, files, ...(now ? { now } : {}) }));
  }
  if (!serveApi) return app;
  app.get("/v1/openapi.json", { schema: { hide: true } }, async () => app.swagger());

  await app.register(authRoutes(database.db, auth, { cookieSecure: config.COOKIE_SECURE }));
  const publicOrigin = new URL(config.APP_ORIGIN).origin;
  const provider = (id?: string, secret?: string, issuer?: string) => (id && secret && issuer ? { clientId: id, clientSecret: secret, issuer } : undefined);
  const oidc = createOidc(database.db, {
    publicOrigin,
    google: provider(config.GOOGLE_CLIENT_ID, config.GOOGLE_CLIENT_SECRET, config.GOOGLE_ISSUER ?? "https://accounts.google.com"),
    microsoft: provider(config.MICROSOFT_CLIENT_ID, config.MICROSOFT_CLIENT_SECRET, config.MICROSOFT_ISSUER ?? "https://login.microsoftonline.com/common/v2.0"),
  });
  await app.register(oauthRoutes(oidc, auth, { cookieSecure: config.COOKIE_SECURE, publicOrigin }));
  await app.register(workspaceRoutes(database.db));
  await app.register(auditRoutes(database.db));
  await app.register(privacyRoutes(database.db, { email, appOrigin: new URL(config.APP_ORIGIN).origin, files, allowUnscanned: config.NODE_ENV !== "production" }));
  await app.register(memberRoutes(database.db, { email, appOrigin: new URL(config.APP_ORIGIN).origin }));
  await app.register(apiTokenRoutes(database.db, apiTokens));
  await app.register(customerRoutes(database.db));
  await app.register(issueRoutes(database.db, { fileLinks, allowUnscanned: config.NODE_ENV !== "production" }));
  if (fileLinks && files) await app.register(fileRoutes(files, fileLinks));
  // Slack (T-304a, ADR-038).
  const vault = config.TOKEN_ENCRYPTION_KEYS ? createVault(localKeyWrapper(parseKeyring(config.TOKEN_ENCRYPTION_KEYS))) : null;
  const slack = slackApi !== undefined ? slackApi
    : config.SLACK_CLIENT_ID && config.SLACK_CLIENT_SECRET ? createSlackApi({ clientId: config.SLACK_CLIENT_ID, clientSecret: config.SLACK_CLIENT_SECRET, baseUrl: config.SLACK_API_URL }) : null;
  const slackDeps: SlackDeps = { db: database.db, api: slack, vault, clientId: config.SLACK_CLIENT_ID, redirectUri: `${publicOrigin}/v1/channels/slack/oauth/callback`, ...(now ? { now } : {}) };
  await app.register(slackRoutes(database.db, createSlackService(slackDeps), createMemberSlackService(slackDeps), { cookieSecure: config.COOKIE_SECURE, publicOrigin }));
  // Chat widget (T-308a, ADR-043): admin settings + the public visitor API.
  await app.register(widgetRoutes(database.db, vault, { store: rateLimitStore, install: installInfo(widgetBundle), ...(now ? { now } : {}) }));
  if (widgetBundle) await app.register(widgetFrameRoutes(database.db, widgetBundle));
  await app.register(searchRoutes(database.db));
  await app.register(taxonomyRoutes(database.db));
  await app.register(slaRoutes(database.db));
  await app.register(teamsRoutes(database.db));
  await app.register(aiRoutes(database.db, { configured: (config.AI_PROVIDER ?? "none") !== "none", maxMonthlyCapUsd: config.AI_MAX_MONTHLY_CAP_USD ?? 100, gateway: ai }));
  await app.register(knowledgeRoutes(database.db));
  await app.register(viewRoutes(database.db));
  await app.register(notificationRoutes(database.db));
  await app.register(analyticsRoutes(database.db));
  await app.register(emailRoutes(database.db, { inboundDomain: config.INBOUND_EMAIL_DOMAIN, postmarkAccount, suppressions, operatorDomains: [config.INBOUND_EMAIL_DOMAIN, config.EMAIL_FROM_ADDRESS?.split("@")[1]].filter((d): d is string => !!d) }));
  const realtime = realtimeGateway({
    db: database.db, pool: database.pool, sessions: auth, allowedOrigins: allowedOrigins(config),
    log: (msg, err) => app.log.error({ err }, msg), ...(realtimeSweepMs ? { sweepMs: realtimeSweepMs } : {}),
  });
  await realtime.register(app);
  app.decorate("realtime", realtime);
  await app.register(messageRoutes(database.db, channels));
  await app.register(clientErrorRoutes({ reporter, metrics, store: rateLimitStore, ...(now ? { now } : {}) }));
  if (config.WEB_DIR) await app.register(webAppRoutes(loadWebApp(config.WEB_DIR, config.FILES_ORIGIN)));
  return app;
}
