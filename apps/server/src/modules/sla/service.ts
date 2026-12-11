import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { AppError, newId, PRIORITIES } from "@tickzy/shared";
import { businessScheduleSchema, OPENS_EACH_WEEK, opensEachWeek, SLA_METRICS } from "@tickzy/shared/sla";
import { CHANNEL_KINDS, schema, withWorkspace, type Db, type Tx } from "@tickzy/db";
import type { MemberContext } from "../../http/auth.ts";
import { isUniqueViolation } from "../../lib/pg-errors.ts";
import { recalendarSla } from "./engine.ts";

/**
 * SLA settings (T-402a, FR-5.1/5.2, ADR-046): business schedules and ordered SLA policies. Admin only
 * (`settings:manage`), every change audited. Editing a schedule's hours moves running deadlines (ADR-011); editing a
 * policy affects timers that start afterwards (the amount is fixed when a clock starts).
 */
const ScheduleRef = z.string().regex(/^bsc_[0-9A-HJKMNP-TV-Z]{26}$/);
const AccountRef = z.string().regex(/^acc_[0-9A-HJKMNP-TV-Z]{26}$/);
export const Name = z.string().trim().min(1).max(80);

// `.extend(shape)` drops the schema-level rule, so it is applied again here.
export const ScheduleInput = z.object({ name: Name }).extend(businessScheduleSchema.shape).strict().refine(opensEachWeek, OPENS_EACH_WEEK);
export const SchedulePatch = z.object({
  name: Name.optional(),
  timezone: businessScheduleSchema.shape.timezone.optional(),
  weekly: businessScheduleSchema.shape.weekly.optional(),
  overrides: businessScheduleSchema.shape.overrides.optional(),
  archived: z.literal(true).optional(),
}).strict();

export const TargetMinutes = z.number().int().min(1).max(366 * 24 * 60);
const Target = z.object({ minutes: TargetMinutes, schedule_ids: z.array(ScheduleRef).max(5).default([]) }).strict();
const Targets = z.object(Object.fromEntries(SLA_METRICS.map((m) => [m, Target.optional()])) as Record<(typeof SLA_METRICS)[number], z.ZodOptional<typeof Target>>).strict()
  .refine((t) => SLA_METRICS.some((m) => t[m]), "at least one target");
const Conditions = z.object({
  priority: z.array(z.enum(PRIORITIES)).max(4).optional(),
  channel: z.array(z.enum(CHANNEL_KINDS)).max(5).optional(),
  tier: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  account_ids: z.array(AccountRef).max(100).optional(),
}).strict();
export const PauseIn = z.array(z.enum(["triage", "waiting_on_us", "waiting_on_customer", "blocked"])).max(4);

export const PolicyInput = z.object({
  name: Name, enabled: z.boolean().default(true), conditions: Conditions.default({}), targets: Targets,
  pause_resolution_in: PauseIn.default(["waiting_on_customer"]), warn_percent: z.number().int().min(50).max(99).default(80),
}).strict();
export const PolicyPatch = z.object({
  name: Name.optional(), enabled: z.boolean().optional(), conditions: Conditions.optional(), targets: Targets.optional(),
  pause_resolution_in: PauseIn.optional(), warn_percent: z.number().int().min(50).max(99).optional(), archived: z.literal(true).optional(),
}).strict();

type ScheduleRow = typeof schema.businessSchedules.$inferSelect;
type PolicyRow = typeof schema.slaPolicies.$inferSelect;

export const scheduleDto = (r: ScheduleRow) => ({ id: r.id, name: r.name, ...r.definition, archived: r.archivedAt !== null, updated_at: r.updatedAt.toISOString() });
export const policyDto = (r: PolicyRow) => ({
  id: r.id, name: r.name, position: r.position, enabled: r.enabled, conditions: r.conditions, targets: r.targets,
  pause_resolution_in: r.pauseResolutionIn, warn_percent: r.warnPercent, archived: r.archivedAt !== null, updated_at: r.updatedAt.toISOString(),
});

async function audit(tx: Tx, ctx: MemberContext, action: string, targetType: string, targetId: string, metadata: Record<string, unknown>) {
  await tx.insert(schema.auditLog).values({ id: newId("auditLog"), workspaceId: ctx.workspaceId, actorType: ctx.actor.type, actorId: ctx.actor.id, action, targetType, targetId, metadata });
}

const nameTaken = (what: string, name: string) => new AppError("conflict", `${what} named "${name}" already exists`, [{ path: "name", issue: "taken" }]);

