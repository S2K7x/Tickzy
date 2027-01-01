# Master Checklist — strategy → requirements → tasks traceability

Every strategy commitment must map to at least one requirement and task. ⬜ not started · 🟡 in progress · ✅ done (verified by tests).

| Strategy item (`product-strategy.md`) | Requirements | Tasks | Status |
|---|---|---|---|
| Module 1 Workspace & identity | FR-1.1–1.7 | T-002–T-008 ✅, T-101 ✅, T-101b ✅, T-102 ✅, T-103 ✅, T-104 ✅, T-105 ✅, T-106 ✅, T-309 ✅ (onboarding S11 steps 2–4) | ✅ (M1 complete; real Google/Microsoft apps to verify at deploy) |
| Tenant isolation (ADR-005) | FR-1.5, SEC-3 | T-003 ✅, T-004 ✅, T-201 ✅ (composite FKs, ADR-025) | 🟡 (extended with every new table) |
| Module 2 Channels: Slack (modes, reply as user, internal threads) | FR-2.1–2.5 | T-301 ✅ (shared ingestion core, ADR-032), T-304a ✅ (install + token vault, ADR-038), T-304b ✅ (channels), T-305a ✅ (events → issues, ADR-039), T-306a ✅ (replies as bot, ADR-040), T-307 ✅ (triage threads, ADR-041), T-305b-1 ✅ (ingestion modes, ADR-042), T-305b-2a ✅ (formatting → tree), T-305b-2b ✅ (files), T-305b-2c-1 ✅ (split grouped threads, ADR-054), T-305b-2c-2 ✅ (merge, ADR-055), T-306b ✅ (reply as user, ADR-056), T-310, T-310a ✅ (erasure 30 days after disconnect, ADR-044), T-310 🟡 (Marketplace package drafted; founder items open) | 🟡 |
| Module 2 Channels: email first-class | FR-2.7 | T-301 ✅ (ingestion core), T-302a ✅ (inbound text, threading, automated mail, verification), T-302b-1 ✅ (formatted bodies), T-302b-2a ✅ (attachment import + scanning), T-302b-2b ✅ (downloads, inline images), T-302c (opt-in remote images), T-303a ✅ (outbound replies, bounces), T-303b-1 ✅ (custom sending domains, Settings › Email), T-303b-2a ✅ (undelivered → Waiting on us, ADR-057), T-303b-2b ✅ (Send again, blocked recipients, ADR-058) | 🟡 |
| Module 2 Channels: widget | FR-2.8 | T-308a ✅ · T-308b ✅ · T-308c ✅ · T-308d | ✅ widget complete for MVP (reply-by-email T-308d later) |
| Module 3 Inbox: one Issue object, status categories, whose-turn, ignored | FR-3.1, 3.2 | T-202 ✅ (schema, lifecycle rules), T-206 ✅ (automation, reopen, follow-ups, ignored) | ✅ backend (UI in T-209) |
| Module 3 Search that works | FR-3.8 | T-207 ✅ (operators, snippets, indexed under RLS via ADR-028) | ✅ |
| Module 3 Views: system + saved (personal/shared), live counts | FR-3.7 | T-209a ✅ (system views), T-211 ✅ (saved views, RLS-private personal views, shared views live for the team, ⌘K) | ✅ |
| Module 3 Speed, keyboard, realtime, collision | FR-3.9, 3.11, NFR-1 | T-209a ✅ (keyboard j/k/r/n/e/Esc, optimistic edits), T-208 ✅ (live updates, presence/typing collision), T-209b ✅ (filters, bulk actions FR-3.10, team/label editing FR-3.3, ⌘K palette + a/s/p/l, virtualised queue: 24 rows in the DOM for 261 issues) | ✅ (SLA pills with T-403) |
| Module 4 Accounts-centric model | FR-4.1–4.3 | T-201 ✅ (schema), T-203 ✅ (API + identity resolution), T-210 ✅ (accounts list + profile, contacts, inbox account filter) | ✅ (health signals with M4) |
| Module 5 SLA (all metrics on all plans) | FR-5.1–5.4 | T-401 ✅ (engine, ADR-045) · T-402a ✅ (persistence, checker, settings API — ADR-046) · T-402b-1 ✅ (Breaching view, SLA-due sort, pills) · T-402b-2 ✅ (in-app notifications, ADR-047) · T-402b-3a ✅ (SLA emails + unsubscribe, ADR-048) · T-402b-3b ✅ (Slack DM + triage-thread notice, ADR-049) · T-403a ✅ (Settings › Business hours + preview) · T-403b-1 ✅ (Settings › SLA policies + preview on recent issues) · T-403b-2 ✅ (Overview step 5 + onboarding SLA template) | 🟡 |
| Module 5 Routing basic | FR-3.4 | T-404a ✅ (teams, round-robin, Settings › Teams — ADR-050) · T-404c ✅ (assignment notifications, ADR-051) | ✅ |
| Module 6 Built-in automations (MVP) | FR-6 MVP | T-404a ✅ (auto-assign by team) · T-402b ✅ (SLA alerts) · T-404b ✅ (auto-close resolved after 7 d) | ✅ |
| Module 7 AI copilot (triage, summary, drafts w/ citations, similar, AI log, caps) | FR-7.1–7.6 | T-501a ✅ (gateway, metering, spend cap, settings API), T-501b (OpenAI fallback, founder), T-502a ✅ (triage), T-502b (golden-set eval, needs a provider key), T-503a ✅ (summary on request), T-503b ✅ (automatic for long conversations, ADR-062), T-504–T-507 | 🟨 |
| Module 7 Shadow-mode agent | FR-7.7 | T-508 | ⬜ |
| Module 8 Knowledge sources & hybrid retrieval | FR-8.1–8.2 | T-504a ✅ (websites, server; ADR-063), T-504b ✅ (screen), T-504c (daily), T-504d (articles, resolved issues), T-504e (embeddings, founder: provider), T-505 | 🟨 |
| Module 9 Linear/Jira bidirectional | FR-9.1 | T-601, T-602 | ⬜ |
| Module 10 Analytics with definitions | FR-10.1 | T-212 ✅ (Overview KPI strip from real stats), T-405 ✅ (rollups + `/v1/analytics/overview`, definitions documented), T-406a ✅ (Overview › Performance: KPI cards with definitions, charts, range/channel filter, CSV export), T-406b ✅ (SLA at risk, accounts needing attention, top product areas — ADR-053), T-406c (collaborator own-team scope) | 🟡 |
| Module 11 API = product API, OpenAPI | FR-11.1 | T-005, T-012, T-103 (tokens), T-203 (accounts/contacts), T-204 (issues), T-205 (messages) ✅ | 🟡 |
| Module 11 Typed signed webhooks | FR-11.2 | T-603 | ⬜ |
| Responsive mobile + light/dark | NFR-5, NFR-6 | T-010 ✅, T-209a ✅, T-212 ✅ (design system v2), T-406a ✅ (Performance at 1440/390, light/dark axe), T-406b ✅ (attention lists at 1440/390, light/dark axe) | 🟡 |
| Slack ToS compliance (provenance, no training) | NFR-4 | T-202 (`source` column), T-310, legal review | ⬜ |
| Security baseline | SEC-1–14 | T-604 ✅ + per task | 🟡 (founder review, pentest) |
| Reliability (no lost messages) | NFR-2 | T-009 ✅ (outbox), T-301 ✅, T-605 ✅ (load test with a killed worker) | 🟡 (repeat on staging) |
| Observability | NFR-7 | T-005 ✅, T-605 ✅ | 🟡 (live once deployed) |
| Design partners | — | T-607 (kit ready, no partner yet) | 🟡 |
| Legal texts, security-update routine | — | `docs/legal/` (drafts, lawyer needed), `docs/operations/security-updates.md` | 🟡 |
| Deploy & backups | — | T-011 ✅, T-606 (rehearsed, not deployed) | 🟡 |
| GA items (agent live, backtests, workflows, problems, portal, SSO, CRM, importers, billing, EU, MCP, Marketplace, SOC 2) | FR-6, 7.7–7.9, 8.3, 9.2, 11.3, 12, 1.8 | Phase B epics E20–E34 | ⬜ |
| Pricing (no paywalls, free collaborators, AI cap) | FR-12 | E29 | ⬜ |
