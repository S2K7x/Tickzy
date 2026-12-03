import type { Database } from "@tickzy/db";
import { QUEUE_RETRY_LIMIT, type JobQueue } from "./queue.ts";
import { Subscriptions } from "./relay.ts";
import type { DeliveryRegistry } from "../modules/messages/delivery.ts";
import { deliverPendingMessage } from "../modules/messages/service.ts";
import { createIngestRegistry, type IngestRegistry } from "../modules/ingest/channel.ts";
import { processInboundEvent } from "../modules/ingest/processor.ts";
import { scanAttachment } from "../modules/attachments/scan.ts";
import type { ObjectStore } from "../lib/storage.ts";
import type { Scanner } from "../lib/scanner.ts";
import type { SlackApi } from "../lib/slack-api.ts";
import type { Vault } from "../lib/vault.ts";
import { postTriageThread } from "../modules/slack/triage.ts";

/** Job payload produced by the outbox relay. */
export interface OutboxJob {
  event_id: number;
  workspace_id: string;
  type: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export const DELIVER_MESSAGE_QUEUE = "deliver-message";
export const PROCESS_INBOUND_QUEUE = "process-inbound";
export const SCAN_ATTACHMENT_QUEUE = "scan-attachment";
export const SLACK_TRIAGE_QUEUE = "slack-triage";

/**
 * Central registry of event subscriptions and their consumers. Modules add entries here as they are built
 * (SLA recompute in M4, AI triage in M5, webhooks in M6 …).
 */
export function registerConsumers(deps: { database: Database; queue: JobQueue; channels: DeliveryRegistry; ingest?: IngestRegistry | undefined; files?: { store: ObjectStore; scanner: Scanner | null } | null | undefined; slack?: { api: SlackApi; vault: Vault; appOrigin: string } | null | undefined; log: (msg: string, err?: unknown) => void }): { subscriptions: Subscriptions; start(): Promise<void> } {
  const ingest = deps.ingest ?? createIngestRegistry();
  const subscriptions = new Subscriptions()
    .subscribe("message.created", DELIVER_MESSAGE_QUEUE)
    .subscribe("message.retry_requested", DELIVER_MESSAGE_QUEUE)
    .subscribe("inbound.received", PROCESS_INBOUND_QUEUE)
    .subscribe("attachment.received", SCAN_ATTACHMENT_QUEUE)
    .subscribe("issue.created", SLACK_TRIAGE_QUEUE);
  return {
    subscriptions,
    async start() {
      // T-205: outbound delivery. Events for messages that need no delivery are skipped by the handler.
      await deps.queue.work<OutboxJob>(DELIVER_MESSAGE_QUEUE, async (job) => {
        if (job.data.payload.deliver !== true) return;
        await deliverPendingMessage(deps.database.db, deps.channels,
          { workspaceId: job.data.workspace_id, messageId: String(job.data.payload.message_id), retryCount: job.retryCount }, deps.log);
      }, { concurrency: 2 });
      // T-301: provider webhooks persisted by the ingest role, processed here (retries with backoff; last attempt → failed).
      await deps.queue.work<OutboxJob>(PROCESS_INBOUND_QUEUE, async (job) => {
        await processInboundEvent(deps.database.db, ingest,
          { workspaceId: job.data.workspace_id, inboundEventId: String(job.data.payload.inbound_event_id), finalAttempt: job.retryCount >= QUEUE_RETRY_LIMIT }, deps.log, deps.files?.store ?? null);
      }, { concurrency: 4 });
      // T-302b-2: virus scan of stored attachments (ADR-036). Without a scanner (development) files stay `unscanned`.
      await deps.queue.work<OutboxJob>(SCAN_ATTACHMENT_QUEUE, async (job) => {
        if (!deps.files?.scanner) return;
        await scanAttachment(deps.database.db, deps.files.store, deps.files.scanner,
          { workspaceId: job.data.workspace_id, attachmentId: String(job.data.payload.attachment_id), finalAttempt: job.retryCount >= QUEUE_RETRY_LIMIT }, deps.log);
      }, { concurrency: 2 });
      // T-307: internal Slack triage thread per new issue (ADR-041). Without Slack configured: nothing to do.
      await deps.queue.work<OutboxJob>(SLACK_TRIAGE_QUEUE, async (job) => {
        if (!deps.slack) return;
        await postTriageThread({ db: deps.database.db, ...deps.slack }, { workspaceId: job.data.workspace_id, issueId: String(job.data.payload.issue_id) });
      }, { concurrency: 2 });
    },
  };
}
