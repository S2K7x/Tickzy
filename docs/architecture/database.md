# Database Design (PostgreSQL) — v1.0

- **Conventions:** snake_case; PK `id text` = prefixed ULID (ADR-018); every tenant table has `workspace_id text not null references workspaces(id)` and RLS enabled; timestamps `timestamptz not null default now()`; soft delete via `deleted_at` where user-deletable; JSONB only for genuinely schemaless data (custom field values, workflow definitions, raw payloads).
- **RLS policy template:** `CREATE POLICY tenant_isolation ON <t> USING (workspace_id = current_setting('app.workspace_id', true)) WITH CHECK (workspace_id = current_setting('app.workspace_id', true));` + `ALTER TABLE <t> ENABLE ROW LEVEL SECURITY; ALTER TABLE <t> FORCE ROW LEVEL SECURITY;` + **`CREATE POLICY definer_owner_access ON <t> FOR ALL TO current_user USING (true) WITH CHECK (true);`** (ADR-031: SECURITY DEFINER entry points run as the owner, and forced RLS applies to owners on non-superuser managed databases; a migration test fails if any RLS table lacks it)
- **Cross-table references** between tenant tables are composite foreign keys `(workspace_id, x_id) → x (workspace_id, id)` (ADR-025): FK checks bypass RLS, so a plain FK could point across workspaces.
- **Roles:** `tickzy_owner` (migrations; needs CREATEROLE and must be able to act as `tickzy_app` — the runner grants itself membership, ADR-025), `tickzy_app` (NOBYPASSRLS, runtime), `tickzy_system` (BYPASSRLS, audited platform jobs only).

## 1. ERD (core)
```mermaid
erDiagram
  workspaces ||--o{ memberships : has
  users ||--o{ memberships : joins
  workspaces ||--o{ teams : has
  teams ||--o{ team_members : has
  workspaces ||--o{ accounts : has
  accounts ||--o{ contacts : has
  contacts ||--o{ contact_identities : has
  workspaces ||--o{ channel_connections : has
  channel_connections ||--o{ channel_endpoints : has
  channel_endpoints ||--o{ conversations : contains
  conversations ||--o{ messages : has
  issues ||--o{ messages : groups
  accounts ||--o{ issues : raises
  issues ||--o{ issue_events : timeline
  issues ||--o{ sla_targets : tracked_by
  sla_policies ||--o{ sla_targets : defines
  business_schedules ||--o{ sla_policies : uses
  issues }o--o{ labels : tagged
  issues ||--o{ external_links : links
  problems ||--o{ issues : groups
  issues ||--o{ ai_actions : logs
  knowledge_sources ||--o{ knowledge_documents : has
  knowledge_documents ||--o{ knowledge_chunks : chunked
  workspaces ||--o{ api_tokens : has
  workspaces ||--o{ webhook_endpoints : has
  webhook_endpoints ||--o{ webhook_deliveries : sends
```

