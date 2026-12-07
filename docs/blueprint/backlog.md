# Development Backlog — Phases, Milestones, Epics, Tasks

- **Date:** 2026-11-19. Each task: **ID · Priority (P0/P1/P2) · Complexity (S ≤½ day, M ≤2 days, L ≤5 days) · Depends · Outcome · Acceptance criteria (AC) · Tests**. Status lives in `docs/roadmap/development-checklist.md` and `CURRENT-STATE.md`.
- Rule for coding agents: implement tasks in ID order within a milestone unless dependencies allow parallelism; never start a task whose dependencies are not ✅.

## Phase A — MVP (design-partner release)

### M0 · Foundations (Epic E0)
| ID | Pri | Cx | Depends | Outcome | AC | Tests |
|---|---|---|---|---|---|---|
| T-001 | P0 | S | — | pnpm monorepo (`apps/*`, `packages/*`), TypeScript strict, ESLint (flat) + Prettier, Vitest workspace | `pnpm install && pnpm typecheck && pnpm lint && pnpm test` succeed from root | CI runs all |
| T-002 | P0 | S | T-001 | `packages/shared`: prefixed ULID ids (`newId('ws')`, `isId`, `parseId`), error types, base zod schemas | ids sortable by time, 26-char ULID, validated prefix list | unit: format, monotonic ordering, invalid prefix rejected |
| T-003 | P0 | M | T-001 | `packages/db`: Drizzle schema for `users`, `workspaces`, `memberships`, `workspace_counters`, `audit_log`, `outbox`; SQL migrations incl. roles (`tickzy_app` NOBYPASSRLS) and RLS policies; migrate script | migrations apply on empty DB idempotently; RLS enabled+forced on tenant tables | integration: migrate up on fresh DB |
| T-004 | P0 | M | T-003 | `withWorkspace(db, wsId, fn)` transaction helper setting `app.workspace_id`; system helper for platform ops | queries inside helper see only that tenant; outside helper tenant tables return 0 rows for app role | **RLS isolation suite** (read/insert/update/delete cross-tenant all denied) |
| T-005 | P0 | M | T-002 | `apps/server`: Fastify 5 app factory, config (zod env), pino logging with request_id, error envelope, `/healthz` `/readyz`, graceful shutdown | unknown route → 404 envelope; validation error → 422 envelope; readyz checks DB | integration via `app.inject` |
| T-006 | P0 | S | T-005 | Dev authentication shim: `Authorization: Bearer dev_<userId>` accepted only when `AUTH_DEV_MODE=true` (replaced by T-101) | disabled by default; startup refuses dev mode in production | unit + integration |
| T-007 | P0 | M | T-004,T-005 | Workspaces module: `POST /v1/workspaces`, `GET/PATCH /v1/workspaces/current`; creator becomes admin; audit entries; issue prefix validation | AC of FR-1.1; slug unique (409 on conflict) | integration incl. permission (agent cannot PATCH) |
| T-008 | P0 | S | T-007 | Permission model (`roles → permissions`), `requirePermission()` preHandler, matrix per api-spec §2 | table-driven; 403 envelope | unit matrix tests |
| T-009 | P0 | M | T-003 | Outbox writer + relay to pg-boss; `JobQueue` interface; worker process role | event written in same tx as change; relay marks published; jobs retried | integration: tx rollback → no event; relay idempotent |
| T-010 | P0 | M | T-001 | `apps/web`: Vite + React 19 + TanStack Router/Query + Tailwind v4 tokens (light/dark from UX spec), app shell (sidebar / icon rail / bottom tabs responsive), theme toggle persisted | renders at 390/768/1280 widths; theme persists; axe no serious violations | Vitest + Testing Library; Playwright smoke later |
| T-011 | P0 | S | T-001..T-005 | GitHub Actions CI: install, lint, typecheck, test with Postgres 16 service | CI green on PR | ✅ first GitHub run green 2026-11-23 (push to main, run #1) |
| T-012 | P0 | S | T-005 | OpenAPI generation at `/v1/openapi.json` from route schemas | document validates as OpenAPI 3.1 | test: endpoints present |

### M1 · Identity & access (Epic E1)
| T-101 | P0 | L | T-007 | Auth core (ADR-021): sessions (hashed tokens, sliding expiry, revocation), magic links (single-use, 15 min, no enumeration, per-email limit), CSRF Origin checks; email transport interface (console in dev, Postmark at T-303) | FR-1.2 AC | integration with memory email transport ✅ done 2026-11-23 |
| T-101b | P0 | M | T-101 | Google & Microsoft sign-in via a certified OIDC client library (PKCE, state, nonce); account linking by verified email | FR-1.2 AC | integration with mocked IdP ✅ done 2026-11-23 (ADR-024; 13 server, 4 web, browser E2E 15/15 with mock provider; real-provider check pending OAuth apps) |
| T-102 | P0 | M | T-101,T-008 | Invitations & membership management API + UI | FR-1.3 | integration + UI tests ✅ done 2026-11-23 (18 server, 10 web, real-stack E2E 23/23) |
| T-103 | P0 | M | T-008 | API tokens (hash, prefix, scopes, revoke) + bearer auth | FR-1.6 | integration ✅ done 2026-11-23 (12 server, 5 web, real-stack E2E 18/18) |
| T-104 | P0 | S | T-007 | Audit log API `GET /v1/audit-log` with filters | FR-1.7 | integration |
| T-105 | P0 | M | T-010,T-101 | Web: sign-in, onboarding step 1 (create workspace), current workspace, sign-out (settings › members moved to T-102) | UX S11 step 1 | Playwright smoke ✅ done 2026-11-23 |
| T-106 | P0 | S | T-005 | Rate limiting (per token/IP, Postgres-backed counter or in-memory per node) | 429 envelope + headers | integration ✅ done 2026-11-23 (in-memory per node, ADR-023; 9 server tests + 1 web) |
| T-110 | P0 | S | T-005 | Security headers: CSP (`default-src 'self'`, no inline script), `frame-ancestors 'none'`, HSTS, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Cache-Control: no-store` on authenticated API responses; web app served with the same policy | threat-model TM-4 | header tests + real-browser check that the app still works under the CSP ✅ done 2026-11-24 (ADR-029; 2 server tests, browser `e2e-csp.cjs` 17/17, all 13 browser suites pass under the CSP) |
| T-111 | P0 | M | T-005 | Guarded outbound HTTP client (SSRF, SEC-8): resolve-then-pin IP, refuse private/loopback/link-local/CGNAT/ULA/metadata ranges, re-check redirects (≤3), https only, timeouts, size caps; the only client for customer-supplied URLs | threat-model §7, TM-9; required by T-303, T-504, webhooks | unit tests per range + DNS-rebinding and redirect tests ✅ done 2026-11-26 (`lib/outbound/safe-fetch.ts` + `ip-policy.ts`, 38 tests; smoke test against a public host) |
| T-112 | P0 | S | T-011 | CI security scanning (SEC-13): dependency audit (fail on high/critical), secret scanning on every push, SAST | threat-model TM-10 | CI shows the jobs; a planted test secret is caught ✅ done 2026-11-24 (ADR-030; planted secrets/keys and SAST patterns verified to fail; fixed high `ws` advisory) |

### M2 · Core inbox (Epics E2 accounts, E3 issues, E4 realtime)
| T-201 | P0 | M | T-004 | Schema: accounts, contacts, contact_identities, teams, statuses, labels, custom_field_defs | migrations + RLS | isolation suite extended ✅ done 2026-11-23 (migration 0007, ADR-025; 11 db tests + non-superuser migration test) |
| T-202 | P0 | L | T-201 | Schema + domain: conversations, messages, issues, issue_events, attachments; issue number allocation | FR-3.1 lifecycle rules as pure functions | unit: state machine table; integration ✅ done 2026-11-23 (migration 0008; lifecycle in `@tickzy/shared`, 30 state-machine/timestamp tests; 12 integration tests) |
| T-203 | P0 | M | T-202 | Accounts & contacts API + identity resolution service | FR-4.1, FR-4.2 | integration ✅ done 2026-11-23 (18 integration + 3 custom-field + 2 domain unit tests; Slack-team mapping arrives with T-301) |
| T-204 | P0 | L | T-202 | Issues API (list filters/sort/keyset, get by key, patch, timeline) | api-spec §1 | contract + integration ✅ done 2026-11-23 (11 integration + OpenAPI contract test; SLA sort with the SLA engine) |
| T-205 | P0 | M | T-204 | Messages API (reply/note) with delivery abstraction (no channel yet → `api` source) | internal notes never delivered externally | integration ✅ done 2026-11-23 (8 integration tests incl. end-to-end through the real worker; whose-turn status in T-206) |
| T-206 | P0 | M | T-202 | Whose-turn status automation & reopen rules | FR-3.2 | unit + integration ✅ done 2026-11-23 (ADR-027; 11 integration tests; inbound entry point for M3 channels) |
| T-207 | P0 | M | T-204 | Search (tsvector + operators parser) | FR-3.8 | unit parser; integration; benchmark script ✅ done 2026-11-23 (ADR-028; 5 parser + 11 integration + 3 web tests; `apps/server/scripts/bench-search.ts`) |
| T-208 | P0 | M | T-009 | Realtime gateway (WS, topic auth, NOTIFY fan-out) + presence | FR-3.9 | integration with ws client ✅ done 2026-11-23 (8 integration + 3 web tests; browser `e2e-realtime.cjs` with two users) |
| T-209 | P0 | L | T-010,T-204 | Web inbox: queue (virtualised, views, filters), conversation, details pane, composer, shortcuts, palette, mobile single-pane | UX S2; works at 390px | component tests; Playwright W1 (API-created issue) — **T-209a ✅ done 2026-11-23** (queue + views + sort + paging, conversation timeline with explained automatic changes, composer reply/note, details status/priority/assignee optimistic, New issue, j/k/r/n/e/Esc, 3/2/1-pane responsive; 11 jsdom + browser E2E 25/25) |
| T-209b | P0 | M | T-209a, T-207, T-208 | Inbox completion: ~~view counts~~ ✅, ~~filter panel (priority, channel, team, label)~~ ✅ (account filter with T-210), ~~bulk actions~~ ✅ (assign, status, priority, labels; merge with M3 dedupe), ~~virtualised list~~ ✅, ~~labels/team editing~~ ✅, ~~`⌘K` palette~~ ✅ (+ `a`/`s`/`p`/`l`) and ~~`?` shortcut sheet~~ ✅, ~~text search~~ ✅ (title/key), ~~realtime updates instead of polling~~ ✅ (T-208), ~~presence~~ ✅; SLA pills with T-403 | UX S2 | component tests + E2E ✅ done 2026-11-23 except SLA pills (with T-403) |
| T-212 | P0 | M | T-209a | **Design system v2** (founder direction 2026-11-23): neutral canvas + white panel, near-black primary actions, outlined pills; new shell (sidebar sections, collapse, workspace breadcrumb switcher, working search, account menu, shortcuts sheet); Overview with real KPI strip (`GET /v1/issues/stats`) + "All issues" table with actions; inbox restyled with tab counts and `?q=` | ux-spec §2.0–2.1 | ✅ done 2026-11-23 (4 server + 10 jsdom tests; browser E2E `e2e-overview.cjs` 25/25; all browser suites re-run) |
| T-210 | P0 | M | T-209 | Accounts list/profile UI | UX S4 | component tests ✅ done 2026-11-23 (8 jsdom + browser `e2e-accounts.cjs`; health/SLA/channels tabs with M3–M4) |
| T-211 | P0 | S | T-204 | Saved views API + UI | FR-3.7 | integration ✅ done 2026-11-24 (8 integration incl. RLS, 6 jsdom, browser `e2e-views.cjs` with two users) |

### M3 · Channels (Epics E5 email, E6 Slack, E7 widget)
| T-301 | P0 | M | T-202 | Channel adapter interface + inbound_events table + ingest process role | persist-before-ack; dedupe; security: threat-model §6.1 (signature before parsing, 5-min window, dedupe, persist-then-ack, tenant from server-side mapping, log redaction TM-5) | integration ✅ done 2026-11-26 (ADR-032; 14 integration tests incl. real-worker E2E; process roles smoke-tested) |
| T-302a | P0 | L | T-301 | Email inbound (Postmark webhook): parse, thread, strip quotes, attachments → R2, auto-reply detection | FR-2.7; security: threat-model §6.3 (DMARC verdicts → unverified sender TM-6, reply tokens, HTML sanitise + sandbox + remote images off TM-7, attachment scan/separate domain, loop guard) | fixture corpus tests (≥20 real-world samples) ✅ T-302a done 2026-11-27 (ADR-033): auth, routing, threading, quote stripping, automated mail, sender verification, forwarding-address API, timeline flags; 39-case fixture corpus (synthetic, modelled on real client formats) + 12 integration + 2 web tests + browser `e2e-email.cjs` |
| T-302b-1 ✅ | P0 | M | T-302a | Formatted email bodies (ADR-035): channel-neutral allowlisted tree (`@tickzy/shared/message-ast`), email HTML → tree via parse5 (quotes/signatures dropped, remote images removed and counted), React renderer with safe links and deceptive-link hint | FR-2.7; security: TM-7, SEC-5 | 25 converter tests (16 attack vectors, timing) + 14 validator tests + integration + web tests + browser `e2e-email.cjs` |
| T-302b-2a ✅ | P0 | M | T-302b-1 | Attachment import (ADR-036): S3/R2 + filesystem object stores, bytes written at ingest at deterministic keys, `attachments` records (0017), ClamAV scan job (clamd INSTREAM), infected files deleted; config guards; NUL-in-webhook fix | FR-2.7; security: threat-model §6.3 | 12 integration tests (fake clamd speaking the protocol; real moto S3 + real clamd when available) + real-process smoke |
| T-302b-2b ✅ | P0 | M | T-302b-2a | Attachment downloads from a separate origin via short-lived signed links (SEC-14), inline `cid:` images in the timeline, attachment list with scan states, live update after scanning | FR-2.7 (inline images); security: threat-model §6.3 | 3 integration tests (links, headers, tampering/expiry, host guard) + 3 web tests + browser `e2e-attachments.cjs` with real ClamAV |
| T-302c | P2 | S | T-302b-2b | Opt-in remote images in emails through an image proxy (`safeFetch`, no cookies/referrer, size/type limits), per message, with a clear privacy note | FR-2.7; security: TM-7, SEC-8 | integration + browser |
| T-303a ✅ | P0 | M | T-302a | Email outbound over Postmark (ADR-034): replies with threading headers + reply-token Reply-To from the operator-verified sender; system mail via Postmark; permanent vs retryable failures; bounce/delivery/spam-complaint webhooks; Sending…/Not delivered UI | FR-2.7; security: threat-model §6.3 | 10 integration tests against a fake Postmark + web test + browser `e2e-email-outbound.cjs` |
| T-303b-1 ✅ | P0 | M | T-303a | Custom sending domains per workspace via the Postmark Domains API (ADR-037): DKIM + Return-Path records, verification, replies from the domain only once verified; Settings › Email (forwarding addresses + sending domain) | FR-2.7; security: threat-model §6.3, TM-13 | 11 integration tests with a fake Postmark + 3 web tests + browser `e2e-sending-domain.cjs` |
| T-303b-2 | P1 | S | T-303b-1 | Undelivered reply (bounce/inactive) returns the issue to "Waiting on us" with a timeline event; suppression management (see and reactivate inactive recipients via Postmark) | FR-2.7; FR-3.x whose-turn | integration + browser |
| T-304a ✅ | P0 | M | T-301 | Slack OAuth install/disconnect, envelope-encrypted tokens (vault), Settings › Slack (ADR-038) | FR-2.1; security: threat-model §6.2 (state bound to admin session, SEC-6, minimal scopes) | 10 integration tests with a Slack fake + 5 vault tests + 3 web tests + browser `e2e-slack.cjs` |
| T-304b ✅ | P0 | M | T-304a | Slack channel listing & endpoint config (customer/community/internal/triage, account, bulk), `/invite @Tickzy` hint | FR-2.1; security: threat-model §6.2 | 5 integration tests with a Slack fake + 1 web test + browser `e2e-slack.cjs` 14/14 |
| T-305a ✅ | P0 | L | T-304b | Slack events ingestion (ADR-039): signed `/ingest/slack`, thread mode, customers vs our team (users.info, email linking), team replies from Slack, edits/deletes, uninstall | FR-2.2, FR-2.3 (thread); security: threat-model §6.2 | 11 integration tests (+2 mutants caught) + 2 text tests + browser `e2e-slack-events.cjs` |
| T-305b-1 ✅ | P0 | M | T-305a | Slack ingestion modes per channel (ADR-042): thread, time window (same person 2 h / others 1 h, stops after a team reply), emoji reaction (configurable emoji, optionally customers); replies attach via their parent message; mode picker in Settings › Slack | FR-2.3 | 9 rule tests + 8 integration tests (2 mutants caught) + web test + browser `e2e-slack-modes.cjs` |
| T-305b-2 | P1 | M | T-305b-1 | Slack markup → formatted tree (ADR-035) and Slack file import (files.info + scan, ADR-036); manual split/merge of grouped messages | FR-2.3; security: threat-model §6.2/§6.3 | integration + browser |
| T-306a ✅ | P0 | M | T-305a | Slack replies as the Tickzy bot under the agent's name into the customer's thread (ADR-040): escaping, permanent vs retryable failures, 4,000-char limit; delivery success announced live | FR-2.4; security: threat-model §6.2 (rate budget via backoff, Retry-After) | 5 integration tests (+1 mutant caught) + browser `e2e-slack-events.cjs` 17/17 |
| T-306b | P1 | M | T-306a | Reply as user: each member authorises Slack (user token in the vault), outbound records which token was used | FR-2.4; security: threat-model §6.2 (member user tokens only) | integration + browser |
| T-307 ✅ | P0 | M | T-305a | Internal triage threads (ADR-041): one summary per new issue in the triage channel (leak guard at post time), thread replies → internal notes, edits/deletes | FR-2.5; security: threat-model §6.2 (internal notes only to internal, non-shared channels, checked at post time) | 6 integration tests (concurrency race found + fixed; leak-guard mutant caught) + browser `e2e-slack-events.cjs` 20/20 |
| T-308a ✅ | P0 | M | T-301 | Chat widget server + settings (ADR-043): widget key, vaulted identity secret (reveal/rotate, audited), allowed origins, visitor API `/widget/v1/*` (hashed visitor tokens, HMAC identity — unsigned/invalid = anonymous TM-11, public messages only), widget delivery adapter, rate limits (per key, per visitor, new sessions per IP); Settings › Chat widget | FR-2.8; threat-model §6.5 | 12 integration tests (3 mutants caught) + 3 web tests + browser `e2e-widget.cjs` |
| T-308b ✅ | P0 | M | T-308a | Chat widget bundle (ADR-043): `apps/widget` (plain JS, no build) served only on `WIDGET_ORIGIN` (host guard both ways); iframe with per-key `frame-ancestors` = allowed origins + strict CSP; immutable SRI-pinned `loader.v1.js` (identify/reset/open/close via postMessage, parent-only); polling; install snippet in Settings; per-visitor poll limit; host-vouched name/email kept for verified visitors (0022) | FR-2.8; threat-model §6.5 (separate origin, allowed origins, supply chain) | 7 server tests + 6 frame tests + web test + browser `e2e-widget-embed.cjs` on a strict-CSP host page |
| T-308c ✅ | P1 | S | T-308b | Widget offline email fallback (ADR-043): unseen team replies (not seen in the open chat within `WIDGET_EMAIL_DELAY_SECONDS`) batched into one email, only to a host-verified email (never one an anonymous visitor typed); once only (row lock); unsubscribe (confirm + POST) | FR-2.8; threat-model §6.5 | 6 integration tests + frame test + browser `e2e-widget-email.cjs` |
| T-308d | P2 | S | T-308c | Reply by email to a widget thread (reply token for widget conversations in inbound routing) | FR-2.8 | integration |
| T-309 ✅ | P0 | M | T-305,T-302 | Onboarding steps 2–3 (connect Slack, email) UI — `/setup` after workspace creation: Slack (OAuth returns to the step, fixed pages only), email, invite team; each step's state from the API; Overview checklist links and shows Done | UX S11 | unit (5) + server test + browser `e2e-setup.cjs` 14/14 |
| T-310a ✅ | P0 | M | T-305 | Slack data erasure after disconnect (ADR-044): 30-day clock on uninstall/revoke/disconnect, reconnect cancels, hourly job + admin "Erase now", Settings notice, timeline placeholder | threat-model §6.4; NFR-4 | 3 integration tests (+5 mutants caught) + web unit + browser `e2e-slack-erasure.cjs` 14/14 |
| T-310 🟡 | P0 | S | T-310a | Slack Marketplace submission package (scopes justification, privacy, security answers) — draft in `docs/operations/slack-marketplace.md`; submission waits on its open items (legal review, privacy/terms pages, support contact, KMS, hosting/backup answers) | doc ready; security: threat-model §6.4 (provenance, retention, deletion on uninstall; Slack ToS legal review before Slack GA) | — |

### M4 · SLA, routing, analytics (Epics E8, E9)
| T-401 | P0 | L | T-202 | SLA engine pure functions (schedules, holidays, pause, multi-schedule) | ADR-011 semantics (detailed in ADR-045) | property-based tests ✅ done 2026-12-06 (`@tickzy/shared/sla`, 28 tests incl. 9 seeded properties) |
| T-402a | P0 | M | T-401,T-009 | SLA persistence (0025), timers updated with every issue change, policy matching/re-matching, schedule edits move deadlines, checker job (warning/breach once), settings API (schedules, policies, reorder) | FR-5.1–5.4, ADR-046 | integration with fake clock ✅ done 2026-12-06 (11 tests + real-process smoke) |
| T-402b-1 ✅ | P0 | S | T-402a | "Breaching" view (+ tab count, saved-view base), SLA-due sort (inbox default), SLA pills in the queue, SLA timers in the details pane (migration 0026) | FR-5.4, UX S2 | integration + component + browser |
| T-402b-2 ✅ | P0 | M | T-402b-1 | In-app SLA notifications from `sla.warning`/`sla.breached` (0027, ADR-047): recipients, API, top-bar bell | FR-5.4, UX S2 | integration + component + browser ✅ done 2026-12-07 (6 + 4 tests, browser 20/20) |
| T-402b-3 | P0 | M | T-402b-2 | SLA notifications by email (per-user preference + unsubscribe) and Slack (destination: DM or a chosen internal channel) — reuses the ADR-047 recipients | FR-5.4 | integration + browser |
| T-403 | P0 | M | T-402 | SLA & business-hours settings UI + preview | UX S10 | component tests |
| T-404 | P0 | M | T-204 | Teams & round-robin assignment; built-in automations (auto-assign, auto-close 7d) | FR-3.4, FR-6 MVP | integration |
| T-405 | P0 | M | T-402 | Metrics rollups + `/v1/analytics/overview` | FR-10.1 definitions documented | SQL fixture tests |
| T-406 | P0 | M | T-405,T-209 | Overview dashboard UI (desktop + mobile) | UX S1 | component tests |

### M5 · AI copilot & knowledge (Epics E10, E11)
| T-501 | P0 | M | T-009 | LLM gateway (routes, provider adapters Anthropic/OpenAI, fake provider, metering, spend cap) | ADR-013; security: threat-model §8 (spend cap hard stop, redaction hook, zero-retention providers, ai_actions log) | unit with fake; cost accounting tests |
| T-502 | P0 | M | T-501,T-202 | AI triage job (title, priority rubric, labels, area) + ai_actions log | FR-7.1 | golden-set eval (fake + recorded) |
| T-503 | P0 | M | T-501 | Summaries | FR-7.2 | |
| T-504 | P0 | L | T-201 | Knowledge sources: URL crawler (sitemap, robots), chunking, embeddings, pgvector (requires pgvector-enabled Postgres) | FR-8.1 | integration (pgvector in CI image) |
| T-505 | P0 | L | T-504,T-501 | Hybrid retrieval + rerank + draft replies with citations + validator | FR-7.3, FR-8.2; security: threat-model §8 (untrusted content in data position SEC-11, tenant-scoped retrieval, validator blocks internal-only content) | retrieval eval; validator unit tests |
| T-506 | P0 | M | T-505 | Similar issues | FR-7.4 | |
| T-507 | P0 | M | T-502,T-209 | AI UI: suggestion card, AI log tab, settings (toggles, cap) | UX S2/S6 | component tests |
| T-508 | P0 | L | T-505 | Customer agent shadow mode (would-have-replied entries, handoff policy config) | FR-7.7 (shadow); security: threat-model §8 (no acting tools; shadow only) | scenario tests |

### M6 · Engineering loop, developer platform, hardening (Epics E12–E14)
| T-601 | P0 | L | T-204 | Linear integration (OAuth, create/link, webhook status sync → Blocked / close-the-loop) | FR-9.1 | integration with fake |
| T-602 | P0 | L | T-601 | Jira Cloud integration (same contract) | FR-9.1 | |
| T-603 | P0 | M | T-009 | Outbound webhooks (catalogue, signing, retries, delivery log, replay) | FR-11.2 | integration |
| T-604 | P0 | M | all | Security hardening pass (SEC-1…14), dependency scan, pen-test checklist | checklist complete | security tests |
| T-605 | P0 | M | all | Load test ingestion (k6), SLOs & dashboards, alerting | NFR-1/2 met | load report |
| T-606 | P0 | M | all | Deploy pipeline (Fly.io + Neon), backups/restore drill, runbooks | restore tested | drill log |
| T-607 | P0 | S | all | Design-partner onboarding kit & feedback loop | 5 partners live | — |

## Phase B — GA (P1, summarised epics)
E20 Customer agent live + approvals + budgets · E21 Backtests & QA rubrics · E22 Knowledge gaps & help center · E23 Workflows builder v1 (versioning, dry-run) · E24 Problems & broadcasts · E25 Portal · E26 SAML SSO (WorkOS) · E27 HubSpot/Salesforce · E28 Importers (Zendesk, Intercom, Pylon, Plain) · E29 Billing & metering (Stripe) · E30 EU region cell · E31 MCP server, context cards, TS SDK · E32 Slack Marketplace listing · E33 SOC 2 Type I · E34 Merge/split, bulk actions, emoji actions, edit/delete sync, AI segmentation mode.

## Phase C — v2 (P2)
Teams, Discord, SCIM, custom roles, skills/capacity/pull routing, account signals, investigative copilot (MCP connectors), warehouse sync, AI QA of all conversations, BYO LLM key, Fin compatibility, mobile PWA push.

## Dependency graph (milestones)
```mermaid
flowchart LR
  M0 --> M1 --> M2 --> M3 --> M4
  M2 --> M5
  M3 --> M5
  M2 --> M6
  M4 --> M6
  M5 --> M6
  M6 --> GA
```
