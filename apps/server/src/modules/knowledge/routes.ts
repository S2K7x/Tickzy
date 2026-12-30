import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Db } from "@tickzy/db";
import { requireMember, WorkspaceHeader } from "../../http/auth.ts";
import { createKnowledgeService, DocumentDto, SourceDto, SourceInput, SourcePatch } from "./service.ts";

const SourceId = z.object({ id: z.string().regex(/^kns_[0-9A-HJKMNP-TV-Z]{26}$/) });

/** Knowledge sources (T-504a, FR-8.1, ADR-063). */
export function knowledgeRoutes(db: Db) {
  const service = createKnowledgeService(db);
  return async function routes(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>();
    const base = { tags: ["knowledge"], headers: WorkspaceHeader };

    r.get("/v1/knowledge/sources", {
      schema: { ...base, summary: "Knowledge sources with their sync status and the outcome of the last run", response: { 200: z.object({ data: z.array(SourceDto), limit: z.number() }) } },
    }, async (req) => service.list(await requireMember(db, req, "knowledge:manage")));

    r.post("/v1/knowledge/sources", {
      schema: { ...base, summary: "Add a public website (https) and start reading it: its address and everything below it, at most 500 pages (audited)", body: SourceInput, response: { 201: SourceDto } },
    }, async (req, reply) => reply.code(201).send(await service.create(await requireMember(db, req, "knowledge:manage"), req.body)));

    r.get("/v1/knowledge/sources/:id", {
      schema: { ...base, summary: "One knowledge source", params: SourceId, response: { 200: SourceDto } },
    }, async (req) => service.get(await requireMember(db, req, "knowledge:manage"), req.params.id));

    r.patch("/v1/knowledge/sources/:id", {
      schema: { ...base, summary: "Rename, or change whether customers may be shown what it says (audited)", params: SourceId, body: SourcePatch.refine((b) => Object.keys(b).length > 0, "nothing to change"), response: { 200: SourceDto } },
    }, async (req) => service.update(await requireMember(db, req, "knowledge:manage"), req.params.id, req.body));

    r.delete("/v1/knowledge/sources/:id", {
      schema: { ...base, summary: "Remove a source and everything read from it (audited)", params: SourceId, response: { 204: z.null() } },
    }, async (req, reply) => { await service.remove(await requireMember(db, req, "knowledge:manage"), req.params.id); return reply.code(204).send(null); });

    r.post("/v1/knowledge/sources/:id/sync", {
      schema: { ...base, summary: "Read the source again; 409 while it is being read", params: SourceId, response: { 202: SourceDto } },
    }, async (req, reply) => reply.code(202).send(await service.sync(await requireMember(db, req, "knowledge:manage"), req.params.id)));

    r.get("/v1/knowledge/sources/:id/documents", {
      schema: {
        ...base, summary: "Pages read from a source, by address", params: SourceId,
        querystring: z.object({ cursor: z.string().max(3000).optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }),
        response: { 200: z.object({ data: z.array(DocumentDto), next_cursor: z.string().nullable() }) },
      },
    }, async (req) => service.documents(await requireMember(db, req, "knowledge:manage"), req.params.id, req.query));
  };
}
