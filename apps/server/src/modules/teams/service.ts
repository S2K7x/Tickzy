import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { AppError, isOpen, newId } from "@tickzy/shared";
import { schema, withWorkspace, type Db, type Tx } from "@tickzy/db";
import type { MemberContext } from "../../http/auth.ts";
import { isUniqueViolation } from "../../lib/pg-errors.ts";
import { can } from "../../permissions.ts";
import { recordEvent } from "../issues/domain.ts";

/**
 * Teams and round-robin assignment (T-404a, FR-3.4, ADR-050). Everyone who can read issues sees the teams (filters,
 * issue details); creating and changing them is admin only (`settings:manage`) and audited.
 */
export const STRATEGIES = ["manual", "round_robin"] as const;
const MembershipRef = z.string().regex(/^mem_[0-9A-HJKMNP-TV-Z]{26}$/);
const Name = z.string().trim().min(1).max(80).transform((s) => s.replace(/\s+/g, " "));
const MemberIds = z.array(MembershipRef).max(200).transform((ids) => [...new Set(ids)]);

export const TeamInput = z.object({ name: Name, assignment_strategy: z.enum(STRATEGIES).default("manual"), member_ids: MemberIds.default([]) }).strict();
export const TeamPatch = z.object({
  name: Name.optional(), assignment_strategy: z.enum(STRATEGIES).optional(), member_ids: MemberIds.optional(), archived: z.literal(true).optional(),
}).strict();

export interface TeamDto { id: string; name: string; assignment_strategy: (typeof STRATEGIES)[number]; member_ids: string[] }
type TeamRow = typeof schema.teams.$inferSelect;

async function audit(tx: Tx, ctx: MemberContext, action: string, targetId: string, metadata: Record<string, unknown>) {
  await tx.insert(schema.auditLog).values({ id: newId("auditLog"), workspaceId: ctx.workspaceId, actorType: ctx.actor.type, actorId: ctx.actor.id, action, targetType: "team", targetId, metadata });
}

const nameTaken = (name: string) => new AppError("conflict", `A team named "${name}" already exists`, [{ path: "name", issue: "exists" }]);

async function memberIdsOf(tx: Tx, teamIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>(teamIds.map((id) => [id, []]));
  if (!teamIds.length) return out;
  const rows = await tx.select({ teamId: schema.teamMembers.teamId, membershipId: schema.teamMembers.membershipId }).from(schema.teamMembers)
    .where(inArray(schema.teamMembers.teamId, teamIds)).orderBy(asc(schema.teamMembers.membershipId));
  for (const r of rows) out.get(r.teamId)!.push(r.membershipId);
  return out;
}

const toDto = (t: TeamRow, members: string[]): TeamDto => ({ id: t.id, name: t.name, assignment_strategy: t.assignmentStrategy, member_ids: members });

/** Team members must be active members whose role can be assigned issues (admins and agents). */
async function checkMembers(tx: Tx, ids: string[]) {
  if (!ids.length) return;
  const rows = await tx.select().from(schema.memberships).where(inArray(schema.memberships.id, ids));
  const bad = ids.filter((id) => { const m = rows.find((r) => r.id === id); return !m || m.status !== "active" || !can(m.role, "issues:write"); });
  if (bad.length) throw new AppError("validation_failed", "Invalid team members", [{ path: "member_ids", issue: `not active members who can be assigned issues: ${bad.join(", ")}` }]);
}

async function setMembers(tx: Tx, workspaceId: string, teamId: string, wanted: string[]): Promise<{ added: string[]; removed: string[] }> {
  const current = (await memberIdsOf(tx, [teamId])).get(teamId)!;
  const added = wanted.filter((id) => !current.includes(id));
  const removed = current.filter((id) => !wanted.includes(id));
  if (removed.length) await tx.delete(schema.teamMembers).where(and(eq(schema.teamMembers.teamId, teamId), inArray(schema.teamMembers.membershipId, removed)));
  if (added.length) await tx.insert(schema.teamMembers).values(added.map((membershipId) => ({ workspaceId, teamId, membershipId })));
  return { added, removed };
}

/**
 * Round-robin (ADR-050): called in the transaction that gave `issueId` its team, when the request did not choose an
 * assignee itself. Assigns the next eligible team member after the team's cursor and records it as the `system`
 * automation. Returns the membership id assigned, or null when the rule does not apply / nobody is eligible.
 */
