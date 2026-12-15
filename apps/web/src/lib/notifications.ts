import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api.ts";
import { pollUnlessLive } from "./realtime.ts";
import { SLA_METRIC_LABEL } from "./issues.ts";

/** In-app notifications (T-402b-2, ADR-047): GET /v1/notifications, POST /v1/notifications/read. */
export interface AppNotification {
  id: string;
  type: "sla.warning" | "sla.breached" | "issue.assigned";
  issue: { id: string; key: string; title: string };
  /** SLA: metric and deadline. Assignment (T-404c): who assigned it, or the automation that did. */
  data: { metric: string | null; due_at: string | null; by?: string | null; automation?: string | null };
  created_at: string;
  read_at: string | null;
}
export interface NotificationList { data: AppNotification[]; unread_count: number; next_cursor: string | null }

// Under the issues key: every realtime event (incl. `notification.created`) and issue mutation refreshes the bell.
const key = (ws: string | null) => ["issues", ws, "notifications"] as const;

export function useNotifications(ws: string | null) {
  return useQuery({
    queryKey: key(ws),
    queryFn: () => api<NotificationList>("/v1/notifications?limit=30", { workspaceId: ws }),
    enabled: !!ws,
    refetchInterval: pollUnlessLive(60_000),
  });
}

export function useMarkRead(ws: string | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { ids: string[] } | { all: true }) => api<{ updated: number }>("/v1/notifications/read", { method: "POST", body, workspaceId: ws }),
    onSuccess: () => qc.invalidateQueries({ queryKey: key(ws) }),
  });
}

/** One line saying what happened, e.g. "SLA breached · first response" or "Assigned to you by Alice". */
export function notificationHeadline(n: Pick<AppNotification, "type" | "data">): string {
  if (n.type === "issue.assigned") {
    if (n.data.automation === "round_robin") return "Assigned to you · round-robin";
    return n.data.by ? `Assigned to you by ${n.data.by}` : "Assigned to you";
  }
  const metric = (n.data.metric && SLA_METRIC_LABEL[n.data.metric]) || "target";
  return n.type === "sla.breached" ? `SLA breached · ${metric}` : `SLA due soon · ${metric}`;
}

/** Your delivery choices in the current workspace (T-402b-3a ADR-048, T-402b-3b ADR-049). */
export interface NotificationPreferences { email_sla: boolean; slack_sla: boolean; email: string; slack_connected: boolean }
const prefsKey = (ws: string | null) => ["notification-preferences", ws] as const;

export function useNotificationPreferences(ws: string | null) {
  return useQuery({
    queryKey: prefsKey(ws),
    queryFn: () => api<NotificationPreferences>("/v1/notification-preferences", { workspaceId: ws }),
    enabled: !!ws,
  });
}

export function useSetNotificationPreferences(ws: string | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { email_sla: boolean } | { slack_sla: boolean }) => api<NotificationPreferences>("/v1/notification-preferences", { method: "PATCH", body, workspaceId: ws }),
    onSuccess: (data) => qc.setQueryData(prefsKey(ws), data),
  });
}
