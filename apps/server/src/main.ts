import { createDatabase } from "@tickzy/db";
import { loadConfig } from "./config.ts";
import { buildApp } from "./app.ts";
import { createPgBossQueue } from "./jobs/queue.ts";
import { startWorker, type Worker } from "./worker.ts";
import { ConsoleEmailTransport } from "./lib/email.ts";
import { createModelProvider } from "./modules/ai/create-provider.ts";
import { createAiGateway } from "./modules/ai/gateway.ts";
import { createDeliveryRegistry } from "./modules/messages/delivery.ts";
import { createIngestRegistry } from "./modules/ingest/channel.ts";
import { postmarkInboundChannel } from "./modules/email/inbound-channel.ts";
import { emailDeliveryAdapter } from "./modules/email/outbound-adapter.ts";
import { createPostmarkClient, PostmarkEmailTransport } from "./lib/postmark.ts";
import { createPostmarkAccountClient } from "./lib/postmark-account.ts";
import { searchIndexAvailable } from "./modules/search/service.ts";
import { createObjectStore } from "./lib/storage.ts";
import { createClamdScanner } from "./lib/scanner.ts";
import { createVault, localKeyWrapper, parseKeyring } from "./lib/vault.ts";
import { createSlackApi } from "./lib/slack-api.ts";
import { createSlackFileDownloader } from "./lib/slack-files.ts";
import { slackEventsChannel } from "./modules/slack/events-channel.ts";
import { slackDeliveryAdapter } from "./modules/slack/delivery-adapter.ts";
import { createErrorReporter } from "./lib/error-reporter.ts";
import { createMetrics, serveMetrics } from "./lib/metrics.ts";
import { createMonitor, MONITOR_INTERVAL_MS } from "./modules/ops/monitor.ts";
import { widgetDeliveryAdapter } from "./modules/widget/delivery.ts";

// Process roles (architecture §3): `api` (REST + WebSocket + web app), `ingest` (provider webhooks), `web` (both: what
// production runs next to the worker, ADR-065), `worker` (jobs), or `all` (one process runs everything).
const roleArg = process.argv.find((a) => a.startsWith("--role="))?.slice("--role=".length) ?? process.env.TICKZY_ROLE ?? "all";
if (!["api", "ingest", "web", "worker", "all"].includes(roleArg)) {
  console.error(`unknown role "${roleArg}" (expected api | ingest | web | worker | all)`);
  process.exit(1);
}
const config = loadConfig();
const database = createDatabase(config.DATABASE_URL, { onConnectionError: (err) => app.log.warn({ err }, "database connection lost") });
// Error tracking and metrics (T-605, ADR-066).
const reporter = config.SENTRY_DSN
  ? createErrorReporter({ dsn: config.SENTRY_DSN, release: config.RELEASE, environment: config.ENVIRONMENT, role: roleArg, onDrop: (msg) => app.log.warn(msg) })
  : null;
const metrics = config.METRICS_PORT ? createMetrics({ role: roleArg, release: config.RELEASE }) : null;
// One registry shared by the API (decides whether a reply is deliverable) and the worker (delivers it).
// Channel adapters are registered here as channels ship (Slack, email — M3).
const postmark = config.EMAIL_TRANSPORT === "postmark" && config.POSTMARK_SERVER_TOKEN
  ? createPostmarkClient({ serverToken: config.POSTMARK_SERVER_TOKEN, baseUrl: config.POSTMARK_API_URL })
  : null;
const emailTransport = postmark && config.EMAIL_FROM_ADDRESS
  ? new PostmarkEmailTransport(postmark, `"${config.EMAIL_FROM_NAME.replace(/["\\\r\n]/g, "")}" <${config.EMAIL_FROM_ADDRESS}>`)
  : new ConsoleEmailTransport();
// Slack (ADR-038/039): one API client and vault for install (API role), events (ingest + worker) and replies (worker).
const vault = config.TOKEN_ENCRYPTION_KEYS ? createVault(localKeyWrapper(parseKeyring(config.TOKEN_ENCRYPTION_KEYS))) : null;
const slackApi = config.SLACK_CLIENT_ID && config.SLACK_CLIENT_SECRET ? createSlackApi({ clientId: config.SLACK_CLIENT_ID, clientSecret: config.SLACK_CLIENT_SECRET, baseUrl: config.SLACK_API_URL }) : null;
// Email replies need both directions: Postmark to send, the inbound domain for the Reply-To reply token.
const channels = createDeliveryRegistry((postmark && config.EMAIL_FROM_ADDRESS && config.INBOUND_EMAIL_DOMAIN
  ? [emailDeliveryAdapter({ db: database.db, client: postmark, fromAddress: config.EMAIL_FROM_ADDRESS, inboundDomain: config.INBOUND_EMAIL_DOMAIN })]
  : []).concat(slackApi && vault ? [slackDeliveryAdapter({ db: database.db, api: slackApi, vault })] : [], [widgetDeliveryAdapter()]));
