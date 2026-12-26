import { and, asc, count, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { isOpen, PRIORITIES, type Priority } from "@tickzy/shared";
import { schema, withWorkspace, type AiTriageResult, type Db, type Tx } from "@tickzy/db";
import { applyIssueUpdate, type UpdateInput } from "../issues/service.ts";
import type { AiFailure, AiGateway } from "./gateway.ts";
import { redactSecrets } from "./redact.ts";

/**
 * AI triage of a new customer issue (T-502a, FR-7.1, ADR-060): title, priority, labels and product area from the
 * customer's first messages. The model only chooses; the code decides what may be applied: never over something a
 * person set, only labels an admin released for AI, only product areas the workspace already uses.
 */
export const TRIAGE_DELAY_MS = 30_000;
export const MAX_TRIAGE_LABELS = 2;
const MAX_MESSAGES = 10;
const MAX_CHOICES = 50;
/** Shares of the route's request limit, measured as sent (JSON). */
const BYTES = { messages: 12_000, label: 400, labels: 8_000, areas: 3_000 };
const NONE = "none";

export const TRIAGE_INSTRUCTIONS = `You sort incoming requests for a B2B customer support team. The documents labelled "customer message" are the first messages of one request, oldest first. Answer with:

- title: what the customer needs, in at most 80 characters, in the language the customer writes in. Name the concrete product, feature or error. No names of people, no greeting, no quotation marks, no full stop at the end. If the messages do not say yet what it is about (for example only a greeting), answer an empty text.
- priority, judged by the effect the customer describes, not by how strongly they ask for speed:
  - urgent: production is down, data is lost or exposed, or many users cannot work at all, and there is no workaround.
  - high: an important function is broken or a deadline is at risk for the customer, with only a poor workaround.
  - normal: a question, a limited problem, or a problem with a reasonable workaround. Use this when you are not sure.
  - low: feedback, a cosmetic flaw, a wish, or nothing the customer is waiting for.
- reason: one short sentence in English on why this priority.
- labels: the ids of at most ${MAX_TRIAGE_LABELS} entries of "available labels" that clearly fit. If none clearly fits, answer an empty list.
- product_area: the id of the entry of "available product areas" the request is about, or "${NONE}" if none clearly fits.`;

type Message = typeof schema.messages.$inferSelect;
type Issue = typeof schema.issues.$inferSelect;
interface Choice { key: string; value: string; text: string }
interface Material { messageIds: string[]; data: { label: string; text: string }[]; labels: Choice[]; areas: Choice[]; untrusted: boolean }

export type TriageOutcome =
  | { status: "applied"; fields: string[] }
  /** Nothing was (or may be) done; `retry` = worth another attempt later. */
  | { status: "skipped"; reason: AiFailure | "not_applicable" | "already_done" | "changed"; retry: boolean };
const skipped = (reason: Extract<TriageOutcome, { status: "skipped" }>["reason"], retry = false): TriageOutcome => ({ status: "skipped", reason, retry });

/** Cuts a text to a size in bytes as sent (JSON-escaped). */
export function clip(text: string, maxBytes: number): string {
  let used = 0;
  let out = "";
  for (const ch of text.slice(0, maxBytes)) {
    used += Buffer.byteLength(JSON.stringify(ch)) - 2;
    if (used > maxBytes) return `${out}…`;
    out += ch;
  }
  return text.length > maxBytes ? `${out}…` : out;
}
const size = (text: string) => Buffer.byteLength(JSON.stringify(text)) - 2;

/** Choices the model picks by a short key; entries that no longer fit are left out. */
function choices(prefix: string, items: { value: string; text: string }[], maxBytes: number): Choice[] {
  const out: Choice[] = [];
  let used = 0;
  for (const item of items) {
    const c = { key: `${prefix}${out.length + 1}`, ...item };
    used += size(`${c.key}: ${c.text}\n`);
    if (used > maxBytes) break;
    out.push(c);
  }
  return out;
}
const listing = (cs: Choice[]) => (cs.length ? cs.map((c) => `${c.key}: ${c.text}`).join("\n") : "(none)");

/** The customer said this, a person wrote it, and it is not junk. */
const readable = (m: Message) => m.meta.automated !== true && m.meta.spam !== true && m.bodyText.trim() !== "";
/** Nobody vouches for this sender: an email that failed authentication, or an anonymous chat visitor. */
export const isUntrusted = (m: Pick<Message, "source" | "meta">) =>
  (m.source === "email" && m.meta.sender_verified !== true) || (m.source === "widget" && m.meta.identity_verified !== true);

/** What triage reads, or null when there is nothing to triage. */
async function gather(tx: Tx, issue: Issue): Promise<Material | null> {
  if (!isOpen(issue.statusCategory)) return null;
  // Only the issue's own channel: a title must not carry words of another channel that a merge brought in (erasure, ADR-044).
  const rows = await tx.select().from(schema.messages).where(and(eq(schema.messages.issueId, issue.id), eq(schema.messages.direction, "in"),
    eq(schema.messages.source, issue.channelKind), isNull(schema.messages.deletedAt))).orderBy(asc(schema.messages.createdAt), asc(schema.messages.id)).limit(MAX_MESSAGES);
  const messages = rows.filter(readable);
  if (!messages.length) return null;

  const data: Material["data"] = [];
  const messageIds: string[] = [];
  const subject = messages[0]!.meta.subject;
  if (typeof subject === "string" && subject.trim()) data.push({ label: "customer message (email subject)", text: clip(redactSecrets(subject), 1_000) });
  let left = BYTES.messages;
  for (const m of messages) {
    if (left < 200) break;
    // Secrets first: a key that is cut in half would no longer be recognised.
    const text = clip(redactSecrets(m.bodyText), left);
    left -= size(text);
    data.push({ label: "customer message", text });
    messageIds.push(m.id);
  }

  const labels = await tx.select().from(schema.labels).where(and(eq(schema.labels.aiEnabled, true), isNull(schema.labels.archivedAt)))
    .orderBy(asc(sql`lower(${schema.labels.name})`), asc(schema.labels.id)).limit(MAX_CHOICES);
  const labelChoices = choices("L", labels.map((l) => ({ value: l.id, text: clip(l.description ? `${l.name} (${l.description.replace(/\s+/g, " ")})` : l.name, BYTES.label) })), BYTES.labels);
  const areas = await tx.select({ area: schema.issues.productArea, n: count() }).from(schema.issues).where(isNotNull(schema.issues.productArea))
    .groupBy(schema.issues.productArea).orderBy(desc(count()), asc(schema.issues.productArea)).limit(MAX_CHOICES);
  const areaChoices = choices("A", areas.map((a) => ({ value: a.area!, text: a.area! })), BYTES.areas);
  data.push({ label: "available labels", text: listing(labelChoices) }, { label: "available product areas", text: listing(areaChoices) });
  return { messageIds, data, labels: labelChoices, areas: areaChoices, untrusted: messages.some(isUntrusted) };
}

/** Shape of the answer. Lengths and counts are cut in code rather than failing (and paying for) the whole answer. */
const answerShape = (m: Pick<Material, "labels" | "areas">) => z.object({
  title: z.string(),
  priority: z.enum(["normal", ...PRIORITIES.filter((p) => p !== "normal")] as [Priority, ...Priority[]]),
  reason: z.string(),
  labels: z.array(z.enum([NONE, ...m.labels.map((l) => l.key)])),
  product_area: z.enum([NONE, ...m.areas.map((a) => a.key)]),
});

/** One line without control characters, cut at a length. */
// eslint-disable-next-line no-control-regex -- removing control characters is the point
const line = (text: string, max: number) => [...text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim()].slice(0, max).join("").trim();

/** Which fields triage may still set: those no person has decided (FR-7.1: the AI never overrides a human). */
async function openFields(tx: Tx, issue: Issue): Promise<{ title: boolean; priority: boolean; labels: boolean; productArea: boolean }> {
  const events = await tx.select({ type: schema.issueEvents.type, actor: schema.issueEvents.actorType, data: schema.issueEvents.data }).from(schema.issueEvents)
    .where(and(eq(schema.issueEvents.issueId, issue.id), inArray(schema.issueEvents.type, ["issue.created", "issue.updated", "issue.labels_changed"])));
  const decided = (field: string) => events.some((e) => e.type === "issue.updated" && field in ((e.data as { changes?: object }).changes ?? {}));
  // An issue a teammate opened (a split, ADR-054) has the title and priority they gave it.
  const byCustomer = events.some((e) => e.type === "issue.created" && e.actor === "contact");
  const [hasLabel] = await tx.select({ id: schema.issueLabels.labelId }).from(schema.issueLabels).where(eq(schema.issueLabels.issueId, issue.id)).limit(1);
  return {
    title: byCustomer && !decided("title"),
    priority: byCustomer && !decided("priority"),
    labels: !hasLabel && !events.some((e) => e.type === "issue.labels_changed"),
    productArea: issue.productArea === null && !decided("product_area"),
  };
}

export async function runTriage(deps: { db: Db; ai: AiGateway }, job: { workspaceId: string; issueId: string }): Promise<TriageOutcome> {
  const ctx = { workspaceId: job.workspaceId };
  const before = await withWorkspace(deps.db, ctx, async (tx) => {
    // The queue can deliver twice: one stored answer per issue is enough.
    const [done] = await tx.select({ id: schema.aiActions.id }).from(schema.aiActions)
      .where(and(eq(schema.aiActions.issueId, job.issueId), eq(schema.aiActions.route, "triage"), isNotNull(schema.aiActions.result))).limit(1);
    if (done) return "already_done" as const;
    const [issue] = await tx.select().from(schema.issues).where(eq(schema.issues.id, job.issueId));
    return issue ? gather(tx, issue) : null;
  });
  if (before === "already_done") return skipped("already_done");
  if (!before) return skipped("not_applicable");

  const res = await deps.ai.complete({
    workspaceId: job.workspaceId, route: "triage", instructions: TRIAGE_INSTRUCTIONS, data: before.data, schema: answerShape(before),
    issueId: job.issueId, inputRefs: before.messageIds, untrustedSender: before.untrusted,
  });
  if (!res.ok) return skipped(res.reason, res.retryable);
  const answer = res.output;

  return withWorkspace(deps.db, ctx, async (tx) => {
    // Messages before issue, as ingestion, split and merge lock them. If one was deleted, erased or moved meanwhile, the
    // answer is about something that is no longer here: drop it and look again.
    const still = await tx.select({ id: schema.messages.id }).from(schema.messages)
      .where(and(inArray(schema.messages.id, before.messageIds), eq(schema.messages.issueId, job.issueId), isNull(schema.messages.deletedAt)))
      .orderBy(asc(schema.messages.id)).for("share");
    const [issue] = await tx.select().from(schema.issues).where(eq(schema.issues.id, job.issueId)).for("update");
    if (!issue || still.length !== before.messageIds.length) return skipped("changed", true);

    const wantedLabels = [...new Set(answer.labels)].flatMap((k) => before.labels.find((l) => l.key === k)?.value ?? []).slice(0, MAX_TRIAGE_LABELS);
    // Released and active still? An admin may have changed it while the model was thinking.
    const labels = wantedLabels.length ? (await tx.select({ id: schema.labels.id }).from(schema.labels)
      .where(and(inArray(schema.labels.id, wantedLabels), eq(schema.labels.aiEnabled, true), isNull(schema.labels.archivedAt)))).map((l) => l.id) : [];
    const title = line(answer.title, 120) || null;
    const productArea = before.areas.find((a) => a.key === answer.product_area)?.value ?? null;

    const update: UpdateInput = {};
    if (isOpen(issue.statusCategory)) {
      const open = await openFields(tx, issue);
      if (open.title && title && title !== issue.title && !(await hasOwnSubject(tx, issue, before.messageIds[0]!))) update.title = title;
      if (open.priority && answer.priority !== issue.priority) update.priority = answer.priority;
      if (open.labels && labels.length) update.add_labels = labels;
      if (open.productArea && productArea) update.product_area = productArea;
    }
    const fields = Object.keys(update).map((k) => (k === "add_labels" ? "labels" : k));
    if (fields.length) await applyIssueUpdate(tx, { workspaceId: job.workspaceId, actor: { type: "ai", id: res.actionId } }, issue.id, update);
    const result: AiTriageResult = { title, priority: answer.priority, reason: line(answer.reason, 300), labels, product_area: productArea, applied: fields };
    await tx.update(schema.aiActions).set({ result }).where(eq(schema.aiActions.id, res.actionId));
    return { status: "applied" as const, fields };
  });
}

/** Customers recognise an email by its subject, so an issue titled with it keeps it. */
async function hasOwnSubject(tx: Tx, issue: Issue, firstMessageId: string): Promise<boolean> {
  const [first] = await tx.select({ meta: schema.messages.meta }).from(schema.messages).where(eq(schema.messages.id, firstMessageId));
  const subject = first?.meta.subject;
  return typeof subject === "string" && subject.trim() !== "" && subject.trim().slice(0, 300) === issue.title;
}
