import { useQuery } from "@tanstack/react-query";
import { api } from "./api.ts";
import { useMembers } from "./members.ts";
import { usePolicies } from "./sla-policies.ts";

/** Onboarding steps 2–5 (UX S11, T-309, T-403b-2). Each step's state comes from the real API, never assumed. */
export const SETUP_STEPS = ["slack", "email", "team", "sla"] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];

export interface SetupStatus {
  /** null = unknown (still loading, not an admin, or the API failed). `available: false` = this server cannot offer it yet. */
  slack: { done: boolean; available: boolean } | null;
  email: { done: boolean; available: boolean } | null;
  team: { done: boolean; available: true } | null;
  /** Done = at least one enabled SLA policy (business hours alone don't start any clock). */
  sla: { done: boolean; available: true } | null;
}

/** Whether Slack is connected, a forwarding address exists, anyone else is in the workspace and an SLA policy is on. Admin-only endpoints. */
export function useSetupStatus(workspaceId: string | null, isAdmin: boolean): SetupStatus {
  const enabled = !!workspaceId && isAdmin;
  const slack = useQuery({ queryKey: ["slack", workspaceId], enabled,
    queryFn: () => api<{ configured: boolean; connection: unknown }>("/v1/channels/slack", { workspaceId }) });
  const email = useQuery({ queryKey: ["email-addresses", workspaceId], enabled,
    queryFn: () => api<{ inbound_domain: string | null; data: unknown[] }>("/v1/channels/email/addresses", { workspaceId }) });
  const invitations = useQuery({ queryKey: ["invitations", workspaceId], enabled,
    queryFn: () => api<{ data: unknown[] }>("/v1/invitations", { workspaceId }) });
  const members = useMembers(enabled ? workspaceId : null);
  const policies = usePolicies(workspaceId, enabled);
  return {
    slack: slack.data ? { done: !!slack.data.connection, available: slack.data.configured } : null,
    email: email.data ? { done: email.data.data.length > 0, available: !!email.data.inbound_domain } : null,
    team: members.data && invitations.data ? { done: members.data.data.length > 1 || invitations.data.data.length > 0, available: true } : null,
    sla: policies.data ? { done: policies.data.data.some((p) => p.enabled), available: true } : null,
  };
}
