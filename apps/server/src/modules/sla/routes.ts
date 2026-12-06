import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Db } from "@tickzy/db";
import { requireMember, WorkspaceHeader } from "../../http/auth.ts";
import { createSlaService, PolicyInput, PolicyPatch, ScheduleInput, SchedulePatch } from "./service.ts";

const Interval = z.object({ start: z.string(), end: z.string() });
const Schedule = z.object({
  id: z.string(), name: z.string(), timezone: z.string(), weekly: z.record(z.string(), z.array(Interval)),
  overrides: z.array(z.object({ date: z.string(), name: z.string().optional(), hours: z.array(Interval) })), archived: z.boolean(), updated_at: z.string(),
});
const Policy = z.object({
  id: z.string(), name: z.string(), position: z.number(), enabled: z.boolean(),
  conditions: z.object({ priority: z.array(z.string()).optional(), channel: z.array(z.string()).optional(), tier: z.array(z.string()).optional(), account_ids: z.array(z.string()).optional() }),
  targets: z.record(z.string(), z.object({ minutes: z.number(), schedule_ids: z.array(z.string()) })),
  pause_resolution_in: z.array(z.string()), warn_percent: z.number(), archived: z.boolean(), updated_at: z.string(),
});
const ScheduleId = z.object({ id: z.string().regex(/^bsc_[0-9A-HJKMNP-TV-Z]{26}$/) });
const PolicyId = z.object({ id: z.string().regex(/^slp_[0-9A-HJKMNP-TV-Z]{26}$/) });
const nonEmpty = (b: object) => Object.keys(b).length > 0;

/** SLA settings (T-402a, ADR-046): business schedules and SLA policies — admin only, audited. */
export function slaRoutes(db: Db) {
  const service = createSlaService(db);
  return async function routes(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>();
    const admin = (req: Parameters<typeof requireMember>[1]) => requireMember(db, req, "settings:manage");

    r.get("/v1/business-schedules", {
      schema: { tags: ["sla"], summary: "Active business schedules", headers: WorkspaceHeader, response: { 200: z.object({ data: z.array(Schedule) }) } },
    }, async (req) => service.listSchedules(await admin(req)));
    r.post("/v1/business-schedules", {
      schema: { tags: ["sla"], summary: "Create a schedule (time zone, weekly hours, holidays/special hours); 409 on a duplicate name", headers: WorkspaceHeader, body: ScheduleInput, response: { 201: Schedule } },
    }, async (req, reply) => reply.code(201).send(await service.createSchedule(await admin(req), req.body)));
    r.patch("/v1/business-schedules/:id", {
      schema: {
        tags: ["sla"], summary: "Edit or archive a schedule. Changed hours move running SLA deadlines; time already counted stays counted. 409 when archiving a schedule a policy uses",
        headers: WorkspaceHeader, params: ScheduleId, body: SchedulePatch.refine(nonEmpty, "empty patch"), response: { 200: Schedule },
      },
    }, async (req) => service.updateSchedule(await admin(req), req.params.id, req.body));

    r.get("/v1/sla/policies", {
      schema: { tags: ["sla"], summary: "Active SLA policies in evaluation order (the first enabled match applies)", headers: WorkspaceHeader, response: { 200: z.object({ data: z.array(Policy) }) } },
    }, async (req) => service.listPolicies(await admin(req)));
    r.post("/v1/sla/policies", {
      schema: { tags: ["sla"], summary: "Create a policy (added last); 409 on a duplicate name", headers: WorkspaceHeader, body: PolicyInput, response: { 201: Policy } },
    }, async (req, reply) => reply.code(201).send(await service.createPolicy(await admin(req), req.body)));
    r.patch("/v1/sla/policies/:id", {
      schema: {
        tags: ["sla"], summary: "Edit, enable/disable or archive a policy. Applies to timers that start afterwards (running timers keep their amount)",
        headers: WorkspaceHeader, params: PolicyId, body: PolicyPatch.refine(nonEmpty, "empty patch"), response: { 200: Policy },
      },
    }, async (req) => service.updatePolicy(await admin(req), req.params.id, req.body));
    r.post("/v1/sla/policies/reorder", {
      schema: { tags: ["sla"], summary: "Set the evaluation order (every active policy exactly once)", headers: WorkspaceHeader,
        body: z.object({ ids: z.array(PolicyId.shape.id).min(1).max(200) }).strict(), response: { 200: z.object({ data: z.array(Policy) }) } },
    }, async (req) => service.reorderPolicies(await admin(req), req.body.ids));
  };
}
