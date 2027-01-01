# Pipeline Checklist — Tickzy (live status)

- **Last updated:** 2027-01-01 (launch preparation). Legend: ✅ done · 🟡 in progress / partial · ⬜ not started. Each item links to its evidence.
- Rules: update this file whenever an item changes status; an item is ✅ only with linked evidence (document, test, or deployment).
- Process definition: [`development-pipeline.md`](development-pipeline.md).

**Overall:** 25 ✅ · 18 🟡 · 13 ⬜ (of 56). **Current position:** Stage 5 (Build), M2 complete; threat model v1 written → T-110/T-112 then M3 (channels); Slack ToS legal review (founder) open, while Stage 1 user research/validation remains open on the discovery track.

## 01 · Discovery (3/6)
- ✅ Define the idea and problem — `docs/strategy/product-strategy.md` §1
- ✅ Market and competitor research — `docs/research/competitors/`, `docs/comparisons/`
- ⬜ User research (≥10 target-user interviews) — interview guide ready (`docs/pilot/interviews.md`), no interview held yet
- ✅ Define target audience — `product-strategy.md` §3 (hypothesis until interviews confirm)
- ⬜ Validate the opportunity (≥5 design-partner commitments)
- 🟡 Business & legal viability — pricing hypothesis `product-strategy.md` §9; **Slack API ToS legal review open** (terms read and questions ready: `docs/legal/README.md`); privacy policy, terms and DPA drafted, not validated

## 02 · Product definition (6/6)
- ✅ Product vision & strategy — `docs/strategy/product-strategy.md`
- ✅ PRD — `docs/blueprint/requirements.md`
- ✅ MVP scope — `product-strategy.md` §7
- ✅ User stories and acceptance criteria — `requirements.md`
- ✅ Prioritized backlog — `docs/blueprint/backlog.md`
- ✅ Success metrics — `product-strategy.md` §12 (instrumentation pending, Stage 8)

## 03 · Design (4/5)
- ✅ User flows — `docs/ux/ux-spec.md` §4 (W1–W9)
- ✅ Wireframes / IA — `ux-spec.md` §1, design canvas
- ✅ UI/UX design (desktop + mobile, light + dark) — design system **v2** (2026-11-23, founder direction; `ux-spec.md` §2.0) implemented in the app; flows from the design canvas `design/canvas/` (its visuals are v1)
- 🟡 Interactive prototype — canvas prototype ✅; **usability test with users ⬜**
- ✅ Design system — `ux-spec.md` §2; tokens implemented in `apps/web/src/styles.css`

## 04 · Technical planning (5/7)
- 🟡 Feasibility study — research + cost estimate (`architecture.md` §11); **spikes S1–S7 ⬜** (`recommended-architecture.md` §4)
- ✅ Tech stack & system architecture — `docs/architecture/architecture.md`, `adr.md`
- ✅ Database schema and ERD — `docs/architecture/database.md`
- ✅ API specifications — `docs/blueprint/api-spec.md`
- ✅ Security & privacy planning — requirements SEC-1…14; **threat model v1** (`docs/security/threat-model.md`, STRIDE per component, 2026-11-24) with risk register TM-1…12; new tasks T-110 (security headers), T-111 (SSRF-guarded client), T-112 (CI scanning); security ACs added to M3/M5 tasks
- 🟡 Infrastructure, observability & cost plan — plan ✅; **SLO definitions ⬜**
- ✅ Test strategy — `requirements.md` (TEST-1…9), `adr.md` ADR-017

