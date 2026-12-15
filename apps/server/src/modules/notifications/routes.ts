import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { AppError } from "@tickzy/shared";
import { SLA_METRICS } from "@tickzy/shared/sla";
import { NOTIFICATION_TYPES, type Db } from "@tickzy/db";
import { requireMember, WorkspaceHeader } from "../../http/auth.ts";
import { createNotificationsService, NOTIFICATIONS_PAGE } from "./service.ts";
import { unsubscribeSlaEmails } from "./email.ts";

const Preferences = z.object({ email_sla: z.boolean(), slack_sla: z.boolean(), email: z.string(), slack_connected: z.boolean() });

const NotificationId = z.string().regex(/^ntf_[0-9A-HJKMNP-TV-Z]{26}$/);
const Notification = z.object({
  id: z.string(), type: z.enum(NOTIFICATION_TYPES),
  issue: z.object({ id: z.string(), key: z.string(), title: z.string() }),
  data: z.object({ metric: z.enum(SLA_METRICS).nullable(), due_at: z.string().nullable(), by: z.string().nullable(), automation: z.string().nullable() }),
  created_at: z.string(), read_at: z.string().nullable(),
});

/** In-app notifications (T-402b-2, ADR-047): your own, signed-in members only (API tokens get 403). */
export function notificationRoutes(db: Db) {
  const service = createNotificationsService(db);
  return async function routes(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>();
    r.get("/v1/notifications", {
      schema: {
        tags: ["notifications"], summary: "Your notifications, newest first, with the unread count", headers: WorkspaceHeader,
        querystring: z.object({
          unread: z.enum(["true", "false"]).transform((v) => v === "true").optional(),
          cursor: NotificationId.optional(),
          limit: z.coerce.number().int().min(1).max(100).default(NOTIFICATIONS_PAGE),
        }).strict(),
        response: { 200: z.object({ data: z.array(Notification), unread_count: z.number(), next_cursor: z.string().nullable() }) },
      },
    }, async (req) => service.list(await requireMember(db, req, "issues:read"), req.query));
    r.post("/v1/notifications/read", {
      schema: {
        tags: ["notifications"], summary: "Mark notifications read: the given ids, or all of yours", headers: WorkspaceHeader,
        body: z.union([z.object({ ids: z.array(NotificationId).min(1).max(100) }).strict(), z.object({ all: z.literal(true) }).strict()]),
        response: { 200: z.object({ updated: z.number() }) },
      },
    }, async (req) => service.markRead(await requireMember(db, req, "issues:read"), req.body));
    // Your delivery choices in this workspace (T-402b-3a, ADR-048). Personal: no admin can change them for you.
    r.get("/v1/notification-preferences", {
      schema: { tags: ["notifications"], summary: "Your notification delivery choices in this workspace", headers: WorkspaceHeader, response: { 200: Preferences } },
    }, async (req) => service.preferences(await requireMember(db, req, "issues:read")));
    r.patch("/v1/notification-preferences", {
      schema: {
        tags: ["notifications"], summary: "Change your notification delivery choices in this workspace", headers: WorkspaceHeader,
        body: z.object({ email_sla: z.boolean().optional(), slack_sla: z.boolean().optional() }).strict()
          .refine((b) => b.email_sla !== undefined || b.slack_sla !== undefined, { message: "Nothing to change" }),
        response: { 200: Preferences },
      },
    }, async (req) => service.setPreferences(await requireMember(db, req, "issues:read"), req.body));
    // One-click unsubscribe from a notification email, without signing in: the random token is the capability.
    r.post("/v1/notification-preferences/unsubscribe", {
      schema: {
        tags: ["notifications"], summary: "Stop notification emails using the link from one (no sign-in)", security: [],
        body: z.object({ workspace_id: z.string().max(40), token: z.string().max(64) }).strict(),
        response: { 200: z.object({ unsubscribed: z.literal(true) }) },
      },
    }, async (req) => {
      if (!(await unsubscribeSlaEmails(db, req.body.workspace_id, req.body.token))) throw new AppError("not_found", "This unsubscribe link is not valid");
      return { unsubscribed: true as const };
    });
  };
}
