import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Db } from "@tickzy/db";
import { requireMember, WorkspaceHeader } from "../../http/auth.ts";
import type { AiGateway } from "./gateway.ts";
import { createSummaryService, IssueSummaryDto } from "./summary.ts";
import { AiSettingsDto, AiSettingsPatch, createAiSettingsService } from "./settings.ts";

/** AI settings (T-501a, FR-7.6, ADR-059): switches, spend cap and this month's spend. Summaries of an issue (T-503a, ADR-061). */
export function aiRoutes(db: Db, opts: { configured: boolean; maxMonthlyCapUsd: number; gateway: AiGateway | null }) {
  const service = createAiSettingsService(db, opts);
  const summaries = createSummaryService(db, opts.gateway);
  return async function routes(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>();
    r.get("/v1/ai/settings", {
      schema: { tags: ["ai"], summary: "AI switches, monthly spend cap and this month's spend (UTC)", headers: WorkspaceHeader, response: { 200: AiSettingsDto } },
    }, async (req) => service.get(await requireMember(db, req, "ai:manage")));
    r.patch("/v1/ai/settings", {
      schema: {
        tags: ["ai"], summary: "Turn AI or single features on or off, or change the spend cap (audited)", headers: WorkspaceHeader,
        body: AiSettingsPatch.refine((b) => b.enabled !== undefined || b.monthly_cap_usd !== undefined || Object.keys(b.features ?? {}).length > 0, "nothing to change"),
        response: { 200: AiSettingsDto },
      },
    }, async (req) => service.update(await requireMember(db, req, "ai:manage"), req.body));

    const params = z.object({ ref: z.string().max(64) });
    r.get("/v1/issues/:ref/ai/summary", {
      schema: { tags: ["ai"], summary: "The latest summary of the conversation, if there is one (internal: it can contain internal notes)", headers: WorkspaceHeader, params, response: { 200: IssueSummaryDto } },
    }, async (req) => summaries.get(await requireMember(db, req, "issues:read"), req.params.ref));
    r.post("/v1/issues/:ref/ai/summary", {
      schema: { tags: ["ai"], summary: "Summarise the conversation for the team; an unchanged conversation returns the summary it already has", headers: WorkspaceHeader, params, response: { 200: IssueSummaryDto } },
    }, async (req) => summaries.create(await requireMember(db, req, "issues:reply"), req.params.ref));
  };
}
