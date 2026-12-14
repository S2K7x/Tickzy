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
import type { Vault } from "./lib/vault.ts";
import { purgeInboundEvents } from "./modules/ingest/processor.ts";
import { runDueSlackErasures } from "./modules/slack/erasure.ts";
import { runSlaChecks, SLA_CHECK_INTERVAL_MS } from "./modules/sla/checker.ts";
import { AUTO_CLOSE_INTERVAL_MS, runAutoClose } from "./modules/issues/auto-close.ts";

export interface Worker {
  stop(): Promise<void>;
}

/** The `worker` process role (architecture §3): outbox relay + job consumers. */
export async function startWorker(deps: { database: Database; queue: JobQueue; channels: DeliveryRegistry; ingest?: IngestRegistry; files?: { store: ObjectStore; scanner: Scanner | null } | null; slack?: { api: SlackApi; vault: Vault; appOrigin: string } | null; widgetEmail?: { email: EmailTransport; widgetOrigin: string; delayMs?: number } | null; notifyEmail?: { email: EmailTransport; appOrigin: string } | null; inboundRetentionDays?: number; log: (msg: string, err?: unknown) => void; pollMs?: number }): Promise<Worker> {
  await deps.queue.start();
  const consumers = registerConsumers(deps);
  await consumers.start();
  const relay = new OutboxRelay(deps.database.pool, deps.queue, consumers.subscriptions, { log: deps.log, ...(deps.pollMs ? { pollMs: deps.pollMs } : {}) });
  await relay.start();
  // Retention of raw provider payloads (threat model §6.1) and Slack data of disconnected workspaces after
  // 30 days (ADR-044): hourly, and once at start.
  const purge = () => Promise.all([
    purgeInboundEvents(deps.database.db, deps.inboundRetentionDays ?? 30).catch((err: unknown) => deps.log("inbound retention purge failed", err)),
    runDueSlackErasures(deps.database.db).catch((err: unknown) => deps.log("slack data erasure failed", err)),
  ]);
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
  return {
    async stop() {
      clearInterval(closeTimer);
      clearInterval(slaTimer);
      clearInterval(purgeTimer);
      await relay.stop();
      await deps.queue.stop();
    },
  };
}
