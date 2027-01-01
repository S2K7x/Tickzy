import { PRIORITIES, STATUS_CATEGORIES, type Priority } from "@tickzy/shared";
import { ROLES, type Role } from "@tickzy/shared/permissions";
import type { BusinessSchedule } from "@tickzy/shared/sla";
import { bigserial, bigint, boolean, customType, date, inet, integer, jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

const customBytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

// Mirrors migrations/*.sql (the SQL files are the source of truth; ADR-010 amendment).
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const users = pgTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull(),
  name: text("name").notNull(),
  avatarUrl: text("avatar_url"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const workspaces = pgTable("workspaces", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  issuePrefix: text("issue_prefix").notNull(),
  region: text("region", { enum: ["us", "eu"] }).notNull().default("us"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  /** Set when an admin asked to delete the workspace (0039, ADR-064); all three are null otherwise. */
  deletionRequestedAt: ts("deletion_requested_at"),
  deletionRequestedBy: text("deletion_requested_by"),
  deleteAfter: ts("delete_after"),
});

// Roles are defined once in @tickzy/shared/permissions (with the permission matrix) and re-exported here.
export { ROLES, type Role };

export const memberships = pgTable("memberships", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  userId: text("user_id").notNull(),
  role: text("role", { enum: ROLES }).notNull(),
  status: text("status", { enum: ["active", "deactivated"] }).notNull().default("active"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const workspaceCounters = pgTable(
  "workspace_counters",
  {
    workspaceId: text("workspace_id").notNull(),
    name: text("name").notNull(),
    value: bigint("value", { mode: "number" }).notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.name] })],
);

export const auditLog = pgTable("audit_log", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  actorType: text("actor_type", { enum: ["user", "api_token", "system", "ai"] }).notNull(),
  actorId: text("actor_id"),
  action: text("action").notNull(),
  targetType: text("target_type"),
  targetId: text("target_id"),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
  ip: inet("ip"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const outbox = pgTable("outbox", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  type: text("type").notNull(),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  publishedAt: ts("published_at"),
});

export const invitations = pgTable("invitations", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  email: text("email").notNull(),
  role: text("role", { enum: ROLES }).notNull(),
  tokenId: text("token_id").notNull(),
  secretHash: customBytea("secret_hash").notNull(),
  invitedBy: text("invited_by"),
  createdAt: ts("created_at").notNull().defaultNow(),
  expiresAt: ts("expires_at").notNull(),
  acceptedAt: ts("accepted_at"),
  acceptedBy: text("accepted_by"),
  revokedAt: ts("revoked_at"),
});

export const apiTokens = pgTable("api_tokens", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  name: text("name").notNull(),
  tokenId: text("token_id").notNull(),
  secretHash: customBytea("secret_hash").notNull(),
  scopes: text("scopes").array().notNull(),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
});

// --- Customers & taxonomy (migration 0007, T-201) ---------------------------------------------
export const accounts = pgTable("accounts", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  name: text("name").notNull(),
  tier: text("tier"),
  ownerMembershipId: text("owner_membership_id"),
  externalIds: jsonb("external_ids").$type<Record<string, string>>().notNull().default({}),
  custom: jsonb("custom").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  deletedAt: ts("deleted_at"),
});

export const accountDomains = pgTable("account_domains", {
  workspaceId: text("workspace_id").notNull(),
  domain: text("domain").notNull(),
  accountId: text("account_id").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.workspaceId, t.domain] })]);

export const contacts = pgTable("contacts", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  accountId: text("account_id"),
  accountSource: text("account_source", { enum: ["auto", "manual"] }).notNull().default("auto"),
  name: text("name").notNull().default(""),
  roleInAccount: text("role_in_account"),
  custom: jsonb("custom").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  deletedAt: ts("deleted_at"),
});

export const IDENTITY_KINDS = ["email", "slack", "teams", "widget"] as const;
export const contactIdentities = pgTable("contact_identities", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  contactId: text("contact_id").notNull(),
  kind: text("kind", { enum: IDENTITY_KINDS }).notNull(),
  externalKey: text("external_key").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const teams = pgTable("teams", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  name: text("name").notNull(),
  assignmentStrategy: text("assignment_strategy", { enum: ["manual", "round_robin"] }).notNull().default("manual"),
  roundRobinCursor: text("round_robin_cursor"),
  createdAt: ts("created_at").notNull().defaultNow(),
  archivedAt: ts("archived_at"),
});