/** Every schedule a policy names must exist in this workspace and not be archived. */
export async function checkSchedules(tx: Tx, targets: z.infer<typeof Targets>): Promise<void> {
  const ids = [...new Set(SLA_METRICS.flatMap((m) => targets[m]?.schedule_ids ?? []))];
  if (!ids.length) return;
  const found = await tx.select({ id: schema.businessSchedules.id }).from(schema.businessSchedules)
    .where(and(inArray(schema.businessSchedules.id, ids), isNull(schema.businessSchedules.archivedAt)));
  const ok = new Set(found.map((f) => f.id));
  const missing = ids.filter((id) => !ok.has(id));
  if (missing.length) throw new AppError("validation_failed", "Unknown business schedule", missing.map((id) => ({ path: "targets", issue: `${id} not found` })));
}
export async function checkAccounts(tx: Tx, conditions: z.infer<typeof Conditions>): Promise<void> {
  const ids = [...new Set(conditions.account_ids ?? [])];
  if (!ids.length) return;
  const found = await tx.select({ id: schema.accounts.id }).from(schema.accounts).where(and(inArray(schema.accounts.id, ids), isNull(schema.accounts.deletedAt)));
  if (found.length !== ids.length) throw new AppError("validation_failed", "Unknown account in conditions", [{ path: "conditions.account_ids", issue: "not found" }]);
}

/** Creates a schedule inside the caller's transaction (Settings › Business hours and the onboarding template). */
export async function insertSchedule(tx: Tx, ctx: MemberContext, input: z.infer<typeof ScheduleInput>) {
  const { name, ...definition } = input;
  const id = newId("businessSchedule");
  try {
    const [row] = await tx.insert(schema.businessSchedules).values({ id, workspaceId: ctx.workspaceId, name, definition }).returning();
    await audit(tx, ctx, "sla.schedule_created", "business_schedule", id, { name });
    return scheduleDto(row!);
  } catch (e) {
    if (isUniqueViolation(e, "business_schedules_name_uniq")) throw nameTaken("A schedule", name);
    throw e;
  }
}

/** Creates a policy, last in the evaluation order, inside the caller's transaction. */
export async function insertPolicy(tx: Tx, ctx: MemberContext, input: z.infer<typeof PolicyInput>) {
  await checkSchedules(tx, input.targets);
  await checkAccounts(tx, input.conditions);
  const [{ next }] = await tx.select({ next: sql<number>`coalesce(max(${schema.slaPolicies.position}) + 1, 0)::int` }).from(schema.slaPolicies) as [{ next: number }];
  const id = newId("slaPolicy");
  try {
    const [row] = await tx.insert(schema.slaPolicies).values({ id, workspaceId: ctx.workspaceId, name: input.name, position: next, enabled: input.enabled,
      conditions: input.conditions, targets: input.targets, pauseResolutionIn: input.pause_resolution_in, warnPercent: input.warn_percent }).returning();
    await audit(tx, ctx, "sla.policy_created", "sla_policy", id, { name: input.name });
    return policyDto(row!);
  } catch (e) {
    if (isUniqueViolation(e, "sla_policies_name_uniq")) throw nameTaken("A policy", input.name);
    throw e;
  }
}

