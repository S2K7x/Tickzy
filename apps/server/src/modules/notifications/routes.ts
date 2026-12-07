import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { SLA_METRICS } from "@tickzy/shared/sla";
import { NOTIFICATION_TYPES, type Db } from "@tickzy/db";
import { requireMember, WorkspaceHeader } from "../../http/auth.ts";
import { createNotificationsService, NOTIFICATIONS_PAGE } from "./service.ts";

const NotificationId = z.string().regex(/^ntf_[0-9A-HJKMNP-TV-Z]{26}$/);
const Notification = z.object({
  id: z.string(), type: z.enum(NOTIFICATION_TYPES),
  issue: z.object({ id: z.string(), key: z.string(), title: z.string() }),
  data: z.object({ metric: z.enum(SLA_METRICS).nullable(), due_at: z.string().nullable() }),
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
  };
}
