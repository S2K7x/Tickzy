import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type { Db } from "@tickzy/db";
import { requireMember, WorkspaceHeader } from "../../http/auth.ts";
import { AiSettingsDto, AiSettingsPatch, createAiSettingsService } from "./settings.ts";

/** AI settings (T-501a, FR-7.6, ADR-059): switches, spend cap and this month's spend. */
export function aiRoutes(db: Db, opts: { configured: boolean; maxMonthlyCapUsd: number }) {
  const service = createAiSettingsService(db, opts);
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
  };
}
