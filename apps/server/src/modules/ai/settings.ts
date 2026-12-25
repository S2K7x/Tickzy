import { eq, gte, sql } from "drizzle-orm";
import { z } from "zod";
import { AppError, newId } from "@tickzy/shared";
import { AI_ROUTES, schema, withWorkspace, type Db, type Tx } from "@tickzy/db";
import type { MemberContext } from "../../http/auth.ts";
import { effectiveCapNanoUsd, monthSpendNanoUsd, UTC_MONTH_START } from "./gateway.ts";

/** AI switches and monthly spend cap (T-501a, FR-7.6, ADR-059). Admin only (`ai:manage`), audited. */
const Usd = z.number().min(0).max(1_000_000).refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, "at most two decimals");
export const AiSettingsPatch = z.object({
  enabled: z.boolean().optional(),
  features: z.object({ triage: z.boolean().optional(), summary: z.boolean().optional(), draft: z.boolean().optional() }).strict().optional(),
  monthly_cap_usd: Usd.optional(),
}).strict();

export const AiSettingsDto = z.object({
  /** Whether this server has an AI provider at all. */
  configured: z.boolean(),
  enabled: z.boolean(),
  features: z.object({ triage: z.boolean(), summary: z.boolean(), draft: z.boolean() }),
  monthly_cap_usd: z.number(),
  /** The operator's ceiling for the cap. */
  max_monthly_cap_usd: z.number(),
  month: z.object({
    from: z.string(), spent_usd: z.number(), remaining_usd: z.number(),
    by_route: z.array(z.object({ route: z.enum(AI_ROUTES), calls: z.number(), input_tokens: z.number(), output_tokens: z.number(), cost_usd: z.number() })),
  }),
});

const usd = (nano: number) => nano / 1e9;

export function createAiSettingsService(db: Db, opts: { configured: boolean; maxMonthlyCapUsd: number }) {
  async function read(tx: Tx): Promise<z.infer<typeof AiSettingsDto>> {
    const [s] = await tx.select().from(schema.aiSettings);
    const [month] = (await tx.execute(sql`SELECT ${UTC_MONTH_START}::text AS "from"`)).rows as { from: string }[];
    const u = schema.aiUsageDaily;
    const rows = await tx.select({
      route: u.route, calls: sql<string>`sum(${u.calls})`, input: sql<string>`sum(${u.inputTokens})`, output: sql<string>`sum(${u.outputTokens})`, cost: sql<string>`sum(${u.costNanoUsd})`,
    }).from(u).where(gte(u.day, UTC_MONTH_START)).groupBy(u.route).orderBy(u.route);
    const spent = await monthSpendNanoUsd(tx);
    const capCents = s?.monthlyCapCents ?? 2000;
    return {
      configured: opts.configured,
      enabled: s?.enabled ?? false,
      features: { triage: s?.triageEnabled ?? true, summary: s?.summaryEnabled ?? true, draft: s?.draftEnabled ?? true },
      monthly_cap_usd: capCents / 100,
      max_monthly_cap_usd: opts.maxMonthlyCapUsd,
      month: {
        from: month!.from, spent_usd: usd(spent), remaining_usd: usd(Math.max(0, effectiveCapNanoUsd(capCents, opts.maxMonthlyCapUsd) - spent)),
        by_route: rows.map((r) => ({ route: r.route, calls: Number(r.calls), input_tokens: Number(r.input), output_tokens: Number(r.output), cost_usd: usd(Number(r.cost)) })),
      },
    };
  }
  return {
    get: (ctx: MemberContext) => withWorkspace(db, { workspaceId: ctx.workspaceId }, read),
    async update(ctx: MemberContext, patch: z.infer<typeof AiSettingsPatch>) {
      if (patch.monthly_cap_usd !== undefined && patch.monthly_cap_usd > opts.maxMonthlyCapUsd) {
        throw new AppError("validation_failed", "Spend cap too high", [{ path: "monthly_cap_usd", issue: `at most ${opts.maxMonthlyCapUsd}` }]);
      }
      if (patch.enabled && !opts.configured) throw new AppError("conflict", "AI is not available on this server yet");
      return withWorkspace(db, { workspaceId: ctx.workspaceId }, async (tx) => {
        await tx.insert(schema.aiSettings).values({ workspaceId: ctx.workspaceId }).onConflictDoNothing();
        const [before] = await tx.select().from(schema.aiSettings).for("update");
        const wanted = {
          enabled: patch.enabled, triageEnabled: patch.features?.triage, summaryEnabled: patch.features?.summary, draftEnabled: patch.features?.draft,
          monthlyCapCents: patch.monthly_cap_usd === undefined ? undefined : Math.round(patch.monthly_cap_usd * 100),
        };
        const changes = Object.fromEntries((Object.keys(wanted) as (keyof typeof wanted)[])
          .filter((k) => wanted[k] !== undefined && wanted[k] !== before![k]).map((k) => [k, { from: before![k], to: wanted[k] }]));
        if (Object.keys(changes).length) {
          await tx.update(schema.aiSettings).set({ ...Object.fromEntries(Object.entries(changes).map(([k, c]) => [k, c.to])), updatedAt: new Date() })
            .where(eq(schema.aiSettings.workspaceId, ctx.workspaceId));
          await tx.insert(schema.auditLog).values({
            id: newId("auditLog"), workspaceId: ctx.workspaceId, actorType: ctx.actor.type, actorId: ctx.actor.id,
            action: "ai_settings.updated", targetType: "workspace", targetId: ctx.workspaceId, metadata: { changes },
          });
        }
        return read(tx);
      });
    },
  };
}