// Attachment storage and virus scanning (ADR-036); config guarantees production has both or neither.
const fileStore = createObjectStore(config);
const scanner = config.ATTACHMENT_SCANNER === "clamav" ? createClamdScanner({ host: config.CLAMD_HOST, port: config.CLAMD_PORT }) : null;
// Inbound channels (provider webhooks), shared by the ingest role (receives) and the worker (processes).
const ingest = createIngestRegistry([
  ...(config.INBOUND_EMAIL_DOMAIN && config.POSTMARK_INBOUND_USER && config.POSTMARK_INBOUND_PASSWORD
    ? [postmarkInboundChannel({ inboundDomain: config.INBOUND_EMAIL_DOMAIN, username: config.POSTMARK_INBOUND_USER, password: config.POSTMARK_INBOUND_PASSWORD,
      attachments: { store: fileStore !== null, scanner: scanner !== null } })]
    : []),
  ...(slackApi && vault && config.SLACK_SIGNING_SECRET ? [slackEventsChannel({ signingSecret: config.SLACK_SIGNING_SECRET, api: slackApi, vault, storage: fileStore !== null })] : []),
]);
// LLM gateway (ADR-059). Background jobs can wait a minute and try again; somebody who asked is watching, so requests
// give up sooner.
const aiGateway = (opts?: { timeoutMs: number; maxRetries: number }) => {
  const provider = createModelProvider(config, opts);
  return provider ? createAiGateway({ db: database.db, provider, maxMonthlyCapUsd: config.AI_MAX_MONTHLY_CAP_USD, log: (msg, err) => app.log.error({ err }, msg) }) : null;
};
// Custom sending domains need the account token and outbound email (replies) to be useful.
const postmarkAccount = postmark && config.POSTMARK_ACCOUNT_TOKEN ? createPostmarkAccountClient({ accountToken: config.POSTMARK_ACCOUNT_TOKEN, baseUrl: config.POSTMARK_API_URL }) : null;
const app = await buildApp({
  config, database, email: emailTransport, channels, ingest, files: fileStore, slackApi,
  postmarkAccount, reporter, metrics,
  suppressions: postmark,
  ai: aiGateway({ timeoutMs: 40_000, maxRetries: 1 }),
  surfaces: { api: ["api", "web", "all"].includes(roleArg), ingest: ["ingest", "web", "all"].includes(roleArg) },
});
// ADR-028: without the tickzy_system role, search stays correct but scans instead of using its index.
void searchIndexAvailable(database.db).then((ok) => {
  if (!ok) app.log.warn("search runs WITHOUT its full-text index: the migration role could not create tickzy_system (BYPASSRLS). See ADR-028.");
}).catch((err: unknown) => app.log.error({ err }, "could not check search index mode"));
let worker: Worker | null = null;

if (roleArg === "worker" || roleArg === "all") {
  const ai = aiGateway();
  worker = await startWorker({
    database,
    queue: createPgBossQueue(config.DATABASE_URL, {
      log: (msg, fields, level) => app.log[level](fields, msg),
      ran: (queue, outcome, seconds) => metrics?.jobs.observe({ queue, outcome }, seconds),
    }),
    channels,
    ingest,
    files: fileStore ? { store: fileStore, scanner } : null,
    slack: slackApi && vault ? { api: slackApi, vault, appOrigin: new URL(config.APP_ORIGIN).origin, download: createSlackFileDownloader({ origin: config.SLACK_FILES_ORIGIN }) } : null,
    // SLA notification emails (T-402b-3a, ADR-048): from the operator sender, links back to the app.
    notifyEmail: { email: emailTransport, appOrigin: new URL(config.APP_ORIGIN).origin },
    widgetEmail: config.WIDGET_ORIGIN ? { email: emailTransport, widgetOrigin: new URL(config.WIDGET_ORIGIN).origin, ...(config.WIDGET_EMAIL_DELAY_SECONDS !== undefined ? { delayMs: config.WIDGET_EMAIL_DELAY_SECONDS * 1000 } : {}) } : null,
    // Automatic AI triage (T-502a, ADR-060); each workspace's admin decides whether AI runs at all.
    ai: ai ? { gateway: ai } : null,
    inboundRetentionDays: config.INBOUND_RETENTION_DAYS,
    postmarkAccount,
    // Without an error it is a fact worth keeping, not a failure (alerts look at the level).
    log: (msg, err) => (err === undefined ? app.log.warn(msg) : app.log.error({ err }, msg)),
  });
  app.log.info("worker started");
}

// The service monitor belongs to the process that faces customers: it must outlive the worker it watches.
let monitorTimer: NodeJS.Timeout | null = null;
if (["api", "web", "all"].includes(roleArg)) {
  const monitor = createMonitor({ db: database.db, log: app.log, metrics });
  monitorTimer = setInterval(() => void monitor.check(), MONITOR_INTERVAL_MS);
}
const metricsServer = metrics && config.METRICS_PORT ? await serveMetrics(metrics, config.METRICS_PORT) : null;

// A bug that escaped every handler: say so, tell error tracking, and let the platform start a clean process.
for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, (err: unknown) => {
    app.log.fatal({ err }, event);
    void (reporter?.flush(2_000) ?? Promise.resolve()).finally(() => process.exit(1));
  });
}

const shutdown = async (signal: string) => {
  app.log.info({ signal }, "shutting down");
  if (monitorTimer) clearInterval(monitorTimer);
  metricsServer?.close();
  await app.close();
  await worker?.stop();
  await database.close();
  await reporter?.flush(2_000);
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

// The worker listens too, for /healthz and /readyz only.
await app.listen({ port: config.PORT, host: config.HOST });
