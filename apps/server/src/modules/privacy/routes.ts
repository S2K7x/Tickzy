import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { AppError, newId } from "@tickzy/shared";
import { schema, withWorkspace, type Db } from "@tickzy/db";
import { requireMember, WorkspaceHeader } from "../../http/auth.ts";
import type { EmailTransport } from "../../lib/email.ts";
import { contentDisposition } from "../../lib/file-links.ts";
import type { ObjectStore } from "../../lib/storage.ts";
import { createDeletionService } from "./deletion.ts";
import { eraseContact } from "./erase-contact.ts";
import { exportContact } from "./export-contact.ts";
import { exportWorkspace } from "./export-workspace.ts";

const Id = z.object({ id: z.string().min(1).max(64) });

/** Data protection (T-608, ADR-064; NFR-4): everything here is `workspace:manage` (admins) and audited. */
export function privacyRoutes(db: Db, deps: { email: EmailTransport; appOrigin: string; files: ObjectStore | null; allowUnscanned: boolean }) {
  return async function routes(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>();
    const deletion = createDeletionService(db, { email: deps.email, appOrigin: deps.appOrigin, log: (msg, err) => app.log.error({ err }, msg) });
    // One export at a time per workspace, and a few per process: each one reads everything.
    const running = new Set<string>();
    const MAX_RUNNING = 3;

    r.get("/v1/contacts/:id/export", {
      schema: { tags: ["privacy"], summary: "What the workspace holds about one person, as a file to give them (GDPR access and portability)", headers: WorkspaceHeader, params: Id },
    }, async (req, reply) => {
      const data = await exportContact(db, await requireMember(db, req, "workspace:manage"), req.params.id);
      return reply.header("Content-Disposition", contentDisposition("attachment", `tickzy-person-${new Date().toISOString().slice(0, 10)}.json`)).type("application/json; charset=utf-8").send(JSON.stringify(data, null, 2));
    });

    r.post("/v1/contacts/:id/erase", {
      schema: {
        tags: ["privacy"], summary: "Erase one person for good: their messages, files, identities and name (GDPR erasure). Irreversible", headers: WorkspaceHeader, params: Id,
        body: z.object({ confirm: z.literal(true) }),
        response: { 200: z.object({ messages: z.number(), files: z.number(), issues: z.number(), identities: z.number(), events: z.number() }) },
      },
    }, async (req) => {
      const m = await requireMember(db, req, "workspace:manage");
      return withWorkspace(db, m, (tx) => eraseContact(tx, m.workspaceId, req.params.id, m.actor));
    });

    r.get("/v1/workspaces/current/export", {
      schema: {
        tags: ["privacy"], summary: "Download the whole workspace as a ZIP (JSON, CSV and files), written while it downloads", headers: WorkspaceHeader,
        // A browser download is a plain link and cannot send the header.
        querystring: z.object({ workspace_id: z.string().max(64).optional() }),
      },
    }, async (req, reply) => {
      // Another site must not be able to start this with a link (the session cookie is SameSite=Lax).
      if (req.headers["sec-fetch-site"] === "cross-site") throw new AppError("forbidden", "Start the export from Settings › Data & privacy.");
      if (req.query.workspace_id !== undefined && req.headers["tickzy-workspace"] === undefined) req.headers = { ...req.headers, "tickzy-workspace": req.query.workspace_id };
      const m = await requireMember(db, req, "workspace:manage");
      if (running.has(m.workspaceId)) throw new AppError("conflict", "An export of this workspace is already being downloaded.");
      if (running.size >= MAX_RUNNING) throw new AppError("rate_limited", "Several exports are running. Try again in a few minutes.");
      running.add(m.workspaceId);
      try {
        const ws = await withWorkspace(db, m, async (tx) => {
          const [w] = await tx.select().from(schema.workspaces);
          await tx.insert(schema.auditLog).values({ id: newId("auditLog"), workspaceId: m.workspaceId, actorType: m.actor.type, actorId: m.actor.id, action: "workspace.exported", targetType: "workspace", targetId: m.workspaceId, metadata: {} });
          return w!;
        });
        const zip = exportWorkspace(db, { workspaceId: m.workspaceId, name: ws.name, files: deps.files, allowUnscanned: deps.allowUnscanned, onError: (err) => req.log.error({ err }, "workspace export failed") });
        const done = () => running.delete(m.workspaceId);
        zip.once("close", done);
        reply.raw.once("close", () => { zip.destroy(); done(); });
        return reply.header("Content-Disposition", contentDisposition("attachment", `tickzy-${ws.slug}-${new Date().toISOString().slice(0, 10)}.zip`)).type("application/zip").send(zip);
      } catch (err) { running.delete(m.workspaceId); throw err; }
    });

    r.post("/v1/workspaces/current/deletion", {
      schema: {
        tags: ["privacy"], summary: "Ask to delete the workspace: it is deleted for good 14 days later unless an admin cancels. Every admin is told by email", headers: WorkspaceHeader,
        body: z.object({ confirm_name: z.string().min(1).max(200).describe("The workspace's exact name") }),
        response: { 201: z.object({ requested_at: z.string(), delete_after: z.string() }) },
      },
    }, async (req, reply) => {
      const m = await requireMember(db, req, "workspace:manage");
      if (m.actor.type !== "user") throw new AppError("forbidden", "Only a signed-in admin can delete a workspace, not an API token.");
      return reply.code(201).send(await deletion.request(m, req.body.confirm_name));
    });

    r.delete("/v1/workspaces/current/deletion", {
      schema: { tags: ["privacy"], summary: "Cancel the deletion and keep the workspace", headers: WorkspaceHeader },
    }, async (req, reply) => {
      await deletion.cancel(await requireMember(db, req, "workspace:manage"));
      return reply.code(204).send();
    });
  };
}
