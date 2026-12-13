import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Db } from "@tickzy/db";
import { requireMember, WorkspaceHeader } from "../../http/auth.ts";
import { createTeamsService, STRATEGIES, TeamInput, TeamPatch } from "./service.ts";

const Team = z.object({ id: z.string(), name: z.string(), assignment_strategy: z.enum(STRATEGIES), member_ids: z.array(z.string()) });
const TeamId = z.object({ id: z.string().regex(/^tm_[0-9A-HJKMNP-TV-Z]{26}$/) });

/** Teams (T-404a, FR-3.4, ADR-050): listed for everyone who reads issues; managed by admins, audited. */
export function teamsRoutes(db: Db) {
  const service = createTeamsService(db);
  return async function routes(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>();

    r.get("/v1/teams", {
      schema: { tags: ["teams"], summary: "Active teams, by name, with their assignment strategy and members", headers: WorkspaceHeader, response: { 200: z.object({ data: z.array(Team) }) } },
    }, async (req) => service.list(await requireMember(db, req, "issues:read")));

    r.post("/v1/teams", {
      schema: { tags: ["teams"], summary: "Create a team (admin); 409 if the name exists", headers: WorkspaceHeader, body: TeamInput, response: { 201: Team } },
    }, async (req, reply) => reply.code(201).send(await service.create(await requireMember(db, req, "settings:manage"), req.body)));

    r.patch("/v1/teams/:id", {
      schema: {
        tags: ["teams"], summary: "Rename, change the assignment strategy, set the members (whole list) or archive (`archived: true`)", headers: WorkspaceHeader,
        params: TeamId, body: TeamPatch.refine((b) => Object.keys(b).length > 0, "nothing to change"), response: { 200: Team },
      },
    }, async (req) => service.update(await requireMember(db, req, "settings:manage"), req.params.id, req.body));
  };
}
