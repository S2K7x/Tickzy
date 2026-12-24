import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { PRIORITIES, STATUS_CATEGORIES } from "@tickzy/shared";
import { CHANNEL_KINDS, type Db } from "@tickzy/db";
import { requireMember, WorkspaceHeader } from "../../http/auth.ts";
import { createIssuesService, type IssuesServiceOptions, SORTS } from "./service.ts";

const Ref = z.object({ ref: z.string().max(64) });
const Id64 = z.string().max(64);
/** Comma-separated list of enum values in a query string (`status=triage,waiting_on_us`). */
export const csv = <T extends readonly [string, ...string[]]>(values: T) =>
  z.string().max(500).transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean)).pipe(z.array(z.enum(values)).max(values.length));

export const IssueSchema = z.object({
  id: z.string(), key: z.string(), number: z.number(), title: z.string(),
  status: z.object({ category: z.enum(STATUS_CATEGORIES), id: z.string(), name: z.string() }),
  priority: z.enum(PRIORITIES),
  assignee: z.object({ membership_id: z.string(), user_id: z.string(), name: z.string(), email: z.string() }).nullable(),
  team_id: z.string().nullable(),
  account: z.object({ id: z.string(), name: z.string(), tier: z.string().nullable() }).nullable(),
  requester: z.object({ id: z.string(), name: z.string() }).nullable(),
  channel: z.enum(CHANNEL_KINDS), product_area: z.string().nullable(),
  labels: z.array(z.object({ id: z.string(), name: z.string(), color: z.string() })),
  fields: z.record(z.string(), z.unknown()), sla: z.array(z.object({
    metric: z.enum(["first_response", "next_response", "follow_up", "resolution"]), state: z.enum(["running", "paused", "achieved", "breached", "canceled"]),
    due_at: z.string().nullable(), warn_at: z.string().nullable(), warned: z.boolean(), started_at: z.string(), finished_at: z.string().nullable(), target_minutes: z.number().int(), consumed_ms: z.number().int(),
  })),
  first_response_at: z.string().nullable(), resolved_at: z.string().nullable(),
  created_at: z.string(), updated_at: z.string(), version: z.number(),
  /** The issue this one was merged into (ADR-055). */
  merged_into: z.object({ id: z.string(), key: z.string() }).nullable(),
});
const Writable = {
  title: z.string().trim().min(1).max(300),
  priority: z.enum(PRIORITIES).optional(),
  assignee_membership_id: Id64.nullable().optional(),
  team_id: Id64.nullable().optional(),
  account_id: Id64.nullable().optional(),
  requester_contact_id: Id64.nullable().optional(),
  product_area: z.string().trim().min(1).max(80).nullable().optional(),
  labels: z.array(Id64).max(20).optional(),
  custom: z.record(z.string().max(40), z.unknown()).optional(),
};
const TimelineItem = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("message"), id: z.string(), created_at: z.string(), message: z.object({
    id: z.string(), conversation_id: z.string(), visibility: z.enum(["public", "internal"]), direction: z.enum(["in", "out"]), author: z.object({ type: z.string(), id: z.string().nullable(), name: z.string().nullable() }),
    body: z.object({ text: z.string(), ast: z.unknown() }), source: z.string(), delivery_state: z.string().nullable(), edited_at: z.string().nullable(),
    /** Channel facts (email: subject, sender_verified, automated_reason, spam, thread_unverified, attachments). */
    meta: z.record(z.string(), z.unknown()),
    /** Files of the message (ADR-036). Links are short-lived and present only when the file is safe to serve. */
    attachments: z.array(z.object({
      id: z.string(), name: z.string(), size: z.number(), declared_type: z.string(), inline: z.boolean(), content_id: z.string().nullable(),
      state: z.enum(["importing", "pending", "clean", "infected", "error", "unscanned", "not_stored"]), detail: z.string().nullable(),
      download_url: z.string().nullable(), inline_url: z.string().nullable(),
    })),
  }) }),
  z.object({ kind: z.literal("event"), id: z.string(), created_at: z.string(), event: z.object({ type: z.string(), actor: z.object({ type: z.string(), id: z.string().nullable() }), data: z.record(z.string(), z.unknown()) }) }),
]);