export const teamMembers = pgTable("team_members", {
  workspaceId: text("workspace_id").notNull(),
  teamId: text("team_id").notNull(),
  membershipId: text("membership_id").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.teamId, t.membershipId] })]);

export { STATUS_CATEGORIES, type StatusCategory } from "@tickzy/shared";
export const statuses = pgTable("statuses", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  category: text("category", { enum: STATUS_CATEGORIES }).notNull(),
  name: text("name").notNull(),
  position: integer("position").notNull().default(0),
  isDefault: boolean("is_default").notNull().default(false),
  createdAt: ts("created_at").notNull().defaultNow(),
  archivedAt: ts("archived_at"),
});

export const labels = pgTable("labels", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  name: text("name").notNull(),
  color: text("color").notNull().default("#6b7280"),
  description: text("description"),
  parentId: text("parent_id"),
  aiEnabled: boolean("ai_enabled").notNull().default(false),
  createdAt: ts("created_at").notNull().defaultNow(),
  archivedAt: ts("archived_at"),
});

export const CUSTOM_FIELD_ENTITIES = ["issue", "account", "contact"] as const;
export const CUSTOM_FIELD_TYPES = ["text", "number", "boolean", "date", "select", "multi_select", "url"] as const;
export const customFieldDefs = pgTable("custom_field_defs", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  entity: text("entity", { enum: CUSTOM_FIELD_ENTITIES }).notNull(),
  key: text("key").notNull(),
  label: text("label").notNull(),
  type: text("type", { enum: CUSTOM_FIELD_TYPES }).notNull(),
  options: jsonb("options").$type<{ id: string; label: string }[]>().notNull().default([]),
  required: boolean("required").notNull().default(false),
  position: integer("position").notNull().default(0),
  createdAt: ts("created_at").notNull().defaultNow(),
  archivedAt: ts("archived_at"),
});

// --- Issues & messages (migration 0008, T-202) -------------------------------------------------
export const CHANNEL_KINDS = ["slack", "email", "widget", "api", "ui"] as const;
export type ChannelKind = (typeof CHANNEL_KINDS)[number];

export const conversations = pgTable("conversations", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  channelKind: text("channel_kind", { enum: CHANNEL_KINDS }).notNull(),
  endpointId: text("endpoint_id"),
  externalThreadKey: text("external_thread_key"),
  replyToken: text("reply_token"),
  lastMessageAt: ts("last_message_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const issues = pgTable("issues", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  number: integer("number").notNull(),
  title: text("title").notNull(),
  statusCategory: text("status_category", { enum: STATUS_CATEGORIES }).notNull(),
  statusId: text("status_id").notNull(),
  priority: text("priority", { enum: PRIORITIES }).notNull().default("normal"),
  assigneeMembershipId: text("assignee_membership_id"),
  teamId: text("team_id"),
  accountId: text("account_id"),
  requesterContactId: text("requester_contact_id"),
  channelKind: text("channel_kind", { enum: CHANNEL_KINDS }).notNull(),
  productArea: text("product_area"),
  custom: jsonb("custom").$type<Record<string, unknown>>().notNull().default({}),
  firstResponseAt: ts("first_response_at"),
  resolvedAt: ts("resolved_at"),
  closedAt: ts("closed_at"),
  lastCustomerMessageAt: ts("last_customer_message_at"),
  lastTeamMessageAt: ts("last_team_message_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  version: integer("version").notNull().default(1),
  slaPolicyId: text("sla_policy_id"),
  /** The issue this one was merged into (0034, ADR-055); only on closed issues. */
  mergedIntoIssueId: text("merged_into_issue_id"),
});

export const issueLabels = pgTable("issue_labels", {
  workspaceId: text("workspace_id").notNull(),
  issueId: text("issue_id").notNull(),
  labelId: text("label_id").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.issueId, t.labelId] })]);

