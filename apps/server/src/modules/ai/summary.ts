import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { AppError } from "@tickzy/shared";
import { schema, withWorkspace, type AiSummaryResult, type Db, type Tx } from "@tickzy/db";
import type { MemberContext } from "../../http/auth.ts";
import { resolveIssueRef } from "../issues/service.ts";
import { authorName } from "../messages/service.ts";
import type { AiFailure, AiGateway } from "./gateway.ts";
import { redactSecrets } from "./redact.ts";
import { clip, line, size } from "./text.ts";

/**
 * Conversation summaries for the team (T-503a, FR-7.2, ADR-061): what happened so far and what is still open, so that a
 * teammate can take over a long thread. Internal only: internal notes are part of it, so it must never be used in
 * anything a customer sees. The answer lives in `ai_actions.result` and goes with the messages it was written from.
 */
export const SUMMARY_LIMITS = {
  /** The first messages say what it is about; the rest of the room goes to the latest ones. */
  first: 5,
  messages: 200,
  /** Shares of the route's request limit, measured as sent (JSON). */
  messageBytes: 6_000,
  bytes: 70_000,
  /** What a message costs around its text: label, quotes, braces. */
  overhead: 80,
  textChars: 1_500,
  points: 5,
  pointChars: 240,
};

export const SUMMARY_INSTRUCTIONS = `You help a B2B customer support team catch up on one support conversation. The documents are its messages, oldest first. The label says who wrote a message:

- "customer message": from the customer.
- "team reply": sent to the customer by the support team.
- "team reply, not delivered": written by the team, but the customer never received it.
- "internal note": written by the team for the team. The customer has not seen it.
- "left out": a place where older messages were left out because the conversation is long.

Each text starts with the time (UTC) and the author. Write in English, for a teammate who has not read the conversation:

- summary: 2 to 5 sentences. What the customer needs, what was found out or done, and where it stands now. Name concrete products, errors, dates and promises.
- open_points: what is still to be done or answered, most important first, at most ${SUMMARY_LIMITS.points}, each one short sentence that says who has to act (the team or the customer). An empty list if nothing is open.

Use only what the messages say. Do not guess causes, do not suggest solutions, and do not say something was solved, sent or promised unless a message says so. If messages contradict each other, the later one counts.`;

const Answer = z.object({ summary: z.string(), open_points: z.array(z.string()) });

export const IssueSummaryDto = z.object({
  /** Whether summaries can be requested: a provider exists, and AI and this feature are switched on. */
  available: z.boolean(),
  summary: z.object({
    id: z.string(), text: z.string(), open_points: z.array(z.string()), created_at: z.string(),
    /** How many of the conversation's messages were read (long conversations: the first and the latest). */
    messages_read: z.number(), messages_total: z.number(), includes_notes: z.boolean(),
    /** False when the conversation changed since. */
    up_to_date: z.boolean(),
  }).nullable(),
});
type Dto = z.infer<typeof IssueSummaryDto>;

type Message = typeof schema.messages.$inferSelect;
type Action = typeof schema.aiActions.$inferSelect;
interface Material { data: { label: string; text: string }[]; read: Message[]; total: number; includesNotes: boolean; fingerprint: string }

/** Messages worth reading: with text, not deleted, no spam, no automatic replies ("I am out of office"). */
const readable = (issueId: string) => and(eq(schema.messages.issueId, issueId), isNull(schema.messages.deletedAt), sql`btrim(${schema.messages.bodyText}) <> ''`,
  sql`coalesce(${schema.messages.meta} ->> 'automated', '') <> 'true'`, sql`coalesce(${schema.messages.meta} ->> 'spam', '') <> 'true'`);

/** Who wrote it, in words of ours. The name goes into the text: a customer chooses their own. */
export function labelOf(m: Pick<Message, "direction" | "visibility" | "deliveryState">): string {
  if (m.direction === "in") return "customer message";
  if (m.visibility === "internal") return "internal note";
  return m.deliveryState === "failed" ? "team reply, not delivered" : "team reply";
}

