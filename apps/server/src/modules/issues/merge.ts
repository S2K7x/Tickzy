import { asc, eq, inArray } from "drizzle-orm";
import { AppError, isOpen, type StatusCategory } from "@tickzy/shared";
import { schema, type Tx } from "@tickzy/db";
import { changeStatus, issueKey, recordEvent, type EventActor, type Issue } from "./domain.ts";
import { mergeSla, rematchSla } from "../sla/engine.ts";

/**
 * Merging issues (T-305b-2c-2, FR-3.6, ADR-055): the conversations of one issue continue on another, the merged issue is
 * closed and points there. Nothing owed is dropped: an unanswered customer keeps the issue our turn and keeps their SLA
 * clock.
 */

/** The kept issue's new status, if the merged one changes it: somebody there still waits for the team. */
export function turnAfterMerge(kept: StatusCategory, merged: StatusCategory): StatusCategory | null {
  return kept === "waiting_on_customer" && (merged === "triage" || merged === "waiting_on_us") ? "waiting_on_us" : null;
}

const later = (a: Date | null, b: Date | null) => (!a || (b && b > a) ? b : a);

export async function mergeIssues(tx: Tx, workspaceId: string, actor: EventActor, keptId: string, mergedId: string, prefix: string): Promise<{ issue: Issue; merged: Issue }> {
  if (keptId === mergedId) throw new AppError("validation_failed", "An issue cannot be merged into itself", [{ path: "issue", issue: "same issue" }]);
  // Lock order messages → issues (by id), as split and ingestion take them: a message arriving now either lands before
  // the merge and moves with it, or waits and lands on the kept issue (lockCurrentIssue).
  await tx.select({ id: schema.messages.id }).from(schema.messages).where(eq(schema.messages.issueId, mergedId)).orderBy(asc(schema.messages.id)).for("update");
  const locked = await tx.select().from(schema.issues).where(inArray(schema.issues.id, [keptId, mergedId])).orderBy(asc(schema.issues.id)).for("update");
  const kept = locked.find((i) => i.id === keptId);
  const merged = locked.find((i) => i.id === mergedId);
  if (!kept || !merged) throw new AppError("not_found", "Issue not found");
  const [keptKey, mergedKey] = [issueKey(prefix, kept.number), issueKey(prefix, merged.number)];
  if (!isOpen(kept.statusCategory)) throw new AppError("conflict", `${keptKey} is ${kept.statusCategory}. Only an open issue can take over another one.`);
  if (!isOpen(merged.statusCategory) && merged.statusCategory !== "resolved") throw new AppError("conflict", `${mergedKey} is ${merged.statusCategory} and cannot be merged.`);
  if (kept.accountId && merged.accountId && kept.accountId !== merged.accountId) throw new AppError("conflict", `${keptKey} and ${mergedKey} belong to different accounts and cannot be merged.`);
  const now = new Date();

  // 1. The conversations continue on the kept issue.
  const moved = await tx.update(schema.messages).set({ issueId: keptId }).where(eq(schema.messages.issueId, mergedId)).returning({ id: schema.messages.id });
  const takesAccount = !kept.accountId && !!merged.accountId;
  const [updated] = await tx.update(schema.issues).set({
    lastCustomerMessageAt: later(kept.lastCustomerMessageAt, merged.lastCustomerMessageAt), lastTeamMessageAt: later(kept.lastTeamMessageAt, merged.lastTeamMessageAt),
    accountId: kept.accountId ?? merged.accountId, requesterContactId: kept.requesterContactId ?? merged.requesterContactId, updatedAt: now, version: kept.version + 1,
  }).where(eq(schema.issues.id, keptId)).returning();
  await recordEvent(tx, workspaceId, keptId, "issue.merged_from", actor, { issue_id: mergedId, key: mergedKey, messages: moved.length });
  if (takesAccount) {
    await recordEvent(tx, workspaceId, keptId, "issue.updated", actor, { changes: { account_id: { from: null, to: merged.accountId } } });
    await rematchSla(tx, workspaceId, updated!, now);
  }

  // 2. Whose turn it is, then the SLA clocks that are still owed.
  const turn = turnAfterMerge(kept.statusCategory, merged.statusCategory);
  if (turn) await changeStatus(tx, workspaceId, { type: "system", id: null }, keptId, { category: turn }, { now, automation: "merge" });
  const [after] = await tx.select().from(schema.issues).where(eq(schema.issues.id, keptId));
  await mergeSla(tx, workspaceId, kept, merged, after!, now);

  // 3. The merged issue is closed and says where it went; open screens refresh.
  await changeStatus(tx, workspaceId, actor, mergedId, { category: "closed" }, { now, automation: "merge" });
  await tx.update(schema.issues).set({ mergedIntoIssueId: keptId }).where(eq(schema.issues.id, mergedId));
  await recordEvent(tx, workspaceId, mergedId, "issue.merged_into", actor, { issue_id: keptId, key: keptKey, messages: moved.length });
  await tx.insert(schema.outbox).values({ workspaceId, type: "issue.updated", payload: { issue_id: keptId, fields: ["messages"] } });
  const rows = await tx.select().from(schema.issues).where(inArray(schema.issues.id, [keptId, mergedId]));
  return { issue: rows.find((r) => r.id === keptId)!, merged: rows.find((r) => r.id === mergedId)! };
}
