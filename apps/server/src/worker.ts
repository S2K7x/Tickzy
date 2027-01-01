import type { EmailTransport } from "./lib/email.ts";
import type { Database } from "@tickzy/db";
import type { JobQueue } from "./jobs/queue.ts";
import { OutboxRelay } from "./jobs/relay.ts";
import { registerConsumers } from "./jobs/consumers.ts";
import type { DeliveryRegistry } from "./modules/messages/delivery.ts";
import type { IngestRegistry } from "./modules/ingest/channel.ts";
import type { ObjectStore } from "./lib/storage.ts";
import type { Scanner } from "./lib/scanner.ts";
import type { SlackApi } from "./lib/slack-api.ts";
import type { SlackFileDownload } from "./lib/slack-files.ts";
import type { AiGateway } from "./modules/ai/gateway.ts";
import type { Vault } from "./lib/vault.ts";
import { purgeInboundEvents } from "./modules/ingest/processor.ts";
import { runDueSlackErasures } from "./modules/slack/erasure.ts";
import { runDueWorkspaceDeletions } from "./modules/privacy/deletion.ts";
import type { PostmarkAccountClient } from "./lib/postmark-account.ts";
import { sql } from "drizzle-orm";
import { beat, HEARTBEAT_INTERVAL_MS } from "./modules/ops/monitor.ts";
import { runSlaChecks, SLA_CHECK_INTERVAL_MS } from "./modules/sla/checker.ts";
import { AUTO_CLOSE_INTERVAL_MS, runAutoClose } from "./modules/issues/auto-close.ts";
import { METRICS_ROLLUP_INTERVAL_MS, runMetricsRollup } from "./modules/analytics/rollup.ts";

export interface Worker {
  stop(): Promise<void>;
}

/** The `worker` process role (architecture §3): outbox relay + job consumers. */
export async function startWorker(deps: { database: Database; queue: JobQueue; channels: DeliveryRegistry; ingest?: IngestRegistry; files?: { store: ObjectStore; scanner: Scanner | null } | null; slack?: { api: SlackApi; vault: Vault; appOrigin: string; download?: SlackFileDownload } | null; widgetEmail?: { email: EmailTransport; widgetOrigin: string; delayMs?: number } | null; notifyEmail?: { email: EmailTransport; appOrigin: string } | null; ai?: { gateway: AiGateway; triageDelayMs?: number } | null; inboundRetentionDays?: number; postmarkAccount?: PostmarkAccountClient | null; log: (msg: string, err?: unknown) => void; pollMs?: number }): Promise<Worker> {
  await deps.queue.start();
  const consumers = registerConsumers(deps);
  await consumers.start();
  const relay = new OutboxRelay(deps.database.pool, deps.queue, consumers.subscriptions, { log: deps.log, ...(deps.pollMs ? { pollMs: deps.pollMs } : {}) });
  await relay.start();
  // Sign of life for the service monitor (T-605, ADR-066).
  const heartbeat = () => void beat(deps.database.db).catch((err: unknown) => deps.log("heartbeat failed", err));
  heartbeat();
  const beatTimer = setInterval(heartbeat, HEARTBEAT_INTERVAL_MS);
  beatTimer.unref();
  // Hourly, and once at start: raw provider payloads past their retention (threat model §6.1), Slack data 30 days after
  // a disconnect (ADR-044), workspaces whose deletion is due (ADR-064), expired sessions and used sign-in links (ADR-021).
  let purging = false;
  const purge = async () => {
    if (purging) return;
    purging = true;
    await Promise.all([
      purgeInboundEvents(deps.database.db, deps.inboundRetentionDays ?? 30).catch((err: unknown) => deps.log("inbound retention purge failed", err)),
      runDueSlackErasures(deps.database.db).catch((err: unknown) => deps.log("slack data erasure failed", err)),
      runDueWorkspaceDeletions(deps.database.db, { files: deps.files?.store ?? null, slack: deps.slack ?? null, postmarkAccount: deps.postmarkAccount ?? null, log: deps.log })
        .catch((err: unknown) => deps.log("workspace deletion failed", err)),
      deps.database.db.execute(sql`SELECT auth_purge_expired()`).catch((err: unknown) => deps.log("purge of expired sessions failed", err)),
    ]);
    purging = false;
  };
  void purge();
  const purgeTimer = setInterval(() => void purge(), 60 * 60 * 1000);
  purgeTimer.unref();
  // SLA warnings and breaches (T-402a, ADR-046): every 30 s. One run at a time.
  let checking = false;
  const checkSla = async () => {
    if (checking) return;
    checking = true;
    try {
      await runSlaChecks(deps.database.db);
    } catch (err) {
      deps.log("sla check failed", err);
    } finally {
      checking = false;
    }
  };
  void checkSla();
  const slaTimer = setInterval(() => void checkSla(), SLA_CHECK_INTERVAL_MS);
  slaTimer.unref();
  // Built-in auto-close of issues resolved 7 days ago (T-404b, ADR-050): every 10 min. One run at a time.
  let closing = false;
  const autoClose = async () => {
    if (closing) return;
    closing = true;
    try {
      await runAutoClose(deps.database.db, new Date(), { log: deps.log });
    } catch (err) {
      deps.log("auto-close failed", err);
    } finally {
      closing = false;
    }
  };
  void autoClose();
  const closeTimer = setInterval(() => void autoClose(), AUTO_CLOSE_INTERVAL_MS);
  closeTimer.unref();
  // Analytics rollups (T-405, ADR-052): every minute, the days marked dirty; up to 20 batches per run. One run at a time.
  let rolling = false;
  const rollup = async () => {
    if (rolling) return;
    rolling = true;
    try {
      for (let i = 0; i < 20; i++) {
        const { days, failed } = await runMetricsRollup(deps.database.db, { limit: 500, log: deps.log });
        if (days + failed < 500) break;
      }
    } catch (err) {
      deps.log("metrics rollup failed", err);
    } finally {
      rolling = false;
    }
  };
  void rollup();
  const rollupTimer = setInterval(() => void rollup(), METRICS_ROLLUP_INTERVAL_MS);
  rollupTimer.unref();
  return {
    async stop() {
      clearInterval(beatTimer);
      clearInterval(rollupTimer);
      clearInterval(closeTimer);
      clearInterval(slaTimer);
      clearInterval(purgeTimer);
      await relay.stop();
      await deps.queue.stop();
    },
  };
}
