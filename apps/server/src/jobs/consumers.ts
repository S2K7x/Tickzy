import type { Database } from "@tickzy/db";
import { QUEUE_RETRY_LIMIT, type JobQueue } from "./queue.ts";
import { jobIdFor, Subscriptions } from "./relay.ts";
import type { DeliveryRegistry } from "../modules/messages/delivery.ts";
import type { AiGateway } from "../modules/ai/gateway.ts";
import { runTriage, TRIAGE_DELAY_MS } from "../modules/ai/triage.ts";
import { AUTO_SUMMARY, autoSummaryDue, runAutoSummary } from "../modules/ai/summary.ts";
import { syncSource } from "../modules/knowledge/sync.ts";
import { deliverPendingMessage } from "../modules/messages/service.ts";
import { createIngestRegistry, type IngestRegistry } from "../modules/ingest/channel.ts";
import { processInboundEvent } from "../modules/ingest/processor.ts";
import { scanAttachment } from "../modules/attachments/scan.ts";
import type { ObjectStore } from "../lib/storage.ts";
import type { Scanner } from "../lib/scanner.ts";
import type { SlackApi } from "../lib/slack-api.ts";
import type { SlackFileDownload } from "../lib/slack-files.ts";
import { importSlackFile, purgeSlackFiles } from "../modules/slack/files.ts";
import type { Vault } from "../lib/vault.ts";
import { postTriageThread } from "../modules/slack/triage.ts";
import type { EmailTransport } from "../lib/email.ts";
import { notifyAssignment, notifySlaEvent } from "../modules/notifications/service.ts";
import { sendNotificationEmail } from "../modules/notifications/email.ts";
import { postSlaThreadNotice, sendNotificationDm } from "../modules/notifications/slack.ts";
import { notifyUnseenReplies, WIDGET_NOTIFY_DELAY_MS, widgetReplyToCheck } from "../modules/widget/notify.ts";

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
export const IMPORT_SLACK_FILE_QUEUE = "import-slack-file";
export const PURGE_FILES_QUEUE = "purge-files";
export const SLACK_TRIAGE_QUEUE = "slack-triage";
export const AI_TRIAGE_QUEUE = "ai-triage";
export const AI_TRIAGE_RUN_QUEUE = "ai-triage-run";
export const AI_SUMMARY_QUEUE = "ai-summary";
export const AI_SUMMARY_RUN_QUEUE = "ai-summary-run";
export const KNOWLEDGE_SYNC_QUEUE = "knowledge-sync";
export const WIDGET_REPLY_QUEUE = "widget-reply";
export const WIDGET_NOTIFY_QUEUE = "widget-notify";
export const NOTIFY_QUEUE = "notify";
export const NOTIFY_EMAIL_QUEUE = "notify-email";
export const NOTIFY_SLACK_QUEUE = "notify-slack";
export const SLACK_SLA_NOTICE_QUEUE = "slack-sla-notice";

/**
 * Central registry of event subscriptions and their consumers. Modules add entries here as they are built
 * (SLA recompute in M4, AI triage in M5, webhooks in M6 …).
 */