export function createSlaService(db: Db) {
  return {
    listSchedules: (ctx: MemberContext) => withWorkspace(db, ctx, async (tx) => ({
      data: (await tx.select().from(schema.businessSchedules).where(isNull(schema.businessSchedules.archivedAt))
        .orderBy(asc(sql`lower(${schema.businessSchedules.name})`), asc(schema.businessSchedules.id))).map(scheduleDto),
    })),

    createSchedule: (ctx: MemberContext, input: z.infer<typeof ScheduleInput>) => withWorkspace(db, ctx, (tx) => insertSchedule(tx, ctx, input)),

    updateSchedule: (ctx: MemberContext, id: string, patch: z.infer<typeof SchedulePatch>) => withWorkspace(db, ctx, async (tx) => {
      const [row] = await tx.select().from(schema.businessSchedules).where(and(eq(schema.businessSchedules.id, id), isNull(schema.businessSchedules.archivedAt))).for("update");
      if (!row) throw new AppError("not_found", "Business schedule not found");
      if (patch.archived) {
        const users = await tx.select({ name: schema.slaPolicies.name }).from(schema.slaPolicies)
          .where(and(isNull(schema.slaPolicies.archivedAt), sql`jsonb_path_exists(${schema.slaPolicies.targets}, '$.*.schedule_ids[*] ? (@ == $id)', jsonb_build_object('id', ${id}::text))`));
        if (users.length) throw new AppError("conflict", `This schedule is used by ${users.map((u) => `"${u.name}"`).join(", ")}. Change those policies first.`);
      }
      const parsed = businessScheduleSchema.safeParse({ timezone: patch.timezone ?? row.definition.timezone, weekly: patch.weekly ?? row.definition.weekly, overrides: patch.overrides ?? row.definition.overrides });
      if (!parsed.success) throw new AppError("validation_failed", "Invalid schedule", parsed.error.issues.map((i) => ({ path: i.path.join(".") || "weekly", issue: i.message })));
      const definition = parsed.data;
      const hoursChanged = JSON.stringify(definition) !== JSON.stringify(row.definition);
      const now = new Date();
      try {
        const [updated] = await tx.update(schema.businessSchedules).set({ name: patch.name ?? row.name, definition, ...(patch.archived ? { archivedAt: now } : {}), updatedAt: now })
          .where(eq(schema.businessSchedules.id, id)).returning();
        const moved = hoursChanged ? await recalendarSla(tx, ctx.workspaceId, id, row.definition, now) : 0;
        await audit(tx, ctx, patch.archived ? "sla.schedule_archived" : "sla.schedule_updated", "business_schedule", id,
          { name: updated!.name, ...(patch.name && patch.name !== row.name ? { renamed_from: row.name } : {}), hours_changed: hoursChanged, running_timers_moved: moved });
        return scheduleDto(updated!);
      } catch (e) {
        if (isUniqueViolation(e, "business_schedules_name_uniq")) throw nameTaken("A schedule", patch.name ?? row.name);
        throw e;
      }
    }),

    listPolicies: (ctx: MemberContext) => withWorkspace(db, ctx, async (tx) => ({
      data: (await tx.select().from(schema.slaPolicies).where(isNull(schema.slaPolicies.archivedAt))
        .orderBy(asc(schema.slaPolicies.position), asc(schema.slaPolicies.id))).map(policyDto),
    })),

    createPolicy: (ctx: MemberContext, input: z.infer<typeof PolicyInput>) => withWorkspace(db, ctx, (tx) => insertPolicy(tx, ctx, input)),

    updatePolicy: (ctx: MemberContext, id: string, patch: z.infer<typeof PolicyPatch>) => withWorkspace(db, ctx, async (tx) => {
      const [row] = await tx.select().from(schema.slaPolicies).where(and(eq(schema.slaPolicies.id, id), isNull(schema.slaPolicies.archivedAt))).for("update");
      if (!row) throw new AppError("not_found", "SLA policy not found");
      if (patch.targets) await checkSchedules(tx, patch.targets);
      if (patch.conditions) await checkAccounts(tx, patch.conditions);
      const now = new Date();
      try {
        const [updated] = await tx.update(schema.slaPolicies).set({
          ...(patch.name !== undefined ? { name: patch.name } : {}), ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(patch.conditions ? { conditions: patch.conditions } : {}), ...(patch.targets ? { targets: patch.targets } : {}),
          ...(patch.pause_resolution_in ? { pauseResolutionIn: patch.pause_resolution_in } : {}), ...(patch.warn_percent !== undefined ? { warnPercent: patch.warn_percent } : {}),
          ...(patch.archived ? { archivedAt: now, enabled: false } : {}), updatedAt: now,
        }).where(eq(schema.slaPolicies.id, id)).returning();
        await audit(tx, ctx, patch.archived ? "sla.policy_archived" : "sla.policy_updated", "sla_policy", id, { name: updated!.name, fields: Object.keys(patch) });
        return policyDto(updated!);
      } catch (e) {
        if (isUniqueViolation(e, "sla_policies_name_uniq")) throw nameTaken("A policy", patch.name ?? row.name);
        throw e;
      }
    }),

    /** Sets the evaluation order: `ids` must list every active policy exactly once. */
    reorderPolicies: (ctx: MemberContext, ids: string[]) => withWorkspace(db, ctx, async (tx) => {
      const rows = await tx.select({ id: schema.slaPolicies.id }).from(schema.slaPolicies).where(isNull(schema.slaPolicies.archivedAt)).for("update");
      const active = new Set(rows.map((r) => r.id));
      if (ids.length !== active.size || new Set(ids).size !== ids.length || ids.some((id) => !active.has(id))) {
        throw new AppError("validation_failed", "List every active policy exactly once", [{ path: "ids", issue: "must be a permutation of the active policies" }]);
      }
      for (const [i, id] of ids.entries()) await tx.update(schema.slaPolicies).set({ position: i, updatedAt: new Date() }).where(eq(schema.slaPolicies.id, id));
      await audit(tx, ctx, "sla.policies_reordered", "sla_policy", ids[0] ?? "", { order: ids });
      return { data: (await tx.select().from(schema.slaPolicies).where(isNull(schema.slaPolicies.archivedAt)).orderBy(asc(schema.slaPolicies.position))).map(policyDto) };
    }),
  };
}
