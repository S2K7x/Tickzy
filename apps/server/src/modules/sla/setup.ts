import { z } from "zod";
import { SLA_METRICS, type SlaMetric } from "@tickzy/shared/sla";
import { withWorkspace, type Db, type Tx } from "@tickzy/db";
import type { MemberContext } from "../../http/auth.ts";
import { insertPolicy, insertSchedule, Name, PauseIn, PolicyInput, ScheduleInput, TargetMinutes, type policyDto, type scheduleDto } from "./service.ts";
import { previewIn } from "./preview.ts";

/**
 * Onboarding step 5 (T-403b-2, UX S11, FR-5.1/5.2): business hours and a default SLA policy in one go. One request
 * creates the schedule and a catch-all policy (every issue, enabled, last in the order) whose targets count in that
 * schedule where `business_hours` is set — in one transaction, so a refused policy never leaves a stray schedule.
 * `preview` runs exactly the same writes in a transaction that is then rolled back, and previews the policy as stored
 * on the workspace's recent issues (`previewIn`, the same replay as Settings › SLA policies). Nothing is kept.
 */
const SetupTarget = z.object({ minutes: TargetMinutes, business_hours: z.boolean() }).strict();
export const SetupInput = z.object({
  schedule: ScheduleInput,
  policy: z.object({
    name: Name,
    targets: z.object(Object.fromEntries(SLA_METRICS.map((m) => [m, SetupTarget.optional()])) as Record<SlaMetric, z.ZodOptional<typeof SetupTarget>>).strict()
      .refine((t) => SLA_METRICS.some((m) => t[m]), "at least one target"),
    pause_resolution_in: PauseIn.default(["waiting_on_customer"]),
    warn_percent: z.number().int().min(50).max(99).default(80),
  }).strict(),
}).strict();
type Input = z.infer<typeof SetupInput>;
export interface SetupResult { schedule: ReturnType<typeof scheduleDto>; policy: ReturnType<typeof policyDto> }

async function setupIn(tx: Tx, ctx: MemberContext, input: Input): Promise<SetupResult> {
  const schedule = await insertSchedule(tx, ctx, input.schedule);
  const targets = Object.fromEntries(SLA_METRICS.flatMap((m) => {
    const t = input.policy.targets[m];
    return t ? [[m, { minutes: t.minutes, schedule_ids: t.business_hours ? [schedule.id] : [] }]] : [];
  }));
  const policy = await insertPolicy(tx, ctx, PolicyInput.parse({
    name: input.policy.name, enabled: true, conditions: {}, targets, pause_resolution_in: input.policy.pause_resolution_in, warn_percent: input.policy.warn_percent,
  }));
  return { schedule, policy };
}

/** Thrown to roll the preview's transaction back while carrying its result out. */
class Discard<T> extends Error {
  readonly result: T;
  constructor(result: T) {
    super("discarded");
    this.result = result;
  }
}

export function createSlaSetup(db: Db) {
  return {
    apply: (ctx: MemberContext, input: Input) => withWorkspace(db, ctx, (tx) => setupIn(tx, ctx, input)),

    preview: async (ctx: MemberContext, input: Input, now = new Date()) => {
      try {
        await withWorkspace(db, ctx, async (tx) => {
          const { policy } = await setupIn(tx, ctx, input);
          const result = await previewIn(tx, {
            policy: PolicyInput.parse({ name: policy.name, enabled: true, conditions: {}, targets: policy.targets, pause_resolution_in: policy.pause_resolution_in, warn_percent: policy.warn_percent }),
            replaces: policy.id,
          }, now);
          throw new Discard(result);
        });
      } catch (e) {
        if (e instanceof Discard) return e.result as Awaited<ReturnType<typeof previewIn>>;
        throw e;
      }
      throw new Error("unreachable: the preview transaction always rolls back");
    },
  };
}
