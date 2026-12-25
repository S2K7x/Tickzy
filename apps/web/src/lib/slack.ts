import { useQuery } from "@tanstack/react-query";
import { can, type Role } from "@tickzy/shared/permissions";
import { api } from "./api.ts";

/** Your own Slack account for replying as yourself (T-306b, ADR-056): GET /v1/channels/slack/me. */
export interface MySlack { available: boolean; team_name: string | null; account: { name: string; connected_at: string } | null }
export const mySlackKey = (ws: string | null) => ["slack-me", ws] as const;

/** Only members who can reply have one; others never ask the API (it would refuse). */
export function useMySlack(ws: string | null, role: string | undefined, enabled = true) {
  return useQuery({
    queryKey: mySlackKey(ws),
    queryFn: () => api<MySlack>("/v1/channels/slack/me", { workspaceId: ws }),
    enabled: enabled && !!ws && !!role && can(role as Role, "issues:reply"),
    staleTime: 60_000,
  });
}

/** How a reply reached Slack (`meta.slack_sender`). */
export interface SlackSender { as: "user" | "bot"; fallback?: "access_ended" | "not_in_channel" | "not_allowed" }
export const FALLBACK_REASON: Record<NonNullable<SlackSender["fallback"]>, string> = {
  access_ended: "their Slack access for Tickzy has ended",
  not_in_channel: "they are not in this Slack channel",
  not_allowed: "Slack does not let them post in this channel",
};