export async function autoAssignByTeam(tx: Tx, workspaceId: string, issueId: string): Promise<string | null> {
  const [issue] = await tx.select().from(schema.issues).where(eq(schema.issues.id, issueId));
  if (!issue || !issue.teamId || issue.assigneeMembershipId || !isOpen(issue.statusCategory)) return null;
  const [team] = await tx.select().from(schema.teams).where(and(eq(schema.teams.id, issue.teamId), isNull(schema.teams.archivedAt))).for("no key update");
  // NO KEY UPDATE, not UPDATE: picks for one team still queue, but the issue's foreign key to the team (KEY SHARE,
  // already held by this and concurrent transactions that just set team_id) does not deadlock against it.
  if (!team || team.assignmentStrategy !== "round_robin") return null;
  const eligible = (await tx.select({ id: schema.memberships.id, role: schema.memberships.role }).from(schema.teamMembers)
    .innerJoin(schema.memberships, eq(schema.memberships.id, schema.teamMembers.membershipId))
    .where(and(eq(schema.teamMembers.teamId, team.id), eq(schema.memberships.status, "active")))
    .orderBy(asc(schema.memberships.id))).filter((m) => can(m.role, "issues:write"));
  if (!eligible.length) return null;
  const pick = (team.roundRobinCursor ? eligible.find((m) => m.id > team.roundRobinCursor!) : undefined) ?? eligible[0]!;
  await tx.update(schema.teams).set({ roundRobinCursor: pick.id }).where(eq(schema.teams.id, team.id));
  await tx.update(schema.issues).set({ assigneeMembershipId: pick.id, updatedAt: new Date(), version: sql`${schema.issues.version} + 1` }).where(eq(schema.issues.id, issue.id));
  await recordEvent(tx, workspaceId, issue.id, "issue.assigned", { type: "system", id: null }, { from: null, to: pick.id, automation: "round_robin", team_id: team.id });
  await tx.insert(schema.outbox).values({ workspaceId, type: "issue.updated", payload: { issue_id: issue.id, fields: ["assignee"] } });
  return pick.id;
}

export function createTeamsService(db: Db) {
  return {
    list: (ctx: MemberContext) => withWorkspace(db, ctx, async (tx) => {
      const rows = await tx.select().from(schema.teams).where(isNull(schema.teams.archivedAt)).orderBy(asc(sql`lower(${schema.teams.name})`), asc(schema.teams.id));
      const members = await memberIdsOf(tx, rows.map((r) => r.id));
      return { data: rows.map((r) => toDto(r, members.get(r.id)!)) };
    }),

    create: (ctx: MemberContext, input: z.infer<typeof TeamInput>) => withWorkspace(db, ctx, async (tx) => {
      await checkMembers(tx, input.member_ids);
      const id = newId("team");
      try {
        const [row] = await tx.insert(schema.teams).values({ id, workspaceId: ctx.workspaceId, name: input.name, assignmentStrategy: input.assignment_strategy }).returning();
        await setMembers(tx, ctx.workspaceId, id, input.member_ids);
        await audit(tx, ctx, "team.created", id, { name: input.name, assignment_strategy: input.assignment_strategy, member_ids: input.member_ids });
        return toDto(row!, (await memberIdsOf(tx, [id])).get(id)!);
      } catch (e) {
        if (isUniqueViolation(e, "teams_ws_name_uniq")) throw nameTaken(input.name);
        throw e;
      }
    }),

    update: (ctx: MemberContext, id: string, patch: z.infer<typeof TeamPatch>) => withWorkspace(db, ctx, async (tx) => {
      const [row] = await tx.select().from(schema.teams).where(and(eq(schema.teams.id, id), isNull(schema.teams.archivedAt))).for("update");
      if (!row) throw new AppError("not_found", "Team not found");
      if (patch.member_ids) await checkMembers(tx, patch.member_ids);
      const changes: Record<string, unknown> = {};
      const set: Partial<typeof schema.teams.$inferInsert> = {};
      if (patch.name !== undefined && patch.name !== row.name) { set.name = patch.name; changes.name = { from: row.name, to: patch.name }; }
      if (patch.assignment_strategy !== undefined && patch.assignment_strategy !== row.assignmentStrategy) {
        set.assignmentStrategy = patch.assignment_strategy; changes.assignment_strategy = { from: row.assignmentStrategy, to: patch.assignment_strategy };
      }
      if (patch.archived) set.archivedAt = new Date();
      try {
        if (Object.keys(set).length) await tx.update(schema.teams).set(set).where(eq(schema.teams.id, id));
      } catch (e) {
        if (isUniqueViolation(e, "teams_ws_name_uniq")) throw nameTaken(patch.name ?? row.name);
        throw e;
      }
      if (patch.member_ids) {
        const diff = await setMembers(tx, ctx.workspaceId, id, patch.member_ids);
        if (diff.added.length || diff.removed.length) changes.members = diff;
      }
      if (patch.archived) await audit(tx, ctx, "team.archived", id, { name: row.name, ...changes });
      else if (Object.keys(changes).length) await audit(tx, ctx, "team.updated", id, { name: set.name ?? row.name, changes });
      const [fresh] = await tx.select().from(schema.teams).where(eq(schema.teams.id, id));
      return toDto(fresh!, (await memberIdsOf(tx, [id])).get(id)!);
    }),
  };
}
