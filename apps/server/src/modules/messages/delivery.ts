import type { ChannelKind } from "@tickzy/db";

/**
 * Outbound delivery seam of the channel adapter contract (ADR-012: normalize / segment / deliver / sync / limits).
 * Only `deliver` exists until the first real channel (Slack, email — M3) brings the rest. A channel without an
 * adapter (api, ui) has nothing to deliver: its public messages are read through the API/app.
 */
export interface OutboundMessage {
  workspaceId: string;
  messageId: string;
  conversationId: string;
  /** Provider thread to reply into (Slack thread_ts, email root Message-ID); null for a new thread. */
  externalThreadKey: string | null;
  endpointId: string | null;
  bodyText: string;
  bodyAst: unknown;
}

export interface DeliveryResult {
  /** The id other messages refer to (email: our RFC Message-ID, used for threading; Slack: ts). */
  externalId: string;
  /** The provider's own id when it differs (Postmark MessageID — bounce/delivery webhooks carry only that). */
  providerMessageId?: string | undefined;
  /** Facts about how it was sent, added to the message's `meta` (Slack: which token, ADR-056). */
  meta?: Record<string, unknown> | undefined;
}

export interface ChannelAdapter {
  readonly kind: ChannelKind;
  /**
   * Sends one message. Must be safe to retry (the worker retries ordinary errors with backoff). Throw
   * `PermanentDeliveryError` when retrying cannot help (invalid or suppressed recipient, rejected content).
   */
  deliver(message: OutboundMessage): Promise<DeliveryResult>;
}

/** A failure retrying cannot fix: the message is marked failed at once, with this (user-facing) reason. */
export class PermanentDeliveryError extends Error {
  /** Facts about the refusal, added to the message's `meta` (email: the blocked address, ADR-058). */
  readonly meta: Record<string, unknown> | undefined;
  constructor(message: string, meta?: Record<string, unknown>) {
    super(message);
    this.name = "PermanentDeliveryError";
    this.meta = meta;
  }
}

export interface DeliveryRegistry {
  adapterFor(kind: ChannelKind): ChannelAdapter | null;
}

export function createDeliveryRegistry(adapters: ChannelAdapter[] = []): DeliveryRegistry {
  const byKind = new Map<ChannelKind, ChannelAdapter>();
  for (const a of adapters) {
    if (byKind.has(a.kind)) throw new Error(`two delivery adapters for ${a.kind}`);
    byKind.set(a.kind, a);
  }
  return { adapterFor: (kind) => byKind.get(kind) ?? null };
}