export const messages = pgTable("messages", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  conversationId: text("conversation_id").notNull(),
  issueId: text("issue_id"),
  direction: text("direction", { enum: ["in", "out"] }).notNull(),
  visibility: text("visibility", { enum: ["public", "internal"] }).notNull(),
  authorType: text("author_type", { enum: ["contact", "member", "ai", "system"] }).notNull(),
  authorId: text("author_id"),
  bodyText: text("body_text").notNull().default(""),
  bodyAst: jsonb("body_ast"),
  source: text("source", { enum: CHANNEL_KINDS }).notNull(),
  externalId: text("external_id"),
  deliveryState: text("delivery_state", { enum: ["pending", "sent", "failed", "received"] }),
  createdAt: ts("created_at").notNull().defaultNow(),
  editedAt: ts("edited_at"),
  deletedAt: ts("deleted_at"),
  meta: jsonb("meta").$type<Record<string, unknown>>().notNull().default({}),
  providerMessageId: text("provider_message_id"),
});

export const ATTACHMENT_SCAN_STATES = ["importing", "pending", "clean", "infected", "error", "unscanned", "not_stored"] as const;
export type AttachmentScanState = (typeof ATTACHMENT_SCAN_STATES)[number];
/** Files of a message (0008, expanded in 0017 — ADR-036). `mime`/`filename` are sender-declared (untrusted). */
export const attachments = pgTable("attachments", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  messageId: text("message_id").notNull(),
  position: integer("position").notNull().default(0),
  objectKey: text("object_key"),
  filename: text("filename").notNull(),
  mime: text("mime").notNull(),
  detectedType: text("detected_type"),
  size: bigint("size", { mode: "number" }).notNull(),
  contentId: text("content_id"),
  inline: boolean("inline").notNull().default(false),
  sha256: text("sha256"),
  scanState: text("scan_state", { enum: ATTACHMENT_SCAN_STATES }).notNull().default("pending"),
  scanDetail: text("scan_detail"),
  createdAt: ts("created_at").notNull().defaultNow(),
  scannedAt: ts("scanned_at"),
  /** Slack file id the worker imports from (0033). */
  providerFileId: text("provider_file_id"),
});

export const issueEvents = pgTable("issue_events", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  issueId: text("issue_id").notNull(),
  type: text("type").notNull(),
  actorType: text("actor_type", { enum: ["user", "api_token", "system", "ai", "contact"] }).notNull(),
  actorId: text("actor_id"),
  data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: ts("created_at").notNull().defaultNow(),
});

/** Saved inbox views (T-211, 0012): personal to their owner unless shared with the workspace (RLS enforces both). */
export const savedViews = pgTable("saved_views", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  ownerUserId: text("owner_user_id").notNull(),
  shared: boolean("shared").notNull().default(false),
  name: text("name").notNull(),
  base: text("base").notNull(),
  filters: jsonb("filters").$type<Record<string, string>>().notNull().default({}),
  sort: text("sort").notNull().default("updated"),
  position: integer("position").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Provider channels (T-301, 0014). Inbound-capable channels; `api`/`ui` are not channels you connect. */
export const INBOUND_CHANNELS = ["slack", "email", "widget"] as const;
export type InboundChannelKind = (typeof INBOUND_CHANNELS)[number];

export const channelConnections = pgTable("channel_connections", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  kind: text("kind", { enum: INBOUND_CHANNELS }).notNull(),
  externalTenantId: text("external_tenant_id"),
  credentialsEnc: customBytea("credentials_enc"),
  status: text("status", { enum: ["active", "disabled", "revoked"] }).notNull().default("active"),
  settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),  /** ADR-044: when Slack was disconnected, and when its data is (or was) erased. */
  revokedAt: ts("revoked_at"),
  eraseAfter: ts("erase_after"),
  erasedAt: ts("erased_at"),
});