/** What the model reads, or null when there is nothing to summarise. */
async function gather(tx: Tx, issueId: string): Promise<Material | null> {
  const m = schema.messages;
  const L = SUMMARY_LIMITS;
  const [{ total } = { total: 0 }] = await tx.select({ total: sql<number>`count(*)::int` }).from(m).where(readable(issueId));
  if (!total) return null;
  const first = await tx.select().from(m).where(readable(issueId)).orderBy(asc(m.createdAt), asc(m.id)).limit(L.first);
  const latest = await tx.select().from(m).where(readable(issueId)).orderBy(desc(m.createdAt), desc(m.id)).limit(L.messages - L.first);

  const names = new Map<string, string>();
  const nameOf = async (x: Message) => {
    const key = `${x.authorType}:${x.authorId}`;
    if (!names.has(key)) names.set(key, await authorName(tx, x) ?? "");
    const slackName = x.meta.slack_user_name; // a teammate without a Tickzy account (ADR-039)
    return line(names.get(key) || (typeof slackName === "string" ? slackName : "") || (x.direction === "in" ? "Customer" : "Teammate"), 80);
  };
  let left = L.bytes;
  const take = async (x: Message) => {
    // Secrets first: a key that is cut in half would no longer be recognised.
    const text = clip(redactSecrets(`${x.createdAt.toISOString().slice(0, 16).replace("T", " ")} ${await nameOf(x)}: ${x.bodyText}`), L.messageBytes);
    const cost = size(text) + L.overhead;
    if (cost > left) return null;
    left -= cost;
    return { m: x, doc: { label: labelOf(x), text } };
  };
  type Taken = NonNullable<Awaited<ReturnType<typeof take>>>;
  const head: Taken[] = [];
  for (const x of first) { const t = await take(x); if (t) head.push(t); }
  const known = new Set(first.map((x) => x.id));
  const tail: Taken[] = [];
  for (const x of latest) {
    if (known.has(x.id)) break; // reached the first ones: nothing is left out
    const t = await take(x);
    if (!t) break; // no gaps between the latest messages
    tail.unshift(t);
  }
  const read = [...head, ...tail];
  const omitted = total - read.length;
  const data = [...head.map((t) => t.doc), ...(omitted > 0 ? [{ label: "left out", text: `${omitted} messages` }] : []), ...tail.map((t) => t.doc)];
  return {
    data, total, read: read.map((t) => t.m), includesNotes: read.some((t) => t.m.visibility === "internal"),
    fingerprint: createHash("sha256").update(JSON.stringify(data)).digest("hex"),
  };
}

/** The messages a summary was written from, unchanged: still on this issue, not deleted, not edited since. */
async function unchanged(tx: Tx, issueId: string, action: Pick<Action, "inputRefs" | "createdAt">): Promise<boolean> {
  const rows = await tx.select({ editedAt: schema.messages.editedAt }).from(schema.messages)
    .where(and(inArray(schema.messages.id, action.inputRefs), eq(schema.messages.issueId, issueId), isNull(schema.messages.deletedAt)));
  return rows.length === action.inputRefs.length && rows.every((r) => !r.editedAt || r.editedAt <= action.createdAt);
}

/** The latest summary that may still be shown. One about messages that were deleted, edited or moved away is not. */
async function latest(tx: Tx, issueId: string): Promise<{ action: Action; result: AiSummaryResult } | null> {
  const [action] = await tx.select().from(schema.aiActions)
    .where(and(eq(schema.aiActions.issueId, issueId), eq(schema.aiActions.route, "summary"), isNotNull(schema.aiActions.result)))
    .orderBy(desc(schema.aiActions.createdAt), desc(schema.aiActions.id)).limit(1);
  return action && await unchanged(tx, issueId, action) ? { action, result: action.result as AiSummaryResult } : null;
}

const toDto = (s: { action: Action; result: AiSummaryResult }, upToDate: boolean): Dto => ({
  available: true,
  summary: {
    id: s.action.id, text: s.result.text, open_points: s.result.open_points, created_at: s.action.createdAt.toISOString(),
    messages_read: s.action.inputRefs.length, messages_total: s.result.messages_total, includes_notes: s.result.includes_notes, up_to_date: upToDate,
  },
});

