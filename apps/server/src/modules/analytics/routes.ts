import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { SLA_METRICS } from "@tickzy/shared/sla";
import { CHANNEL_KINDS, type Db } from "@tickzy/db";
import { requireMember, WorkspaceHeader } from "../../http/auth.ts";
import { csv } from "../issues/routes.ts";
import { ACCOUNT_SIGNALS, createAnalyticsService } from "./service.ts";

/** A real calendar day `YYYY-MM-DD` between 2000 and 2100 (UTC). */
export const Day = z.string().regex(/^(20\d\d|2100)-\d\d-\d\d$/, "expected YYYY-MM-DD")
  .refine((d) => { const t = Date.parse(`${d}T00:00:00Z`); return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d; }, "not a calendar day");

const Compliance = z.object({ met: z.number(), missed: z.number(), rate: z.number().nullable() });
const Totals = z.object({
  created: z.number(), resolved: z.number(), first_responses: z.number(),
  median_first_response_seconds: z.number().nullable(), p90_first_response_seconds: z.number().nullable(),
  median_resolution_seconds: z.number().nullable(),
  sla: Compliance.extend({ by_metric: z.object(Object.fromEntries(SLA_METRICS.map((m) => [m, Compliance])) as Record<(typeof SLA_METRICS)[number], typeof Compliance>) }),
});
const Channel = z.enum(CHANNEL_KINDS);
const RangeQuery = z.object({
  from: Day.optional().describe("first UTC day, included (default: 29 days before `to`)"),
  to: Day.optional().describe("last UTC day, included (default: today)"),
  channel: csv(CHANNEL_KINDS).optional().describe("only issues from these channels"),
}).strict();

/** Analytics (T-405, FR-10.1, ADR-052). Definitions: docs/blueprint/metrics-definitions.md. */
export function analyticsRoutes(db: Db, opts: { now?: () => Date } = {}) {
  const service = createAnalyticsService(db, opts);
  return async function routes(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>();
    r.get("/v1/analytics/overview", {
      schema: {
        tags: ["analytics"], summary: "Overview metrics for a range of UTC days (default: the last 30), with the previous period of the same length", headers: WorkspaceHeader,
        querystring: RangeQuery,
        response: { 200: z.object({
          range: z.object({ from: z.string(), to: z.string(), days: z.number() }),
          previous_range: z.object({ from: z.string(), to: z.string() }),
          channels: z.array(Channel).nullable(),
          open_issues: z.number(),
          current: Totals, previous: Totals,
          by_channel: z.array(z.object({ channel: Channel, created: z.number(), resolved: z.number() })),
          series: z.array(z.object({ day: z.string(), created: z.number(), created_by_channel: z.record(z.string(), z.number()), resolved: z.number(), first_responses: z.number(), median_first_response_seconds: z.number().nullable() })),
          ai_resolution_rate: z.null().describe("not measured until the AI agent exists (M5)"),
          freshness: z.object({ pending_days: z.number().describe("days in the range or the previous one waiting for a recompute"), computed_at: z.string().nullable() }),
        }) },
      },
    }, async (req) => service.overview(await requireMember(db, req, "issues:read"), req.query));

    r.get("/v1/analytics/attention", {
      schema: {
        tags: ["analytics"], summary: "Accounts needing attention and top product areas for a range of UTC days (T-406b, ADR-053)", headers: WorkspaceHeader,
        querystring: RangeQuery,
        response: { 200: z.object({
          range: z.object({ from: z.string(), to: z.string(), days: z.number() }),
          previous_range: z.object({ from: z.string(), to: z.string() }),
          channels: z.array(Channel).nullable(),
          accounts: z.object({
            total: z.number().describe("accounts with at least one signal (the list shows the first 10)"),
            data: z.array(z.object({
              id: z.string(), name: z.string(), tier: z.string().nullable(),
              open_issues: z.number(), breaching: z.number(), urgent_open: z.number(), created: z.number(), created_previous: z.number(),
              signals: z.array(z.enum(ACCOUNT_SIGNALS)),
            })),
          }),
          product_areas: z.object({
            created: z.number().describe("issues created in the range"), unset: z.number().describe("of those, without a product area"),
            data: z.array(z.object({ product_area: z.string(), created: z.number(), previous: z.number(), open: z.number() })),
          }),
        }) },
      },
    }, async (req) => service.attention(await requireMember(db, req, "issues:read"), req.query));
  };
}
