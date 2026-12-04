import type { ChannelAdapter } from "../messages/delivery.ts";

/**
 * Widget replies (T-308a, ADR-043): the visitor reads the conversation through the widget API, so a public reply is
 * delivered as soon as it is stored. Offline email fallback (host-verified emails only) comes with T-308b.
 */
export const widgetDeliveryAdapter = (): ChannelAdapter => ({
  kind: "widget",
  async deliver(msg) {
    return { externalId: `widget:${msg.messageId}` };
  },
});