export const channelEndpoints = pgTable("channel_endpoints", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  connectionId: text("connection_id").notNull(),
  kind: text("kind", { enum: ["slack_channel", "email_address", "widget"] }).notNull(),
  externalId: text("external_id").notNull(),
  name: text("name").notNull(),
  endpointType: text("endpoint_type", { enum: ["customer", "community", "internal", "triage"] }).notNull().default("customer"),
  defaultAccountId: text("default_account_id"),
  ingestionMode: text("ingestion_mode", { enum: ["thread", "time", "emoji", "ai"] }).notNull().default("thread"),
  settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
  status: text("status", { enum: ["active", "disabled"] }).notNull().default("active"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** A workspace's own email sending domain (0018, ADR-037); used for replies only once DKIM is verified. */
export const sendingDomains = pgTable("sending_domains", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  domain: text("domain").notNull(),
  fromLocalPart: text("from_local_part").notNull().default("support"),
  providerDomainId: bigint("provider_domain_id", { mode: "number" }).notNull(),
  dkimHost: text("dkim_host"),
  dkimValue: text("dkim_value"),
  dkimVerified: boolean("dkim_verified").notNull().default(false),
  returnPathDomain: text("return_path_domain"),
  returnPathCname: text("return_path_cname"),
  returnPathVerified: boolean("return_path_verified").notNull().default(false),
  lastCheckedAt: ts("last_checked_at"),
  verifiedAt: ts("verified_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

/** One internal Slack triage thread per issue (0019, ADR-041). */
export const issueSlackThreads = pgTable("issue_slack_threads", {
  workspaceId: text("workspace_id").notNull(),
  issueId: text("issue_id").notNull(),
  endpointId: text("endpoint_id").notNull(),
  channelId: text("channel_id").notNull(),
  threadTs: text("thread_ts"),
  state: text("state", { enum: ["posting", "posted", "skipped"] }).notNull(),
  detail: text("detail"),
  claimToken: text("claim_token"),
  claimedAt: ts("claimed_at").notNull().defaultNow(),
  postedAt: ts("posted_at"),
}, (t) => [primaryKey({ columns: [t.workspaceId, t.issueId] })]);

/** SLA notices posted into an issue's triage thread (0029, ADR-049): one per announcement; go with the thread. */
export const issueSlackNotices = pgTable("issue_slack_notices", {
  workspaceId: text("workspace_id").notNull(),
  issueId: text("issue_id").notNull(),
  dedupeKey: text("dedupe_key").notNull(),
  state: text("state", { enum: ["posted", "skipped"] }).notNull(),
  detail: text("detail"),
  messageTs: text("message_ts"),
  createdAt: ts("created_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.workspaceId, t.dedupeKey] })]);

/** Chat widget visitors (0021, ADR-043): token stored as a hash; external_user_id only when host-signed. */
export const widgetVisitors = pgTable("widget_visitors", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  endpointId: text("endpoint_id").notNull(),
  tokenHash: text("token_hash").notNull(),
  externalUserId: text("external_user_id"),
  verifiedEmail: text("verified_email"),
  displayName: text("display_name"),
  contactId: text("contact_id"),
  createdAt: ts("created_at").notNull().defaultNow(),
  lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
});

export const widgetConversationState = pgTable("widget_conversation_state", {
  conversationId: text("conversation_id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  seenAt: ts("seen_at"),
  notifiedAt: ts("notified_at"),
  emailOptOut: boolean("email_opt_out").notNull().default(false),
  unsubscribeToken: text("unsubscribe_token").notNull(),
});

export const inboundEvents = pgTable("inbound_events", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  channel: text("channel", { enum: INBOUND_CHANNELS }).notNull(),
  connectionId: text("connection_id"),
  endpointId: text("endpoint_id"),
  providerEventId: text("provider_event_id").notNull(),
  payload: jsonb("payload").notNull(),
  status: text("status", { enum: ["received", "processed", "ignored", "failed"] }).notNull().default("received"),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  receivedAt: ts("received_at").notNull().defaultNow(),
  processedAt: ts("processed_at"),
});

/** SLA (0025, ADR-046). `definition` is a `BusinessSchedule` from @tickzy/shared/sla (validated before storage). */
export const businessSchedules = pgTable("business_schedules", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  name: text("name").notNull(),
  definition: jsonb("definition").$type<BusinessSchedule>().notNull(),
  archivedAt: ts("archived_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const SLA_METRIC_VALUES = ["first_response", "next_response", "follow_up", "resolution"] as const;
export type SlaPolicyTargetsJson = Partial<Record<(typeof SLA_METRIC_VALUES)[number], { minutes: number; schedule_ids: string[] }>>;
export interface SlaPolicyConditionsJson { priority?: string[]; channel?: string[]; tier?: string[]; account_ids?: string[] }

export const slaPolicies = pgTable("sla_policies", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  name: text("name").notNull(),
  position: integer("position").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  conditions: jsonb("conditions").$type<SlaPolicyConditionsJson>().notNull().default({}),
  targets: jsonb("targets").$type<SlaPolicyTargetsJson>().notNull().default({}),
  pauseResolutionIn: text("pause_resolution_in", { enum: ["triage", "waiting_on_us", "waiting_on_customer", "blocked"] }).array().notNull().default([]),
  warnPercent: integer("warn_percent").notNull().default(80),
  archivedAt: ts("archived_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const slaTargets = pgTable("sla_targets", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  issueId: text("issue_id").notNull(),
  policyId: text("policy_id").notNull(),
  metric: text("metric", { enum: SLA_METRIC_VALUES }).notNull(),
  state: text("state", { enum: ["running", "paused", "achieved", "breached", "canceled"] }).notNull(),
  targetMs: bigint("target_ms", { mode: "number" }).notNull(),
  scheduleIds: text("schedule_ids").array().notNull().default([]),
  startedAt: ts("started_at").notNull(),
  consumedMs: bigint("consumed_ms", { mode: "number" }).notNull().default(0),
  resumedAt: ts("resumed_at"),
  dueAt: ts("due_at"),
  warnAt: ts("warn_at"),
  warnedAt: ts("warned_at"),
  finishedAt: ts("finished_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** In-app notifications (T-402b-2, 0027, ADR-047; assignment T-404c, 0031): personal to their recipient (RLS on app_user_id()). */
export const NOTIFICATION_TYPES = ["sla.warning", "sla.breached", "issue.assigned"] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];
export const notifications = pgTable("notifications", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  userId: text("user_id").notNull(),
  type: text("type", { enum: NOTIFICATION_TYPES }).notNull(),
  issueId: text("issue_id").notNull(),
  data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
  dedupeKey: text("dedupe_key").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  readAt: ts("read_at"),
  emailedAt: ts("emailed_at"),
  slackSentAt: ts("slack_sent_at"),
});

/** Per-member, per-workspace delivery choices (T-402b-3a, 0028, ADR-048): personal by RLS. */
export const notificationPreferences = pgTable("notification_preferences", {
  workspaceId: text("workspace_id").notNull(),
  userId: text("user_id").notNull(),
  emailSla: boolean("email_sla").notNull().default(true),
  slackSla: boolean("slack_sla").notNull().default(true),
  unsubscribeToken: text("unsubscribe_token").notNull(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.workspaceId, t.userId] })]);

/** A member's own Slack authorisation for replying as themselves (T-306b, 0035, ADR-056). RLS: only your own row. */
export const memberSlackAccounts = pgTable("member_slack_accounts", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  userId: text("user_id").notNull(),
  connectionId: text("connection_id").notNull(),
  slackUserId: text("slack_user_id").notNull(),
  slackName: text("slack_name").notNull(),
  credentialsEnc: customBytea("credentials_enc").notNull(),
  connectedAt: ts("connected_at").notNull().defaultNow(),
});

/** Analytics rollups (T-405, 0032, ADR-052): one row per workspace, UTC day and channel, recomputed by the worker. */
export const metricsDaily = pgTable("metrics_daily", {
  workspaceId: text("workspace_id").notNull(),
  day: date("day", { mode: "string" }).notNull(),
  channel: text("channel").notNull(),
  created: integer("created").notNull().default(0),
  firstResponses: integer("first_responses").notNull().default(0),
  firstResponseSeconds: integer("first_response_seconds").array().notNull().default([]),
  resolved: integer("resolved").notNull().default(0),
  resolutionSeconds: integer("resolution_seconds").array().notNull().default([]),
  slaFirstResponseMet: integer("sla_first_response_met").notNull().default(0),
  slaFirstResponseMissed: integer("sla_first_response_missed").notNull().default(0),
  slaNextResponseMet: integer("sla_next_response_met").notNull().default(0),
  slaNextResponseMissed: integer("sla_next_response_missed").notNull().default(0),
  slaFollowUpMet: integer("sla_follow_up_met").notNull().default(0),
  slaFollowUpMissed: integer("sla_follow_up_missed").notNull().default(0),
  slaResolutionMet: integer("sla_resolution_met").notNull().default(0),
  slaResolutionMissed: integer("sla_resolution_missed").notNull().default(0),
  computedAt: ts("computed_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.workspaceId, t.day, t.channel] })]);

/** Days whose rollups must be recomputed (0032): written only by triggers on issues and sla_targets. */
export const metricsDirty = pgTable("metrics_dirty", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  day: date("day", { mode: "string" }).notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

/** LLM gateway (T-501a, 0036, ADR-059): AI switches and monthly spend cap. No row = AI off. */
export const AI_ROUTES = ["triage", "summary", "draft"] as const;
export type AiRoute = (typeof AI_ROUTES)[number];

export const aiSettings = pgTable("ai_settings", {
  workspaceId: text("workspace_id").primaryKey(),
  enabled: boolean("enabled").notNull().default(false),
  triageEnabled: boolean("triage_enabled").notNull().default(true),
  summaryEnabled: boolean("summary_enabled").notNull().default(true),
  draftEnabled: boolean("draft_enabled").notNull().default(true),
  monthlyCapCents: integer("monthly_cap_cents").notNull().default(2000),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** What triage answered and which of it was applied (T-502a, ADR-060). Labels are label ids. */
export interface AiTriageResult { title: string | null; priority: Priority; reason: string; labels: string[]; product_area: string | null; applied: string[] }

/**
 * What the summary of a conversation says (T-503a, ADR-061). `fingerprint` identifies exactly what the model read, so an
 * unchanged conversation is not summarised (and paid for) twice.
 */
export interface AiSummaryResult { text: string; open_points: string[]; messages_total: number; includes_notes: boolean; fingerprint: string }

/** One row per model call: ids, tokens, cost, outcome and the answer (erased with the messages it came from); never prompts. */
export const aiActions = pgTable("ai_actions", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  issueId: text("issue_id"),
  route: text("route", { enum: AI_ROUTES }).notNull(),
  requestedBy: text("requested_by"),
  provider: text("provider").notNull(),
  model: text("model").notNull(),
  inputRefs: text("input_refs").array().notNull().default([]),
  status: text("status", { enum: ["running", "succeeded", "refused", "invalid_output", "failed"] }).notNull().default("running"),
  errorCode: text("error_code"),
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  costNanoUsd: bigint("cost_nano_usd", { mode: "number" }).notNull(),
  latencyMs: integer("latency_ms"),
  result: jsonb("result").$type<AiTriageResult | AiSummaryResult>(),
  untrustedSender: boolean("untrusted_sender").notNull().default(false),
  day: date("day", { mode: "string" }).notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

/** Spend per workspace, UTC day and route, including the worst case of calls still running. */
export const aiUsageDaily = pgTable("ai_usage_daily", {
  workspaceId: text("workspace_id").notNull(),
  day: date("day", { mode: "string" }).notNull(),
  route: text("route", { enum: AI_ROUTES }).notNull(),
  calls: integer("calls").notNull().default(0),
  inputTokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
  outputTokens: bigint("output_tokens", { mode: "number" }).notNull().default(0),
  costNanoUsd: bigint("cost_nano_usd", { mode: "number" }).notNull().default(0),
}, (t) => [primaryKey({ columns: [t.workspaceId, t.day, t.route] })]);

/** Knowledge sources (T-504a, 0038, ADR-063): a website, its pages, and the passages of a page. */
export interface KnowledgeRun {
  pages_read: number; pages_skipped: number;
  /** Why the run ended before everything was read; null = it reached the end. */
  stopped: "page_limit" | "time_limit" | "text_limit" | "site_unavailable" | null;
  /** The first pages that were not read, and why. */
  problems: { url: string; reason: string }[];
}

export const knowledgeSources = pgTable("knowledge_sources", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  kind: text("kind", { enum: ["website"] }).notNull(),
  name: text("name").notNull(),
  url: text("url").notNull(),
  visibility: text("visibility", { enum: ["public", "internal"] }).notNull().default("public"),
  status: text("status", { enum: ["pending", "syncing", "ready", "failed"] }).notNull().default("pending"),
  syncId: text("sync_id").notNull(),
  syncChangedAt: ts("sync_changed_at").notNull().defaultNow(),
  error: text("error"),
  lastSyncedAt: ts("last_synced_at"),
  lastRun: jsonb("last_run").$type<KnowledgeRun>(),
  createdBy: text("created_by"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const knowledgeDocuments = pgTable("knowledge_documents", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  sourceId: text("source_id").notNull(),
  url: text("url").notNull(),
  title: text("title").notNull(),
  contentHash: text("content_hash").notNull(),
  characters: integer("characters").notNull(),
  syncId: text("sync_id").notNull(),
  fetchedAt: ts("fetched_at").notNull().defaultNow(),
  changedAt: ts("changed_at").notNull().defaultNow(),
});

export const knowledgeChunks = pgTable("knowledge_chunks", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  documentId: text("document_id").notNull(),
  ordinal: integer("ordinal").notNull(),
  heading: text("heading").notNull().default(""),
  text: text("text").notNull(),
});