## 2. Tables (MVP)
### Identity & workspace (M0)
| Table | Key columns | Notes |
|---|---|---|
| `users` (global) | id `usr_`, email citext unique, name, avatar_url, created_at | no RLS (global identity); access via memberships |
| `workspaces` (global) | id `ws_`, name, slug unique, issue_prefix (e.g., `TKZ`), region, plan, created_at | tenant root; RLS on `id = app.workspace_id` |
| `memberships` | workspace_id, user_id, role enum(`admin`,`agent`,`collaborator`,`viewer`), status, created_at; unique(workspace_id,user_id) | |
| `sessions`, `login_tokens` (migration 0003, ADR-021) | sessions: id (public half), user_id, secret_hash sha256, expires_at, last_used_at; login_tokens: id, email, secret_hash, expires_at, used_at | global; RLS forced with **no grants** — reachable only via `auth_*` SECURITY DEFINER functions |
| `user_identities` (migration 0006, ADR-024) | id `idn_`, user_id, provider (`google`/`microsoft`), subject (Google `sub`; Microsoft `tid:oid`), email_at_link, created_at, last_used_at; unique (provider, subject) | global; RLS forced, no grants — only `auth_oauth_sign_in()`; never keyed on email |
| `invitations` (migration 0004, T-102) | id `inv_`, workspace_id, email citext, role, token_id unique, secret_hash sha256, invited_by, expires_at (7 d), accepted_at/by, revoked_at; unique pending (workspace_id, email) | tenant RLS; public preview and accept only via `invitation_preview()` / `accept_invitation()` (token is the capability; accept checks the signed-in email) |
| `api_tokens` (migration 0005, ADR-022) | id `tok_`, workspace_id, name, token_id unique (public half; prefix shown), secret_hash sha256, scopes text[] (CHECK: non-empty, never `developers:manage`), created_by, expires_at, last_used_at, revoked_at | token shown once; tenant RLS; UPDATE only on `revoked_at`/`name`; bearer lookup via `api_token_lookup()` |
| `audit_log` | id `aud_`, workspace_id, actor_type, actor_id, action, target_type, target_id, metadata jsonb, ip, created_at | append-only (no UPDATE/DELETE grant) |
| `workspace_counters` | workspace_id, name, value bigint | issue numbers via `UPDATE … RETURNING` |
| `outbox` | id bigserial, workspace_id, type, payload jsonb, created_at, published_at | relay → pg-boss |
| `inbound_events` | id `evt_`, workspace_id null, provider, provider_event_id, payload jsonb, received_at, processed_at, error; unique(provider, provider_event_id) | dedupe; workspace resolved later |

### Customers (M2)
| `accounts` (0007) | id `acc_`, workspace_id, name, tier, owner_membership_id, external_ids jsonb, custom jsonb, created_at, updated_at, deleted_at | soft delete; idx (workspace_id, lower(name)) |
| `account_domains` (0007) | (workspace_id, domain citext) PK, account_id | one account per domain per workspace — email-domain auto-mapping (FR-4.2) |
| `contacts` (0007, 0009) | id `con_`, workspace_id, account_id null (SET NULL when the account is deleted), account_source (`auto` \| `manual` — automation never overrides manual), name, role_in_account, custom jsonb, created_at, updated_at, deleted_at | emails live in `contact_identities` |
| `contact_identities` (0007) | id `cid_`, workspace_id, contact_id, kind (email, slack, teams, widget), external_key; unique (workspace_id, kind, external_key) | email keys lowercase (CHECK); slack key = `team_id:user_id` |