/** Issues API (T-204, api-spec §1). Read: issues:read; write: issues:write. */
export function issueRoutes(db: Db, opts: IssuesServiceOptions = {}) {
  const service = createIssuesService(db, opts);
  return async function routes(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>();

    r.get("/v1/issues", {
      schema: {
        tags: ["issues"], summary: "List issues with filters, sort and keyset pagination", headers: WorkspaceHeader,
        querystring: z.object({
          status: csv(STATUS_CATEGORIES).optional(), status_id: Id64.optional(),
          assignee: z.string().max(64).optional().describe("membership id, `me` or `none`"), team: Id64.optional(), account: Id64.optional(),
          priority: csv(PRIORITIES).optional(), channel: csv(CHANNEL_KINDS).optional(), label: Id64.optional(),
          q: z.string().max(200).optional().describe("title text or an issue key such as ACME-12"),
          sla: z.enum(["breaching"]).optional().describe("`breaching`: open issues with an SLA target at risk or an outstanding breach"),
          sort: z.enum(SORTS).optional().describe("`sla`: the running SLA target due first comes first"), cursor: z.string().max(500).optional(), limit: z.coerce.number().int().min(1).max(100).optional(),
        }),
        response: { 200: z.object({ data: z.array(IssueSchema), next_cursor: z.string().nullable() }) },
      },
    }, async (req) => service.list(await requireMember(db, req, "issues:read"), req.query));

    r.get("/v1/issues/stats", {
      schema: {
        tags: ["issues"], summary: "Counts per view, KPIs and 14-day daily series (UTC) for dashboards and inbox tabs", headers: WorkspaceHeader,
        response: { 200: z.object({
          counts: z.object({ open: z.number(), waiting_on_us: z.number(), waiting_on_customer: z.number(), mine: z.number().nullable(), unassigned: z.number(), breaching: z.number(), done: z.number() }),
          kpis: z.object({
            new_today: z.number(), new_yesterday: z.number(), waiting_on_us: z.number(), avg_wait_seconds: z.number().nullable(),
            waiting_on_customer: z.number(), resolved_7d: z.number(), resolved_prev_7d: z.number(), median_first_response_seconds_7d: z.number().nullable(),
          }),
          series: z.array(z.object({ day: z.string(), created: z.number(), resolved: z.number(), first_responses: z.number(), customer_messages: z.number(), team_replies: z.number() })),
        }) },
      },
    }, async (req) => service.stats(await requireMember(db, req, "issues:read")));

    r.post("/v1/issues", {
      schema: {
        tags: ["issues"], summary: "Create an issue (starts in Triage unless `category` is given)", headers: WorkspaceHeader,
        body: z.object({ ...Writable, category: z.enum(STATUS_CATEGORIES).optional() }), response: { 201: IssueSchema },
      },
    }, async (req, reply) => reply.code(201).send(await service.create(await requireMember(db, req, "issues:write"), req.body)));

    r.get("/v1/issues/:ref", {
      schema: { tags: ["issues"], summary: "One issue by id (iss_…), key (ACME-12) or number", headers: WorkspaceHeader, params: Ref, response: { 200: IssueSchema } },
    }, async (req) => service.get(await requireMember(db, req, "issues:read"), req.params.ref));

    r.patch("/v1/issues/:ref", {
      schema: {
        tags: ["issues"], summary: "Update an issue. `labels` replaces the set; pass `version` to fail with 409 if someone else changed it", headers: WorkspaceHeader, params: Ref,
        body: z.object({ ...Writable, title: Writable.title.optional(), status_id: Id64.optional(), status: z.enum(STATUS_CATEGORIES).optional(), version: z.number().int().min(1).optional() })
          .refine((b) => Object.keys(b).some((k) => k !== "version"), "empty patch")
          .refine((b) => !(b.status && b.status_id), "use either status or status_id"),
        response: { 200: IssueSchema },
      },
    }, async (req) => service.update(await requireMember(db, req, "issues:write"), req.params.ref, req.body));

    r.post("/v1/issues/bulk", {
      schema: {
        tags: ["issues"], headers: WorkspaceHeader,
        summary: "Apply one change to up to 100 issues. Each issue succeeds or fails on its own (`results[].ok`); invalid references (label, assignee, team) fail the whole request with 422",
        body: z.object({
          issues: z.array(Id64).min(1).max(100),
          changes: z.object({
            status: z.enum(STATUS_CATEGORIES).optional(), status_id: Id64.optional(), priority: z.enum(PRIORITIES).optional(),
            assignee_membership_id: Id64.nullable().optional(), team_id: Id64.nullable().optional(),
            add_labels: z.array(Id64).max(20).optional(), remove_labels: z.array(Id64).max(20).optional(),
          }).strict()
            .refine((c) => Object.values(c).some((v) => v !== undefined && !(Array.isArray(v) && v.length === 0)), "no changes")
            .refine((c) => !(c.status && c.status_id), "use either status or status_id"),
        }),
        response: { 200: z.object({ results: z.array(z.union([
          z.object({ ref: z.string(), ok: z.literal(true), issue: IssueSchema }),
          z.object({ ref: z.string(), ok: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) }),
        ])) }) },
      },
    }, async (req) => service.bulkUpdate(await requireMember(db, req, "issues:write"), req.body.issues, req.body.changes));

    r.get("/v1/issues/:ref/threads", {
      schema: {
        tags: ["issues"], summary: "The Slack threads grouped on an issue, oldest first. `stays`: why a thread cannot be split off (null = it can)", headers: WorkspaceHeader, params: Ref,
        response: { 200: z.object({ data: z.array(z.object({
          message_id: z.string(), author: z.string().nullable(), text: z.string(), created_at: z.string(), messages: z.number().int(),
          stays: z.enum(["first", "started_elsewhere", "deleted"]).nullable(),
        })) }) },
      },
    }, async (req) => service.threads(await requireMember(db, req, "issues:read"), req.params.ref));

    r.post("/v1/issues/:ref/split", {
      schema: {
        tags: ["issues"], headers: WorkspaceHeader, params: Ref,
        summary: "Move whole Slack threads to a new issue. `threads`: `message_id`s from GET …/threads with `stays: null`; `title` defaults to the first moved message",
        body: z.object({ threads: z.array(Id64).min(1).max(50), title: z.string().trim().min(1).max(300).optional() }).strict(),
        response: { 201: z.object({ issue: IssueSchema, original: IssueSchema }) },
      },
    }, async (req, reply) => reply.code(201).send(await service.split(await requireMember(db, req, "issues:write"), req.params.ref, req.body)));

    r.post("/v1/issues/:ref/merge", {
      schema: {
        tags: ["issues"], headers: WorkspaceHeader, params: Ref,
        summary: "Merge another issue (`issue`: id, key or number) into this one: its conversations continue here and it is closed. Cannot be undone. 409 for issues of two accounts, or in a status that cannot be merged",
        body: z.object({ issue: Id64 }).strict(),
        response: { 200: z.object({ issue: IssueSchema, merged: IssueSchema }) },
      },
    }, async (req) => service.merge(await requireMember(db, req, "issues:write"), req.params.ref, req.body.issue));

    r.get("/v1/issues/:ref/timeline", {
      schema: {
        tags: ["issues"], summary: "Messages and events in chronological order", headers: WorkspaceHeader, params: Ref,
        response: { 200: z.object({ data: z.array(TimelineItem), truncated: z.boolean() }) },
      },
    }, async (req) => service.timeline(await requireMember(db, req, "issues:read"), req.params.ref));
  };
}