## 05 · Build (3/6)
- ✅ Repository and project setup — monorepo, CI file (`CURRENT-STATE.md`)
- 🟡 Implement frontend and backend — M0 ✅; M1 ✅ (auth, members, API tokens, rate limiting, sign-in/onboarding); **M2 ✅ 2026-11-24** (accounts/contacts, issues/messages, whose-turn, search, inbox, realtime + presence, filters/bulk/palette, accounts UI, saved views); M3 (channels) next
- 🟡 Implement database and integrations — migrations 0001–0015 with forced RLS and composite foreign keys ✅ (0013: definer entry points fixed for non-superuser owners, ADR-031); migrations verified under a non-superuser owner; integrations from M3
- 🟡 Code reviews — automated gates + self-review in place; CI green on GitHub ✅ (run #1, 2026-11-23); **founder review of auth/access code pending**
- ✅ Documentation kept current — `CURRENT-STATE.md`, ADRs, checklists
- ✅ Feature flags / trunk-based workflow defined — `engineering-workflow.md` (flags implemented when first needed)

## 06 · QA & security (3/7)
- ✅ Unit and integration tests — 375 tests (shared 43 · db 25 · server 218 · web 89) incl. RLS isolation, auth security, members, API tokens, rate limits, issues, bulk, search, realtime, saved views
- ✅ End-to-end testing — every browser suite runs in CI on a real stack (`scripts/e2e.mjs`, T-604; `internet` group by hand); sign-in/onboarding (`apps/web/scripts/e2e-auth.cjs`, 18/18) two-user invite/members journey (`e2e-invite.cjs`, 23/23) API-token journey (`e2e-api-tokens.cjs`, 18/18) Google/Microsoft sign-in with a mock provider (`e2e-oauth.cjs`, 15/15) the inbox (`e2e-inbox.cjs`), the v2 Overview/shell (`e2e-overview.cjs`), realtime with two users (`e2e-realtime.cjs`), filters/bulk (`e2e-bulk.cjs`), palette + virtualised queue (`e2e-palette.cjs`), accounts (`e2e-accounts.cjs`) and saved views with two users (`e2e-views.cjs`) against the real stack ✅; not yet in CI (run each against a fresh server: back-to-back sign-ups trip the sign-in rate limit by design); support journeys from M3
- 🟡 Accessibility & responsive checks — signed-in shell 8/8 (390/768/1024/1280 × light/dark) + all auth pages + Members and API tokens (light/dark, 1280/390) + invite page + inbox (1280 light/dark, 390 queue/issue) + v2 Overview (1440 light/dark, 1024, 768, 390), 0 axe violations; repeat per new screen
- ⬜ AI evaluation sets & regression gates — from M5
- 🟡 Security testing — authz, tenant-isolation, token and rate-limit tests ✅ (server suites); security headers + strict CSP verified in a real browser (`e2e-csp.cjs`, T-110) ✅; secret scanning, dependency audit (high/critical fail) and SAST lint rules in CI (T-112, ADR-030) ✅; SEC-1…14 review ✅ (`docs/security/security-review.md`, T-604), git-history and image scans ✅; **founder review of auth and external pentest ⬜**
- ✅ Performance / load testing — search benchmark (`apps/server/scripts/bench-search.ts`, ADR-028) ✅; load test with a killed worker ✅ (`docs/operations/load-test.md`, T-605); repeat on staging
- ⬜ User acceptance testing — design partners

## 07 · Release (0/6)
- 🟡 Environments: preview, staging, production — configuration written (ADR-065), accounts needed (founder)
- 🟡 CI/CD — CI green on GitHub ✅; browser suites, release and restore rehearsals in CI ✅; deploy workflow written, **never run** (accounts)
- 🟡 Domain, TLS and secrets management — steps and list in `docs/operations/deployment.md`; domains to buy (founder)
- 🟡 Migrations strategy in production and verified backups — rehearsed with the real image; on Neon ⬜
- 🟡 Progressive delivery (flags, design-partner beta, rollback tested) — rollback rehearsed ✅
- ⬜ Production deployment

## 08 · Operations (1/7)
- 🟡 Monitoring, SLOs and alerting — built (ADR-066, `slo.md`); live once deployed
- 🟡 Error tracking and logging — reporter built; Sentry project needed (founder); tracing later
- ✅ Incident response runbook and postmortem template — `docs/operations/runbooks/`
- 🟡 Security patching & dependency update routine — `docs/operations/security-updates.md`, `.github/dependabot.yml`, weekly CI; active once on `main` and switched on in GitHub (founder)
- 🟡 Backup and restore drills — in CI on every change ✅; on real services ⬜
- ⬜ Product & AI analytics instrumentation
- ⬜ Status page and customer communication

## 09 · Continuous improvement (0/5)
- ⬜ Collect user feedback (design partners, dogfooding)
- ⬜ Analyse product metrics, DORA and SLOs
- ⬜ Prioritise new features (backlog re-ranking each cycle)
- ⬜ Improve performance and UX from evidence
- ⬜ Repeat development and release cycles

## 10 · Retirement / replacement (n/a yet)
- ⬜ Deprecation policy and customer data export path defined (export also needed for GDPR — planned in database.md §4)

## Recommended next steps (in priority order)
1. M2 is complete (accounts/contacts/issues/messages APIs, whose-turn automation, search with a 1M-message benchmark within target, web inbox, realtime + presence, filters/bulk/palette, accounts UI, saved views). Register real Google/Microsoft OAuth apps before the first deployment (docs/operations/sign-in-providers.md).
2. In parallel on the discovery track: write the interview guide and start design-partner conversations (Stage 1 gate is still open; the MVP scope is a hypothesis until then).
3. Before M3 (channels): ~~written threat model~~ ✅ (`docs/security/threat-model.md`); ~~T-110 security headers~~ ✅; ~~T-112 CI scanning~~ ✅; ~~T-111 SSRF-guarded client~~ ✅; ~~T-301 ingestion core~~ ✅ (M3 started); ~~T-302a email inbound~~ ✅; ~~T-303a email outbound~~ ✅; ~~T-302b-1 formatted email bodies~~ ✅; ~~T-302b-2a attachment import + virus scan~~ ✅; ~~T-302b-2b downloads + inline images~~ ✅; ~~T-303b-1 custom sending domains~~ ✅; ~~T-304a Slack install + token vault~~ ✅; ~~T-304b Slack channels~~ ✅; ~~T-305a Slack events → issues~~ ✅; ~~T-306a Slack replies~~ ✅; ~~T-307 triage threads~~ ✅; ~~T-305b-1 ingestion modes~~ ✅; ~~T-308a chat widget server + settings~~ ✅; ~~T-308b embeddable widget~~ ✅; ~~T-308c widget email fallback~~ ✅; T-309 onboarding ✅, T-310a Slack data erasure ✅ (ADR-044 — 30 days after disconnect), T-310 Marketplace package drafted (waits on founder items) — M3 P0 build done; M4 started: T-401 SLA engine ✅ (ADR-045 — pure functions in `@tickzy/shared/sla`), T-402a SLA persistence + checker ✅ (ADR-046 — timers change in the issue's transaction), T-402b-1 SLA in the inbox ✅ (Breaching view, SLA-due sort, pills), T-402b-2 in-app SLA notifications ✅ (ADR-047 — personal rows by RLS, top-bar bell), T-402b-3a SLA emails ✅ (ADR-048 — per-member opt-out, tokenised unsubscribe), T-402b-3b SLA in Slack ✅ (ADR-049 — DM to the recipient's own Slack account + triage-thread notice), T-403a Settings › Business hours ✅ (weekly grid, holidays, time zone, preview with the shared engine), T-403b-1 Settings › SLA policies ✅ (ordered list with drag/Move up/down, conditions, targets with schedules, pause rules, warn %, preview on the last 50 issues replayed with the shared engine); T-403b-2 onboarding step 5 ✅ (business hours + default SLA template in one go, previewed with the shared engine; Overview checklist step 5 from the API); T-404a Teams & round-robin ✅ (ADR-050 — built-in automations as fixed code paths; round-robin in the issue's transaction; Settings › Teams); T-404b auto-close ✅ (resolved issues close after 7 days — worker job, `system` with `automation: auto_close`, ADR-050); T-404c assignment notifications ✅ (ADR-051 — outbox `issue.assigned` from the timeline event; same email/Slack switches); T-405 metrics rollups ✅ (ADR-052 — `metrics_daily` per UTC day/channel, dirty days marked by triggers, worker recompute every minute; `/v1/analytics/overview`; definitions + reference SQL in `docs/blueprint/metrics-definitions.md`); T-406a Overview › Performance ✅ (range 7/30/90 days, channel filter, CSV export, KPI cards with definitions and deltas, volume by channel + first response by day — all from `/v1/analytics/overview`); T-406b Overview attention lists ✅ (ADR-053 — SLA at risk = the Breaching view; accounts needing attention + top product areas from `/v1/analytics/attention`, live) — M4 P0 build done except T-406c collaborator own-team scope (needs a founder decision on collaborator team membership); M3 P1 follow-ups: T-305b-2a Slack formatting ✅ (rich_text → ADR-035 tree, ADR-039 amendment); T-305b-2b Slack files ✅ (ADR-036 amendment); T-305b-2c-1 split grouped Slack threads ✅ (ADR-054 — whole threads move; both issues corrected); T-305b-2c-2 merge issues ✅ (ADR-055 — conversations and owed SLA clocks continue on the kept issue; composer names who gets the reply); T-306b reply as user ✅ (ADR-056 — each member's own Slack token, personal by RLS; falls back to the app); T-303b-2a undelivered reply → Waiting on us ✅ (ADR-057 — a reply the customer never got is not a reply: turn, response clocks and first response corrected); T-303b-2b ✅ (ADR-058 — "Send again" on failed replies; an admin unblocks a bounced address through the workspace's own failed reply, never a list); T-501a LLM gateway ✅ (ADR-059 — the only way to call a model; worst case booked against the monthly cap before sending; AI off until an admin turns it on; `/v1/ai/settings`); T-502a AI triage ✅ (ADR-060 — title, priority, released labels, area in use; never over a person's decision; limits on automatic runs; answers erased with their messages); T-503a conversation summaries ✅ (ADR-061 — on request, internal only because notes are read; stored answer shown only while its messages are unchanged); T-503b automatic summaries ✅ (ADR-062 — from 15 messages, again at twice the length, after a quiet minute, within the limits on automatic runs); T-504a knowledge sources: websites ✅ (ADR-063 — server part: crawler only through `safeFetch`, robots.txt, text and passages, `/v1/knowledge/sources`); T-504b Knowledge screen ✅ (`/knowledge` — add, read again, pages, what was left out and why); next **T-504c** (daily re-reading; then T-504d articles and resolved issues; T-504e embeddings waits for the founder's choice of provider and needs pgvector; T-502b golden-set eval needs a provider key; T-501b OpenAI fallback waits for the founder; provider account, key and zero-retention terms are founder items) (M3 follow-up left: T-302c, P2); Slack ToS legal review (founder) before the Slack channel goes public.
4. First deployment: everything that needs no account is built and rehearsed; the founder's list is `docs/operations/mise-en-production.md`.
