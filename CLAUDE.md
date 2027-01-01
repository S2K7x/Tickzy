# CLAUDE.md — Tickzy

Tickzy is a B2B customer support platform (Slack Connect, email, chat; account-centric; trustworthy AI). This file tells coding agents how to work in this repository.

## We follow a defined development pipeline
All work follows the **Tickzy Development Pipeline** — read it before starting any task:
- [`docs/process/development-pipeline.md`](docs/process/development-pipeline.md) — the lifecycle: 1 Discovery → 2 Product definition → 3 Design → 4 Technical planning → 5 Build → 6 Verify (QA & security) → 7 Release → 8 Operate → 9 Learn & improve → (10 Retirement). It is a loop with a continuous discovery track; security/privacy is a thread through every stage; each stage has an exit gate.
- [`docs/process/pipeline-checklist.md`](docs/process/pipeline-checklist.md) — live status of every stage item. Keep it accurate.
- [`docs/process/engineering-workflow.md`](docs/process/engineering-workflow.md) — the per-task loop, branching, review rules, Definition of Ready and **Definition of Done**.

**Current position:** Stage 5 (Build), milestone **M5 · AI copilot & knowledge** in progress (M0–M2 complete, M3 and M4 P0 build done except T-406c); threat model written (`docs/security/threat-model.md`) — T-110 security headers ✅ (strict CSP, ADR-029 — no inline scripts/styles or third-party assets), T-112 CI security scanning ✅ (ADR-030), T-111 SSRF-guarded client ✅ (`lib/outbound/safe-fetch.ts` — the only client for customer-controlled URLs), T-301 ingestion core ✅ (ADR-032 — channels implement only verify/parse/process), T-302a email inbound ✅ (ADR-033), T-303a email outbound ✅ (ADR-034), T-302b-1 formatted bodies ✅ (ADR-035 — message bodies render from an allowlisted tree, never HTML), T-302b-2 attachments ✅ (ADR-036 — object storage, ClamAV, downloads only from a separate files origin via signed links), T-303b-1 custom sending domains ✅ (ADR-037), T-304a Slack install + token vault ✅ (ADR-038 — provider tokens only via `lib/vault.ts`), T-304b Slack channels ✅, T-305a Slack events → issues ✅ (ADR-039), T-306a Slack replies ✅ (ADR-040), T-307 triage threads ✅ (ADR-041), T-305b-1 ingestion modes ✅ (ADR-042), T-308a chat widget server + settings ✅ (ADR-043 — HMAC identity, unsigned = anonymous), T-308b embeddable widget ✅ (own `WIDGET_ORIGIN`, frame-ancestors = allowed sites, SRI-pinned immutable `loader.v1.js`), T-308c widget email fallback ✅ (verified emails only), T-309 onboarding ✅, T-310a Slack data erasure ✅ (ADR-044 — 30 days after disconnect), T-310 Marketplace package drafted (waits on founder items) — M3 P0 build done; M4 started: T-401 SLA engine ✅ (ADR-045 — pure functions in `@tickzy/shared/sla`), T-402a SLA persistence + checker ✅ (ADR-046 — timers change in the issue's transaction), T-402b-1 SLA in the inbox ✅ (Breaching view, SLA-due sort, pills), T-402b-2 in-app SLA notifications ✅ (ADR-047 — personal rows by RLS, top-bar bell), T-402b-3a SLA emails ✅ (ADR-048 — per-member opt-out, tokenised unsubscribe), T-402b-3b SLA in Slack ✅ (ADR-049 — DM to the recipient's own Slack account + triage-thread notice), T-403a Settings › Business hours ✅ (weekly grid, holidays, time zone, preview with the shared engine), T-403b-1 Settings › SLA policies ✅ (ordered list with drag/Move up/down, conditions, targets with schedules, pause rules, warn %, preview on the last 50 issues replayed with the shared engine); T-403b-2 onboarding step 5 ✅ (business hours + default SLA template in one go, previewed with the shared engine; Overview checklist step 5 from the API); T-404a Teams & round-robin ✅ (ADR-050 — built-in automations as fixed code paths; round-robin in the issue's transaction; Settings › Teams); T-404b auto-close ✅ (resolved issues close after 7 days — worker job, `system` with `automation: auto_close`, ADR-050); T-404c assignment notifications ✅ (ADR-051 — outbox `issue.assigned` from the timeline event; same email/Slack switches); T-405 metrics rollups ✅ (ADR-052 — `metrics_daily` per UTC day/channel, dirty days marked by triggers, worker recompute every minute; `/v1/analytics/overview`; definitions + reference SQL in `docs/blueprint/metrics-definitions.md`); T-406a Overview › Performance ✅ (range 7/30/90 days, channel filter, CSV export, KPI cards with definitions and deltas, volume by channel + first response by day — all from `/v1/analytics/overview`); T-406b Overview attention lists ✅ (ADR-053 — SLA at risk = the Breaching view; accounts needing attention + top product areas from `/v1/analytics/attention`, live) — M4 P0 build done except T-406c collaborator own-team scope (needs a founder decision on collaborator team membership); M3 P1 follow-ups: T-305b-2a Slack formatting ✅ (rich_text → ADR-035 tree, ADR-039 amendment); T-305b-2b Slack files ✅ (ADR-036 amendment — imported by the worker, bot token only to files.slack.com); T-305b-2c-1 split grouped Slack threads ✅ (ADR-054 — whole threads move; both issues corrected); T-305b-2c-2 merge issues ✅ (ADR-055 — conversations and owed SLA clocks continue on the kept issue; composer names who gets the reply); T-306b reply as user ✅ (ADR-056 — each member's own Slack token, personal by RLS; falls back to the app); T-303b-2a undelivered reply → Waiting on us ✅ (ADR-057 — a reply the customer never got is not a reply: turn, response clocks and first response corrected); T-303b-2b ✅ (ADR-058 — "Send again" on failed replies; an admin unblocks a bounced address through the workspace's own failed reply, never a list); T-501a LLM gateway ✅ (ADR-059 — the only way to call a model; worst case booked against the monthly cap before sending; AI off until an admin turns it on; `/v1/ai/settings`); T-502a AI triage ✅ (ADR-060 — title, priority, released labels, area in use; never over a person's decision; limits on automatic runs; answers erased with their messages); T-503a conversation summaries ✅ (ADR-061 — on request, internal only because notes are read; stored answer shown only while its messages are unchanged); T-503b automatic summaries ✅ (ADR-062 — from 15 messages, again at twice the length, after a quiet minute, within the limits on automatic runs); T-504a knowledge sources: websites ✅ (ADR-063 — server part: crawler only through `safeFetch`, robots.txt, text and passages, `/v1/knowledge/sources`); T-504b Knowledge screen ✅ (`/knowledge` — add, read again, pages, what was left out and why); T-608 personal data ✅ (ADR-064 — export, erase a person, delete a workspace after 14 days); production readiness built ahead of M6: T-606 deployment 🟡 (ADR-065 — one image, rehearsed in CI, **not deployed: waits for the founder's accounts**, `docs/operations/mise-en-production.md`), T-605 observability + load test ✅ (ADR-066), T-604 security review ✅ (`docs/security/security-review.md`); next **T-504c** (daily re-reading; then T-504d articles and resolved issues; T-504e embeddings waits for the founder's choice of provider and needs pgvector; T-502b golden-set eval needs a provider key; T-501b OpenAI fallback waits for the founder; provider account, key and zero-retention terms are founder items) (M3 follow-up left: T-302c, P2; each M3/M5 task must meet its threat-model controls; Slack ToS legal review (founder) before the Slack channel goes public. Stage 1 user research / design-partner validation is still open on the discovery track — treat MVP scope as a validated-by-research hypothesis, not as customer-confirmed.

## Start of every session
1. Read [`CURRENT-STATE.md`](CURRENT-STATE.md) (what is done, verified, next, blocked).
2. Read the task in [`docs/blueprint/backlog.md`](docs/blueprint/backlog.md) and the documents it references.
3. Check the stage gate in `pipeline-checklist.md` for the stage you are working in.

## Source-of-truth documents
| Topic | File |
|---|---|
| Product strategy (vision, ICP, MVP, pricing, metrics) | `docs/strategy/product-strategy.md` |
| Requirements, stories, acceptance criteria, security & test requirements | `docs/blueprint/requirements.md` |
| Task backlog (IDs, priorities, dependencies) and traceability | `docs/blueprint/backlog.md`, `docs/blueprint/master-checklist.md` |
| API contract | `docs/blueprint/api-spec.md` |
| Architecture, decisions, database | `docs/architecture/architecture.md`, `docs/architecture/adr.md`, `docs/architecture/database.md` |
| UX, design system, responsive & accessibility rules | `docs/ux/ux-spec.md`, `design/` |
| Threat model (STRIDE per component, required security controls per task, risk register) | `docs/security/threat-model.md` |
| Research evidence | `docs/research/`, index `docs/README.md` |

## Non-negotiable rules
1. Follow the approved architecture (ADRs) and design system. **Never change architecture silently** — propose an ADR first.
2. Small, independently verifiable tasks; tests written alongside the code.
3. **Never claim something works without running it** (tests, real-process smoke test, real-browser check for UI). Report failures honestly.
4. Every tenant table: `workspace_id`, RLS enabled + forced, isolation tests. All tenant queries go through `withWorkspace()`.
5. Never edit an applied migration file; add a new one (expand → migrate → contract).
6. No fake data in the product UI; unbuilt screens say so.
7. Security in every change: validate input (zod), no secrets in code or logs, audit admin actions, SSRF-guard outbound URLs.
8. Update `CURRENT-STATE.md`, the backlog/master checklist and `pipeline-checklist.md` after every meaningful change.
9. Never duplicate existing functionality — search first.
10. Prefer reliability and maintainability over speed.

## Commands
```bash
service postgresql start                      # local Postgres ≥16 (tests drop/recreate the test DB)
pnpm install
pnpm lint && pnpm typecheck && pnpm test      # required before every commit (lint includes SAST, zero warnings)
pnpm secrets && pnpm audit:deps               # secret scan + dependency audit (also in CI, ADR-030)
DATABASE_OWNER_URL=postgres://tickzy_owner:tickzy@localhost:5432/tickzy_dev pnpm db:migrate
cd apps/server && DATABASE_URL=postgres://tickzy_app:tickzy_app@localhost:5432/tickzy_dev AUTH_DEV_MODE=true node src/main.ts --role=all
pnpm --filter @tickzy/web dev                 # web app (proxies /v1 to :3000)
node scripts/e2e.mjs inbox                    # browser suites on a stack of their own (groups: see the script)
scripts/rehearse-release.sh <image>           # release rehearsal; also restore-drill.sh, load-test.sh (one at a time)
```
Server code runs as TypeScript directly on Node 22 (type stripping): no enums, namespaces or constructor parameter properties (`erasableSyntaxOnly`), import with `.ts` extensions.

## Git
Work directly on `main` (founder decision, 2026-11-23): small commits, and push to `main` as soon as a task is finished and verified — `pnpm lint && pnpm typecheck && pnpm test` green locally (plus the real-stack/browser checks the task needs). CI (lint, typecheck, tests with Postgres) must stay green on `main`; if it fails, fixing it is the next task. Never force-push `main`.
