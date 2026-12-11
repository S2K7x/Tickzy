import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Db } from "@tickzy/db";
import { requireMember, WorkspaceHeader } from "../../http/auth.ts";
import { createSlaService, PolicyInput, PolicyPatch, ScheduleInput, SchedulePatch } from "./service.ts";
import { createSlaPreview, PREVIEW_ISSUES, PreviewInput } from "./preview.ts";
import { createSlaSetup, SetupInput } from "./setup.ts";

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
const PreviewResult = z.object({
  position: z.number(),
  summary: z.object({ issues: z.number(), matched: z.number(), other_policy: z.number(), no_policy: z.number(), met: z.number(), missed: z.number(), running: z.number() }),
  data: z.array(z.object({
    id: z.string(), key: z.string(), title: z.string(), priority: z.string(), channel: z.string(), status_category: z.string(), created_at: z.string(),
    account: z.object({ id: z.string(), name: z.string(), tier: z.string().nullable() }).nullable(),
    match: z.discriminatedUnion("kind", [z.object({ kind: z.literal("draft") }), z.object({ kind: z.literal("none") }), z.object({ kind: z.literal("policy"), id: z.string(), name: z.string() })]),
    outcomes: z.array(z.object({ metric: z.string(), outcome: z.enum(["met", "missed", "running", "paused", "canceled"]), due_at: z.string().nullable(), finished_at: z.string().nullable(), timers: z.number(), missed: z.number() })),
  })),
});
const ScheduleId = z.object({ id: z.string().regex(/^bsc_[0-9A-HJKMNP-TV-Z]{26}$/) });
const PolicyId = z.object({ id: z.string().regex(/^slp_[0-9A-HJKMNP-TV-Z]{26}$/) });
const nonEmpty = (b: object) => Object.keys(b).length > 0;

/** SLA settings (T-402a, ADR-046): business schedules and SLA policies — admin only, audited. */
export function slaRoutes(db: Db) {
  const service = createSlaService(db);
  const preview = createSlaPreview(db);
  const setup = createSlaSetup(db);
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
    r.post("/v1/sla/policies/preview", {
      schema: {
        tags: ["sla"], summary: `Preview a draft policy on the latest ${PREVIEW_ISSUES} issues: which policy would apply to each (first match by order, the draft at \`position\`) and, for issues the draft takes, what its targets would have done on the issue's real timeline. Read-only`,
        headers: WorkspaceHeader, body: PreviewInput, response: { 200: PreviewResult },
      },
    }, async (req) => preview(await admin(req), req.body));
    r.post("/v1/sla/setup", {
      schema: {
        tags: ["sla"], summary: "Onboarding template: create a business schedule and a default policy (every issue, enabled, last in the order) in one transaction; targets with `business_hours` count in the new schedule. 409 on a duplicate name",
        headers: WorkspaceHeader, body: SetupInput, response: { 201: z.object({ schedule: Schedule, policy: Policy }) },
      },
    }, async (req, reply) => reply.code(201).send(await setup.apply(await admin(req), req.body)));
    r.post("/v1/sla/setup/preview", {
      schema: {
        tags: ["sla"], summary: `Preview the onboarding template on the latest ${PREVIEW_ISSUES} issues exactly as \`POST /v1/sla/setup\` would store it (run in a transaction that is rolled back). Read-only`,
        headers: WorkspaceHeader, body: SetupInput, response: { 200: PreviewResult },
      },
    }, async (req) => setup.preview(await admin(req), req.body));
    r.post("/v1/sla/policies/reorder", {
      schema: { tags: ["sla"], summary: "Set the evaluation order (every active policy exactly once)", headers: WorkspaceHeader,
        body: z.object({ ids: z.array(PolicyId.shape.id).min(1).max(200) }).strict(), response: { 200: z.object({ data: z.array(Policy) }) } },
    }, async (req) => service.reorderPolicies(await admin(req), req.body.ids));
  };
}