### Channels & conversations (M1–M2)
| `channel_connections` (0014) | id `chc_`, workspace_id, kind (slack, email, widget), external_tenant_id (Slack team id; NULL when routing is by endpoint), credentials_enc bytea (SEC-6, app-side envelope encryption), status (active, disabled, revoked), settings jsonb | one **active** connection per (kind, external_tenant_id) across all workspaces (unambiguous routing) |
| `channel_endpoints` (0014) | id `che_`, workspace_id, connection_id (composite FK), kind (slack_channel, email_address, widget), external_id, name, endpoint_type (customer, community, internal, triage), default_account_id (composite FK), ingestion_mode (thread, time, emoji, ai), settings, status (active, disabled) | unique per connection; email/widget addresses globally unique among active |
| `inbound_events` (0014) | id `ine_`, workspace_id, channel, connection_id, endpoint_id, provider_event_id, payload jsonb (immutable), status (received, processed, ignored, failed), attempts, last_error, received_at, processed_at | dedupe unique (workspace_id, channel, provider_event_id); app role cannot DELETE; retention via `purge_inbound_events` (ADR-032) |
| `conversations` (0008) | id `cnv_`, workspace_id, channel_kind (slack, email, widget, api, ui), endpoint_id (composite FK to `channel_endpoints`, 0014; NULL for api/ui), external_thread_key (Slack thread_ts / email root Message-ID), reply_token (email: 160-bit base32, unique per workspace, 0015), last_message_at; unique thread per endpoint | |
| `messages` (0008) | id `msg_`, workspace_id, conversation_id, issue_id null, direction(in,out), visibility(public,internal), author_type(contact,member,ai,system), author_id, body_ast jsonb (formatted body, `@tickzy/shared/message-ast` tree validated before storage; null → show body_text; ADR-035), body_text text, source(slack,email,widget,api,ui), external_id, delivery_state(pending,sent,failed,received), meta jsonb (channel facts: subject, sender_verified, automated_reason, spam, thread_unverified, attachments; outbound: delivery_error, delivered_at, bounce, spam_complaint; ≤ 8 KB, 0015), provider_message_id (the provider's own id for an outbound message, unique per source; routes delivery webhooks, 0016), created_at, edited_at, deleted_at, search tsvector generated (`simple` config) | CHECKs: inbound ⇔ contact author, inbound is public + received; **internal notes have no delivery_state** (can never be sent, FR-3.5); unique (workspace_id, source, external_id) dedupe; idx (workspace_id, issue_id, created_at); GIN(search); `raw_ref` added with ingestion (T-301) |
| `attachments` (0008, expanded 0017, 0033) | id `att_`, workspace_id, message_id, position, object_key null (bytes in object storage, ADR-036), filename (sanitised), mime (sender-declared), detected_type (sniffed), size, content_id, inline, sha256, scan_state (importing, pending, clean, infected, error, unscanned, not_stored), scan_detail, scanned_at, provider_file_id (Slack file id, 0033) | unique (workspace_id, message_id, position); stored ⇔ object_key (`importing`/`not_stored` have none); `importing` needs provider_file_id; app may delete rows (message deleted in Slack, ADR-044 erasure); app may update only scan outcome columns |
| `sending_domains` (0018) | id `sdm_`, workspace_id, domain (unique across workspaces — registered in the operator's Postmark account), from_local_part, provider_domain_id, dkim_host/value/verified, return_path_domain/cname/verified, last_checked_at, verified_at | one per workspace; RLS forced; used for replies only when dkim_verified (ADR-037) |
| `channel_connections` + (0024) | revoked_at, erase_after, erased_at | Slack data erasure clock (ADR-044); definer functions `slack_erasures_due`, `erase_connection_inbound_events`, `redact_issue_title_history` |
| `widget_conversation_state` (0023) | conversation_id (PK, widget conversation), workspace_id, seen_at, notified_at, email_opt_out, unsubscribe_token (32 base32, unique) | email fallback state; locked FOR UPDATE while checking; RLS forced (ADR-043, T-308c) |
| `widget_visitors` (0021, 0022) | id `wv_`, workspace_id, endpoint_id (widget), token_hash (SHA-256 of the visitor token; the token itself is never stored), external_user_id (HMAC-verified user id or null), verified_email + display_name (0022; only when external_user_id is set — host-vouched), contact_id, created_at, last_seen_at | unique (endpoint_id, token_hash); RLS forced + definer_owner_access (ADR-043) |
| `issue_slack_threads` (0019) | workspace_id, issue_id (PK with workspace), endpoint_id, channel_id, thread_ts, state (posting/posted/skipped), detail, claim_token, claimed_at, posted_at | ≤ 1 triage thread per issue; atomic claim (token) so concurrent jobs never both post; unique (endpoint_id, thread_ts); RLS forced (ADR-041) |

### Issues (M1–M3)
| `issues` (0008) | id `iss_`, workspace_id, number int (`next_issue_number()`: row-locked counter, unique and gap-free), title, status_category, status_id (composite FK to `statuses (workspace_id, id, category)` — status always matches its category), priority (urgent, high, normal, low), assignee_membership_id (AI/agent assignee added with M5), team_id, account_id, requester_contact_id, channel_kind, product_area, custom jsonb, first_response_at, resolved_at, closed_at, last_customer_message_at, last_team_message_at, created_at, updated_at, version int (optimistic concurrency) | unique(workspace_id,number); idx (workspace_id, status_category, updated_at, id); `problem_id` added with problems (GA) |
| `issue_events` (0008) | id bigserial, workspace_id, issue_id, type (`dotted.name`), actor_type (user, api_token, system, ai, contact), actor_id, data jsonb, created_at | append-only (SELECT/INSERT grants only) |
| `issue_labels` (0008) / `labels` | label (0007): id `lbl_`, workspace_id, name, color `#rrggbb`, description, parent_id (same workspace), ai_enabled, archived_at; unique name per parent (case-insensitive) | `issue_labels` with issues (T-202) |
| `statuses` (0007) | id `sts_`, workspace_id, category (7 FR-3.1 categories), name, position, is_default, archived_at; one default per category; unique name | seeded by `seed_workspace_defaults()` |
| `teams`, `team_members` (0007) | team: id `tm_`, name, assignment_strategy (manual, round_robin), round_robin_cursor, archived_at; member: (team_id, membership_id) | |
| `custom_field_defs` (0007) | id `cfd_`, workspace_id, entity (issue, account, contact), key `^[a-z][a-z0-9_]{0,39}$` (never reused), label, type (text, number, boolean, date, select, multi_select, url), options (select types only), required, position, archived_at | values in the entity's `custom` jsonb, validated by the API |
| `saved_views` (0012) | id `vw_`, workspace_id, owner_user_id, shared bool, name (1–60; unique per owner for personal, per workspace for shared, case-insensitive), base (system view id), filters jsonb (priority, channel, team, label, account, q — the inbox URL state; ≤2 KB), sort, position | RLS policy = tenant isolation **and** visibility (`shared OR owner_user_id = app_user_id()`), so personal views are private at the database level |
| `external_links` | id, workspace_id, issue_id, provider(linear,jira,github), external_id, url, title, status, synced_at | |
| `problems` (GA) | id `prb_`, workspace_id, title, status, external_link_id | |

### SLA (0025, T-402a, ADR-045/046) — built
| `business_schedules` | id `bsc_`, workspace_id, name (unique per workspace among active, case-insensitive), definition jsonb (`{timezone, weekly, overrides}` validated by `@tickzy/shared/sla`), archived_at |
| `sla_policies` | id `slp_`, workspace_id, name, position, enabled, conditions jsonb `{priority?, channel?, tier?, account_ids?}`, targets jsonb `{metric: {minutes, schedule_ids}}`, pause_resolution_in text[], warn_percent (50–99, default 80), archived_at |
| `issues` + | sla_policy_id (composite FK) — the matched policy; merged_into_issue_id (0034, composite FK, only on closed issues) — where its conversations continue (ADR-055) |
| `sla_targets` | id `slt_`, workspace_id, issue_id (cascade), policy_id, metric (first_response, next_response, follow_up, resolution), state (running, paused, achieved, breached, canceled), target_ms, schedule_ids (fixed at start), started_at, consumed_ms (≤ target), resumed_at, due_at, warn_at, warned_at, finished_at; CHECKs tie state to these columns; partial unique (issue_id, metric) for unfinished; partial indexes on due_at / warn_at where running; definer `sla_targets_due(now, limit)` (ids only) |

0026 (T-402b-1): `saved_views.base` also allows `breaching`, `saved_views.sort` also allows `sla` (CHECKs widened; existing rows unaffected). The Breaching filter and the SLA-due sort read an issue's running targets through `sla_targets_one_open (issue_id, metric)`; no new index.

### AI & knowledge (M4)
| `ai_settings` (0036) | workspace_id PK, enabled (default false; no row = off), triage_enabled, summary_enabled, draft_enabled, monthly_cap_cents (default 2000), updated_at | ADR-059 |
| `ai_actions` (0036) | id `aia_`, workspace_id, issue_id null (composite FK, SET NULL), route (triage, summary, draft), requested_by null (= automatic), provider, model, input_refs text[] (record ids only), status (running, succeeded, refused, invalid_output, failed), error_code, input_tokens, output_tokens, cost_nano_usd bigint (worst case while running), latency_ms, day, created_at | no prompts; no DELETE, UPDATE only on outcome columns. 0037 (ADR-060): `result` jsonb (the answer; cleared when a message in `input_refs` is erased), `untrusted_sender`; partial index on automatic runs per day. For summaries (ADR-061): `{text, open_points, messages_total, includes_notes, fingerprint}`. Sources and accepted come with T-505 |
| `ai_usage_daily` (0036) | PK (workspace_id, day UTC, route), calls, input_tokens, output_tokens, cost_nano_usd (includes the worst case of running calls) | the spend cap is checked against its month sum |
| `knowledge_sources` (0038) | id `kns_`, workspace_id, kind (website; manual and issue_history with T-504d), name, url, visibility (public, internal), status (pending, syncing, ready, failed), sync_id (the run that may write), sync_changed_at, error (our code), last_synced_at, last_run jsonb, created_by, created_at, updated_at | unique (workspace_id, url); ADR-063 |
| `knowledge_documents` (0038) | id `knd_`, workspace_id, source_id (composite FK, cascade), url, title, content_hash, characters, sync_id (last run that read it), fetched_at, changed_at | unique (workspace_id, source_id, url) |
| `knowledge_chunks` (0038) | id `knc_`, workspace_id, document_id (composite FK, cascade), ordinal, heading, text | replaced, never edited (no UPDATE). Visibility is the source's. To come: tsv (T-505); embedding vector(1024) and embed_model with an HNSW index (T-504e) |

### Platform (M5)
| `webhook_endpoints` | id, workspace_id, url, secret_enc, event_types text[], enabled, failure_count |
| `webhook_deliveries` | id, workspace_id, endpoint_id, event_id, attempt, status, response_code, next_attempt_at |
| `workflows`, `workflow_versions`, `workflow_runs`, `step_runs` (GA) | |

## 3. Indexing & partitioning plan
- All lookups begin with `workspace_id`. Keyset pagination on `(workspace_id, updated_at, id)`.
- `messages` and `issue_events` partitioned by month (declarative) once > ~50M rows.
- Analytics via rollup tables refreshed by jobs (`metrics_daily`), never heavy queries on hot tables in request path.

## 4. Data lifecycle
Retention settings per workspace (messages, attachments, raw events: default raw 30 days); erasing a person, exporting and deleting a workspace: ADR-064 and `docs/operations/data-protection.md`.

0027 (T-402b-2, ADR-047): `notifications` — id `ntf_`, workspace_id, user_id (cascade), type (`sla.warning`, `sla.breached`), issue_id (cascade), data jsonb (≤ 1 KB: metric, due_at, target_id), dedupe_key, created_at, read_at; UNIQUE (workspace_id, user_id, dedupe_key); indexes (workspace_id, user_id, id DESC), unread partial, (workspace_id, issue_id). RLS forced: SELECT/UPDATE only your own rows (`user_id = app_user_id()`), INSERT by tenant; app role may update `read_at` only, no DELETE.
0028 (T-402b-3a, ADR-048): `notification_preferences` — PK (workspace_id, user_id), `email_sla` (default true), `unsubscribe_token` (32 base32, unique, never updated), updated_at; RLS forced, every command only on your own row (`user_id = app_user_id()`); app may update `email_sla`/`updated_at` only, no DELETE. `notifications.emailed_at` (app may update it only: the email claim). `notification_unsubscribe(workspace_id, token)` SECURITY DEFINER (ADR-022 registry): sets that one preference off when both match.

0029 (T-402b-3b, ADR-049): `notification_preferences.slack_sla` (default true; app may update it), `notifications.slack_sent_at` (app may update it only: the Slack DM claim). `issue_slack_notices` — PK (workspace_id, dedupe_key = `type:target_id`), issue_id, state posted/skipped (`message_ts` iff posted), detail ≤300; FK (workspace_id, issue_id) → `issue_slack_threads` ON DELETE CASCADE (erased with the thread); tenant RLS forced; app SELECT/INSERT only.

0030 (T-404b, ADR-050): partial index `issues (resolved_at) WHERE status_category = 'resolved'`; `issues_auto_close_due(cutoff, limit)` SECURITY DEFINER (ADR-022 registry): ids of issues resolved at or before the cutoff, oldest first (≤ 500). No new table or grant: closing uses the ordinary tenant-scoped status change.
0032 (T-405, ADR-052): `metrics_daily` — PK (workspace_id, day UTC, channel); created, first_responses + `first_response_seconds int[]`, resolved + `resolution_seconds int[]` (exact medians over any range; CHECK cardinality = count), SLA met/missed per metric, computed_at; RLS forced, app SELECT/INSERT/DELETE. `metrics_dirty` (bigserial id, workspace_id, day; no unique key so concurrent writers never wait on each other) written only by SECURITY DEFINER triggers on `issues` (created/first response/resolution days, old and new; SLA finish days when channel or ignored-ness changes) and `sla_targets` (finish day, old and new); app SELECT/DELETE only. `metrics_dirty_pending(limit)` and `metrics_dirty_drop_orphans()` SECURITY DEFINER (ADR-022 registry). Indexes for the recompute: issues (workspace_id, created_at), (workspace_id, first_response_at), (workspace_id, coalesce(resolved_at, closed_at)) where resolved/closed; sla_targets (workspace_id, finished_at) where achieved/breached. Backfill marks every day with activity.
0031 (T-404c, ADR-051): `notifications.type` check widened to `sla.warning`, `sla.breached`, `issue.assigned` (assignment rows: data `{by, automation, actor_type}`, dedupe key `issue.assigned:<issue_events.id>`). No new grants or policies.
0035 (T-306b, ADR-056): `member_slack_accounts` — id `msa_`, workspace_id, user_id, connection_id, slack_user_id, slack_name, credentials_enc (vault), connected_at; UNIQUE (workspace_id, user_id) and (workspace_id, slack_user_id); composite FKs to memberships and channel_connections (cascade); RLS forced, every command only on your own row; app SELECT/INSERT/DELETE. `forget_member_slack_accounts(connection, slack_user_ids, before)` SECURITY DEFINER, workspace-scoped, deletes only. Trigger on `memberships`: deactivated or a role that cannot reply → row deleted.
0034 (T-305b-2c-2, ADR-055): `issues.merged_into_issue_id` (nullable; composite FK, CHECK closed and not itself; partial index); metric triggers also fire when it changes and when an SLA timer moves to another issue or metric. No new grants or policies.
0039 (T-608, ADR-064): `workspaces.deletion_requested_at/_by`, `delete_after` (partial index); app role loses DELETE on `workspaces`. `erasure_log` — bigserial id, kind (workspace, contact), workspace_id, contact_id, erased_at; ids only, no foreign key (outlives the workspace), RLS forced, no app grants. Functions: `log_contact_erasure`, `erase_issue_title_history`, `erase_inbound_events_mentioning` (workspace-scoped); `workspace_deletions_due`, `delete_due_workspace` (ADR-022 registry). App role may DELETE `widget_visitors`.
0040 (T-606, ADR-065): SELECT on `_migrations` for the app role (`/readyz` compares them with those of the release).
0041 (T-605, ADR-066): `ops_heartbeats` — process (PK: `worker`, `backup`), seen_at; platform table without tenant data, no RLS; app SELECT/INSERT/UPDATE. `ops_health()` SECURITY DEFINER (ADR-022 registry): ages and counts over all workspaces, never ids or content.
0042 (T-605, ADR-066): index `messages (workspace_id, created_at)`; `search_message_hits` keeps the best ranked and newest matches when there are more than its limit (ADR-028 amendment).