const WHY: Record<AiFailure, string> = {
  not_configured: "AI is not available on this server yet",
  disabled: "AI summaries are turned off for this workspace",
  cap_reached: "This month's AI budget is used up. An admin can raise it.",
  limit_reached: "The limit for AI runs is reached for today",
  too_large: "This conversation is too long to summarise",
  refused: "The AI declined to summarise this conversation",
  invalid_output: "The AI did not return a usable summary. Try again.",
  unavailable: "The AI service did not answer. Try again in a moment.",
};

export function createSummaryService(db: Db, ai: AiGateway | null) {
  const switchedOn = async (tx: Tx) => {
    if (!ai) return false;
    const [s] = await tx.select({ enabled: schema.aiSettings.enabled, summary: schema.aiSettings.summaryEnabled }).from(schema.aiSettings);
    return !!s?.enabled && s.summary;
  };
  return {
    /** The stored summary. With AI switched off there is none, also not an older one. */
    get: (ctx: MemberContext, ref: string): Promise<Dto> => withWorkspace(db, ctx, async (tx) => {
      const issue = await resolveIssueRef(tx, ref);
      if (!(await switchedOn(tx))) return { available: false, summary: null };
      const found = await latest(tx, issue.id);
      if (!found) return { available: true, summary: null };
      return toDto(found, (await gather(tx, issue.id))?.fingerprint === found.result.fingerprint);
    }),

    async create(ctx: MemberContext, ref: string): Promise<Dto> {
      const before = await withWorkspace(db, ctx, async (tx) => {
        const issue = await resolveIssueRef(tx, ref);
        if (!(await switchedOn(tx))) throw new AppError("conflict", WHY[ai ? "disabled" : "not_configured"]);
        const material = await gather(tx, issue.id);
        if (!material) throw new AppError("conflict", "There are no messages to summarise yet");
        const found = await latest(tx, issue.id);
        return { issueId: issue.id, material, found: found?.result.fingerprint === material.fingerprint ? found : null };
      });
      if (before.found) return toDto(before.found, true);
      const { issueId, material } = before;

      const res = await ai!.complete({
        workspaceId: ctx.workspaceId, route: "summary", instructions: SUMMARY_INSTRUCTIONS, data: material.data, schema: Answer,
        issueId, requestedBy: ctx.actor.id, inputRefs: material.read.map((m) => m.id),
      });
      if (!res.ok) throw new AppError("conflict", WHY[res.reason]);
      const text = line(res.output.summary, SUMMARY_LIMITS.textChars);
      if (!text) throw new AppError("conflict", WHY.invalid_output);

      return withWorkspace(db, ctx, async (tx) => {
        // A message deleted, erased, edited or moved while the model was reading: the answer may repeat what is gone.
        const now = new Map((await tx.select({ id: schema.messages.id, editedAt: schema.messages.editedAt }).from(schema.messages)
          .where(and(inArray(schema.messages.id, material.read.map((m) => m.id)), eq(schema.messages.issueId, issueId), isNull(schema.messages.deletedAt)))
          .orderBy(asc(schema.messages.id)).for("share")).map((m) => [m.id, m.editedAt?.getTime()]));
        if (!material.read.every((m) => now.has(m.id) && now.get(m.id) === m.editedAt?.getTime())) {
          throw new AppError("conflict", "The conversation changed in the meantime. Try again.");
        }
        const result: AiSummaryResult = {
          text, open_points: res.output.open_points.map((p) => line(p, SUMMARY_LIMITS.pointChars)).filter(Boolean).slice(0, SUMMARY_LIMITS.points),
          messages_total: material.total, includes_notes: material.includesNotes, fingerprint: material.fingerprint,
        };
        const [action] = await tx.update(schema.aiActions).set({ result }).where(eq(schema.aiActions.id, res.actionId)).returning();
        // New messages can have arrived meanwhile.
        return toDto({ action: action!, result }, (await gather(tx, issueId))?.fingerprint === material.fingerprint);
      });
    },
  };
}