export function registerConsumers(deps: { database: Database; queue: JobQueue; channels: DeliveryRegistry; ingest?: IngestRegistry | undefined; files?: { store: ObjectStore; scanner: Scanner | null } | null | undefined; slack?: { api: SlackApi; vault: Vault; appOrigin: string; download?: SlackFileDownload } | null | undefined; widgetEmail?: { email: EmailTransport; widgetOrigin: string; delayMs?: number } | null | undefined; notifyEmail?: { email: EmailTransport; appOrigin: string } | null | undefined; ai?: { gateway: AiGateway; triageDelayMs?: number } | null | undefined; log: (msg: string, err?: unknown) => void }): { subscriptions: Subscriptions; start(): Promise<void> } {
  const ingest = deps.ingest ?? createIngestRegistry();
  const subscriptions = new Subscriptions()
    .subscribe("message.created", DELIVER_MESSAGE_QUEUE)
    .subscribe("message.retry_requested", DELIVER_MESSAGE_QUEUE)
    .subscribe("inbound.received", PROCESS_INBOUND_QUEUE)
    .subscribe("attachment.received", SCAN_ATTACHMENT_QUEUE)
    .subscribe("attachment.import_requested", IMPORT_SLACK_FILE_QUEUE)
    .subscribe("attachment.purge_requested", PURGE_FILES_QUEUE)
    .subscribe("issue.created", SLACK_TRIAGE_QUEUE)
    .subscribe("issue.created", AI_TRIAGE_QUEUE)
    .subscribe("message.created", AI_SUMMARY_QUEUE)
    .subscribe("knowledge.sync_requested", KNOWLEDGE_SYNC_QUEUE)
    .subscribe("message.delivered", WIDGET_REPLY_QUEUE)
    .subscribe("sla.warning", NOTIFY_QUEUE)
    .subscribe("sla.breached", NOTIFY_QUEUE)
    .subscribe("issue.assigned", NOTIFY_QUEUE)
    .subscribe("notification.created", NOTIFY_EMAIL_QUEUE)
    .subscribe("notification.created", NOTIFY_SLACK_QUEUE)
    .subscribe("sla.warning", SLACK_SLA_NOTICE_QUEUE)
    .subscribe("sla.breached", SLACK_SLA_NOTICE_QUEUE);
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
      // T-305b-2b: files shared in Slack → object storage, then the scan above. Deleted/erased files leave storage.
      await deps.queue.work<OutboxJob>(IMPORT_SLACK_FILE_QUEUE, async (job) => {
        if (!deps.slack?.download || !deps.files) return;
        await importSlackFile({ db: deps.database.db, api: deps.slack.api, vault: deps.slack.vault, download: deps.slack.download, store: deps.files.store, scanner: deps.files.scanner !== null, log: deps.log },
          { workspaceId: job.data.workspace_id, attachmentId: String(job.data.payload.attachment_id), connectionId: String(job.data.payload.connection_id), finalAttempt: job.retryCount >= QUEUE_RETRY_LIMIT });
      }, { concurrency: 2 });
      await deps.queue.work<OutboxJob>(PURGE_FILES_QUEUE, async (job) => {
        if (deps.files) await purgeSlackFiles(deps.files.store, { workspaceId: job.data.workspace_id, payload: job.data.payload });
      });
      // T-307: internal Slack triage thread per new issue (ADR-041). Without Slack configured: nothing to do.
      await deps.queue.work<OutboxJob>(SLACK_TRIAGE_QUEUE, async (job) => {
        if (!deps.slack) return;
        await postTriageThread({ db: deps.database.db, ...deps.slack }, { workspaceId: job.data.workspace_id, issueId: String(job.data.payload.issue_id) });
      }, { concurrency: 2 });
      // T-502a: AI triage of a new issue (ADR-060), a little later: people often write "Hi" first and the problem next.
      await deps.queue.work<OutboxJob>(AI_TRIAGE_QUEUE, async (job) => {
        if (!deps.ai) return;
        await deps.queue.send(AI_TRIAGE_RUN_QUEUE, { workspace_id: job.data.workspace_id, issue_id: String(job.data.payload.issue_id) },
          { id: jobIdFor(job.data.event_id, job.data.created_at, AI_TRIAGE_RUN_QUEUE), startAfter: Date.now() + (deps.ai.triageDelayMs ?? TRIAGE_DELAY_MS) });
      });
      await deps.queue.work<{ workspace_id: string; issue_id: string }>(AI_TRIAGE_RUN_QUEUE, async (job) => {
        if (!deps.ai) return;
        const res = await runTriage({ db: deps.database.db, ai: deps.ai.gateway }, { workspaceId: job.data.workspace_id, issueId: job.data.issue_id });
        // The queue tries again with backoff; the gateway's limit per issue ends it.
        if (res.status === "skipped" && res.retry) throw new Error(`AI triage will be tried again: ${res.reason}`);
      }, { concurrency: 2 });
      // T-503b: a long conversation gets a summary once it has been quiet for a moment (ADR-062).
      await deps.queue.work<OutboxJob>(AI_SUMMARY_QUEUE, async (job) => {
        const ref = { workspaceId: job.data.workspace_id, messageId: String(job.data.payload.message_id) };
        if (!deps.ai || !(await autoSummaryDue(deps.database.db, ref))) return;
        await deps.queue.send(AI_SUMMARY_RUN_QUEUE, { workspace_id: ref.workspaceId, message_id: ref.messageId },
          { id: jobIdFor(job.data.event_id, job.data.created_at, AI_SUMMARY_RUN_QUEUE), startAfter: Date.now() + AUTO_SUMMARY.quietMs });
      }, { concurrency: 2 });
      await deps.queue.work<{ workspace_id: string; message_id: string }>(AI_SUMMARY_RUN_QUEUE, async (job) => {
        if (!deps.ai) return;
        const res = await runAutoSummary({ db: deps.database.db, ai: deps.ai.gateway }, { workspaceId: job.data.workspace_id, messageId: job.data.message_id });
        // The queue tries again with backoff; the gateway's limit per issue ends it.
        if (res.status === "skipped" && res.retry) throw new Error(`AI summary will be tried again: ${res.reason}`);
      }, { concurrency: 2 });
      // T-504a: read a knowledge source's website (ADR-063). Few at a time: each may take minutes, and together they
      // must not become a burden on anybody's site.
      await deps.queue.work<OutboxJob>(KNOWLEDGE_SYNC_QUEUE, async (job) => {
        await syncSource({ db: deps.database.db, log: deps.log },
          { workspaceId: job.data.workspace_id, sourceId: String(job.data.payload.source_id), syncId: String(job.data.payload.sync_id), finalAttempt: job.retryCount >= QUEUE_RETRY_LIMIT });
      }, { concurrency: 3 });
      // T-308c: a delivered team reply in a widget chat → check a few minutes later whether the visitor saw it; if not,
      // email it to their host-verified address (ADR-043). Without a widget origin (no unsubscribe link): nothing.
      await deps.queue.work<OutboxJob>(WIDGET_REPLY_QUEUE, async (job) => {
        if (!deps.widgetEmail) return;
        const conversationId = await widgetReplyToCheck(deps.database.db, job.data.workspace_id, String(job.data.payload.message_id));
        if (!conversationId) return;
        await deps.queue.send(WIDGET_NOTIFY_QUEUE, { workspace_id: job.data.workspace_id, conversation_id: conversationId },
          { startAfter: Date.now() + (deps.widgetEmail.delayMs ?? WIDGET_NOTIFY_DELAY_MS) });
      }, { concurrency: 2 });
      // T-402b-2: SLA warnings and breaches → in-app notifications for the people who own the issue (ADR-047).
      // T-404c: an assignment → an "assigned to you" notification for the new assignee (ADR-051).
      await deps.queue.work<OutboxJob>(NOTIFY_QUEUE, async (job) => {
        const ev = { workspaceId: job.data.workspace_id, type: job.data.type, payload: job.data.payload };
        if (ev.type === "issue.assigned") await notifyAssignment(deps.database.db, ev);
        else await notifySlaEvent(deps.database.db, ev);
      }, { concurrency: 2 });
      // T-402b-3a: each new notification is also emailed to its recipient unless they opted out (ADR-048). One
      // transaction per email with its own claim, so a retry after a partial failure only sends the rest.
      await deps.queue.work<OutboxJob>(NOTIFY_EMAIL_QUEUE, async (job) => {
        if (!deps.notifyEmail) return;
        const rows = Array.isArray(job.data.payload.notifications) ? job.data.payload.notifications as { id?: unknown; user_id?: unknown }[] : [];
        for (const r of rows) {
          await sendNotificationEmail(deps.database.db, deps.notifyEmail.email,
            { workspaceId: job.data.workspace_id, notificationId: String(r.id), userId: String(r.user_id), appOrigin: deps.notifyEmail.appOrigin });
        }
      }, { concurrency: 2 });
      // T-402b-3b: each new notification also as a Slack DM to its recipient (unless they opted out), and one notice per
      // SLA announcement in the issue's triage thread (ADR-049). Without Slack configured: nothing to do.
      await deps.queue.work<OutboxJob>(NOTIFY_SLACK_QUEUE, async (job) => {
        if (!deps.slack) return;
        const rows = Array.isArray(job.data.payload.notifications) ? job.data.payload.notifications as { id?: unknown; user_id?: unknown }[] : [];
        for (const r of rows) {
          await sendNotificationDm({ db: deps.database.db, ...deps.slack }, { workspaceId: job.data.workspace_id, notificationId: String(r.id), userId: String(r.user_id) });
        }
      }, { concurrency: 2 });
      await deps.queue.work<OutboxJob>(SLACK_SLA_NOTICE_QUEUE, async (job) => {
        if (!deps.slack) return;
        await postSlaThreadNotice({ db: deps.database.db, ...deps.slack }, { workspaceId: job.data.workspace_id, type: job.data.type, payload: job.data.payload });
      }, { concurrency: 2 });
      await deps.queue.work<{ workspace_id: string; conversation_id: string }>(WIDGET_NOTIFY_QUEUE, async (job) => {
        if (!deps.widgetEmail) return;
        await notifyUnseenReplies(deps.database.db, deps.widgetEmail.email, { workspaceId: job.data.workspace_id, conversationId: job.data.conversation_id, widgetOrigin: deps.widgetEmail.widgetOrigin });
      }, { concurrency: 2 });
    },
  };
}
