import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { AppError, newId } from "@tickzy/shared";
import { schema, withWorkspace, type Db } from "@tickzy/db";
import type { MemberContext } from "../../http/auth.ts";

/** Labels: the workspace taxonomy used to classify issues (FR-3.3). Archived labels are hidden. Teams: modules/teams. */
export interface LabelDto { id: string; name: string; color: string; description: string | null; parent_id: string | null; ai_enabled: boolean }

/** A pleasant, readable default palette for labels created without a colour (picked by name, so it is stable). */
const PALETTE = ["#2563eb", "#7c3aed", "#db2777", "#dc2626", "#ea580c", "#ca8a04", "#16a34a", "#0d9488", "#0891b2", "#6b7280"] as const;
export const defaultLabelColor = (name: string) => PALETTE[[...name.toLowerCase()].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % PALETTE.length]!;

const toLabel = (l: typeof schema.labels.$inferSelect): LabelDto => ({ id: l.id, name: l.name, color: l.color, description: l.description, parent_id: l.parentId, ai_enabled: l.aiEnabled });

export function createTaxonomyService(db: Db) {
  return {
    listLabels: (ctx: MemberContext) => withWorkspace(db, ctx, async (tx) => ({
      data: (await tx.select().from(schema.labels).where(isNull(schema.labels.archivedAt)).orderBy(asc(sql`lower(${schema.labels.name})`), asc(schema.labels.id))).map(toLabel),
    })),

    /** Creates a top-level label. Names are unique per workspace (case-insensitive) among active labels. */
    createLabel: (ctx: MemberContext, input: { name: string; color?: string | undefined; description?: string | null | undefined }) => withWorkspace(db, ctx, async (tx) => {
      const name = input.name.trim().replace(/\s+/g, " ");
      const [row] = await tx.insert(schema.labels).values({
        id: newId("label"), workspaceId: ctx.workspaceId, name, color: (input.color ?? defaultLabelColor(name)).toLowerCase(), description: input.description ?? null,
      }).onConflictDoNothing().returning();
      if (!row) {
        const [existing] = await tx.select({ id: schema.labels.id }).from(schema.labels)
          .where(and(isNull(schema.labels.archivedAt), isNull(schema.labels.parentId), eq(sql`lower(${schema.labels.name})`, name.toLowerCase())));
        throw new AppError("conflict", `A label named "${name}" already exists`, existing ? [{ path: "name", issue: `exists as ${existing.id}` }] : undefined);
      }
      return toLabel(row);
    }),

    /** Whether AI triage may use a label, and the description that tells it when (FR-7.1, ADR-060). Audited. */
    updateLabel: (ctx: MemberContext, id: string, input: { ai_enabled?: boolean | undefined; description?: string | null | undefined }) => withWorkspace(db, ctx, async (tx) => {
      const [before] = await tx.select().from(schema.labels).where(and(eq(schema.labels.id, id), isNull(schema.labels.archivedAt))).for("update");
      if (!before) throw new AppError("not_found", "Label not found");
      const wanted = { aiEnabled: input.ai_enabled, description: input.description === "" ? null : input.description };
      const changes = Object.fromEntries((["aiEnabled", "description"] as const).filter((k) => wanted[k] !== undefined && wanted[k] !== before[k]).map((k) => [k, { from: before[k], to: wanted[k] }]));
      if (!Object.keys(changes).length) return toLabel(before);
      const [row] = await tx.update(schema.labels).set(Object.fromEntries(Object.entries(changes).map(([k, c]) => [k, c.to]))).where(eq(schema.labels.id, id)).returning();
      await tx.insert(schema.auditLog).values({ id: newId("auditLog"), workspaceId: ctx.workspaceId, actorType: ctx.actor.type, actorId: ctx.actor.id, action: "label.updated", targetType: "label", targetId: id, metadata: { changes } });
      return toLabel(row!);
    }),
  };
}
