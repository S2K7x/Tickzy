import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Db } from "@tickzy/db";
import { requireMember, WorkspaceHeader } from "../../http/auth.ts";
import { createTaxonomyService } from "./service.ts";

const Label = z.object({ id: z.string(), name: z.string(), color: z.string(), description: z.string().nullable(), parent_id: z.string().nullable(), ai_enabled: z.boolean().describe("AI triage may use this label") });

export function taxonomyRoutes(db: Db) {
  const service = createTaxonomyService(db);
  return async function routes(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>();

    r.get("/v1/labels", {
      schema: { tags: ["taxonomy"], summary: "Active labels, by name", headers: WorkspaceHeader, response: { 200: z.object({ data: z.array(Label) }) } },
    }, async (req) => service.listLabels(await requireMember(db, req, "issues:read")));

    r.post("/v1/labels", {
      schema: {
        tags: ["taxonomy"], summary: "Create a label (anyone who can edit issues can label them); 409 if the name exists", headers: WorkspaceHeader,
        body: z.object({
          name: z.string().trim().min(1).max(60),
          color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
          description: z.string().trim().max(500).nullable().optional(),
        }),
        response: { 201: Label },
      },
    }, async (req, reply) => reply.code(201).send(await service.createLabel(await requireMember(db, req, "issues:write"), req.body)));

    r.patch("/v1/labels/:id", {
      schema: {
        tags: ["taxonomy"], summary: "Let AI triage use a label, and describe when it fits (admin, audited)", headers: WorkspaceHeader,
        params: z.object({ id: z.string() }),
        body: z.object({ ai_enabled: z.boolean().optional(), description: z.string().trim().max(500).nullable().optional() }).strict()
          .refine((b) => b.ai_enabled !== undefined || b.description !== undefined, "nothing to change"),
        response: { 200: Label },
      },
    }, async (req) => service.updateLabel(await requireMember(db, req, "ai:manage"), req.params.id, req.body));
  };
}
