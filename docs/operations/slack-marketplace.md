# Slack Marketplace submission package (T-310)

The answers Slack's Marketplace review asks for, taken from what Tickzy actually does (code and tests named in each
row). **Status: draft, not submitted.** It must not be submitted before the open items at the end are closed, in
particular the founder's Slack ToS legal review (threat model §6.4).

Keep this file in sync with `SLACK_BOT_SCOPES` (`apps/server/src/lib/slack-api.ts`), the event list in
[`slack-app.md`](slack-app.md) and ADR-036/038/039/040/041/042/044/056.

## 1. What the app does (listing text)
Tickzy is a customer-support inbox for B2B teams. Admins connect Slack and choose the channels Tickzy listens to:
usually Slack Connect channels shared with one customer each, plus optionally an internal triage channel. Customer
messages in those channels become issues; agents reply from Tickzy and the reply appears in the customer's thread under
the agent's name; teammates can discuss an issue in an internal triage thread. Nothing is read from channels an admin
did not enable, or that Tickzy was not invited to.

## 2. Scopes and why each is needed
**No user scopes** are requested at install (`user_scope=""`, `slack.test.ts`). One optional user scope, `chat:write`, is requested
from a support agent who chooses "Connect my Slack account", to post the replies they write in Tickzy as themselves
(T-306b, ADR-056); it gives no read access.

| Scope | Used for | Where |
|---|---|---|
| `channels:read`, `groups:read` | listing the channels an admin can enable (public, and private ones Tickzy was invited to) | Settings › Slack › Channels (T-304b) |
| `channels:history`, `groups:history` | receiving messages in enabled channels through the Events API | ingestion (T-305a) |
| `chat:write` | posting agents' replies into the customer's thread; posting an issue summary into the internal triage channel; SLA warnings/breaches as a direct message to the support agent concerned and as a short note in the issue's triage thread | delivery (T-306a), triage (T-307), SLA notifications (T-402b-3b) |
| `chat:write.customize` | showing the agent's name and avatar on a reply instead of a generic bot name | delivery (T-306a) |
| `users:read` | the author's display name; telling a customer (other organisation) from a teammate | ingestion (T-305a) |
| `users:read.email` | matching a Slack user to an existing customer contact by email, so one person has one history across Slack and email; finding a support agent's own Slack account (by their Tickzy sign-in email) to send them SLA alerts | ingestion (T-305a), SLA notifications (T-402b-3b) |
| `files:read` | importing the files people share in enabled channels, so agents see the screenshot or log with the message | file import (T-305b-2b) |
| `reactions:read` | the optional "create an issue when someone reacts with :ticket:" mode | ingestion modes (T-305b-1) |

Events: `message.channels`, `message.groups`, `reaction_added`, `app_uninstalled`, `tokens_revoked`. Messages in
channels that are not enabled are ignored before anything is stored beyond the raw event (deleted with the 30-day
raw-event retention).

## 3. Data handling

| Question | Answer | Evidence |
|---|---|---|
| What Slack data is stored? | For enabled channels: message text (converted to plain text; Slack blocks and file URLs are dropped at intake), timestamps and channel/thread ids, the author's display name, and the author's email when Slack provides it. Files shared in those channels (up to 25 MB each) with name, type and size: stored in object storage, virus-scanned, downloadable only by workspace members through short-lived links; files hosted outside Slack are never fetched. The workspace name and bot user id of the installation. | `events-channel.ts` parse step; ADR-039; files: ADR-036 amendment, `slack-files.test.ts` |
| Raw event payloads | Kept for processing and retries, deleted after 30 days. | `purge_inbound_events`, threat model §6.1 |
| Tokens | The bot token, and the user token of each agent who chose to reply as themselves (deleted when they stop, are deactivated or removed, or Slack is disconnected); envelope-encrypted (AES-256-GCM, per-secret data key wrapped by a key-encryption key, bound to its tenant and row); never returned by the API, logged or written to the audit log. | ADR-038, `lib/vault.ts`, `slack.test.ts` |
| Who can see it? | Members of the Tickzy workspace that connected Slack. Every table is tenant-isolated with Postgres row-level security (forced) and isolation tests. | ADR-005/025, threat model §4 |
| Training / cross-customer use | Tickzy does not train or fine-tune models on customer data, and no data or derived artefact is shared between customers. AI (triage and summaries) is off until an admin turns it on, and sends only the conversation concerned to Anthropic. | threat model §6.4, TM-8 |
| Deletion on uninstall | On `app_uninstalled`, bot `tokens_revoked` or an admin's Disconnect: the token is deleted at once, channels stop, and **30 days later everything obtained from that Slack workspace is erased** (message text, files, titles of issues opened from Slack, names/emails of people known only from Slack, channel names, raw events). Reconnecting the same Slack workspace within 30 days cancels it; admins can erase immediately. Issues and replies the team wrote in Tickzy remain. | **ADR-044**, `slack-erasure.test.ts`, browser `e2e-slack-erasure.cjs` |
| Edits and deletions in Slack | An edited message replaces our copy; a deleted message's text and files are erased here too. | ADR-039, `slack-events.test.ts` |
| Deletion on request | Admins: Settings › Slack › Erase now (after disconnecting). Settings › Data & privacy: erase one person at once, export everything, delete the workspace (erased after 14 days). Backups expire after 30 days, and erasures are applied again after a restore. | ADR-064, `privacy.test.ts`, `restore.md` |

## 4. Security answers

| Topic | Answer |
|---|---|
| Request verification | Every event is verified with the signing secret (HMAC-SHA256 over `v0:timestamp:body`, constant-time compare, 5-minute replay window) before parsing; events are accepted only for our own `api_app_id` and for channels mapped to the receiving installation (ADR-039). |
| OAuth | `state` of 256 bits bound to the signed-in admin and workspace in a `__Host-` httpOnly cookie, single-use, 10 minutes; only admins can install; a Slack workspace connected to another Tickzy workspace cannot be claimed (ADR-038). |
| Outbound content | Agent text is escaped so Tickzy can never trigger `@channel`/`@here` or links the agent did not write; internal notes are never sent to customer channels (DB constraint + API + worker); triage posts go only to a channel confirmed at post time to be unshared (ADR-040/041). |
| Transport and web | HTTPS only (HSTS); strict Content-Security-Policy; no third-party scripts (ADR-029). |
| Rate limits | Slack 429s are retried with backoff by the job queue (ADR-040). |
| Audit | Connect, disconnect, channel changes and data erasure are written to the workspace audit log (no message content). |
| Secrets | Client secret, signing secret and encryption keys live in the server environment / a secret manager, never in the repository (CI secret scan, ADR-030). |
| Vulnerability management | Dependency audit and SAST in CI (ADR-030). |

## 5. Open items before submission
1. **Founder: Slack ToS / API terms legal review** — see section 6 for what the terms say and the questions left (also in [`docs/legal/README.md`](../legal/README.md)). Blocks the public Slack launch.
2. **Founder: privacy policy and terms pages** at public URLs (drafts in [`docs/legal/`](../legal/README.md), to be validated by a lawyer), stating the retention and deletion above, the subprocessors (hosting, email provider, future AI providers) and a security contact.
3. **Founder: support page / contact email** and the app icon/screenshots for the listing.
4. Key-encryption keys from a cloud KMS instead of configuration (threat model §6.2, still to do).
5. ~~Hosting region and backup retention~~: Frankfurt, backups 30 days (ADR-065), to confirm once deployed.
6. ~~Workspace data export and whole-workspace deletion~~: done (T-608).
7. Enable public distribution in the Slack app settings (`slack-app.md` step 5) only after items 1–3.

## 6. What Slack's rules say (read 2027-01-01, for the legal review)
Sources: [API terms](https://slack.com/intl/en-ie/terms-of-service/api) (effective 2025-10-10), [Marketplace guidelines](https://docs.slack.dev/slack-marketplace/slack-marketplace-app-guidelines-and-requirements/). A reading by the coding agent, not legal advice.

| Rule | Tickzy | State |
|---|---|---|
| Storing API data needs the installing organisation's explicit authorisation, and only the minimum necessary | Text on the connection screen (Settings and onboarding); terms of service §4; only enabled channels | To confirm by the lawyer |
| No persistent copies | Concerns the Data Access API and Real-Time Search API, which Tickzy does not use | To confirm |
| No training of language models on Slack data | None; provider's terms exclude it | Met |
| One organisation's data must not benefit another | Nothing is shared between workspaces | Met |
| No bulk export of Slack messages and files without a further agreement | The **workspace export contains Slack messages** (the customer's own data, asked for by its admin) | **Open question** |
| Messages and files older than 90 days not accessible for workspaces on Slack's free plan | Not enforced | **Open question**; if required: a new task |
| Commercial distribution only through the Marketplace, paid pilots allowed while working towards a listing | Pilots: free first | **Open question** |
| At least 10 active workspaces or 20 monthly active users | Not reached | After the pilot |
| No access to the API in order to replicate or compete with Slack | Support inbox, not a messaging product | To confirm |
| Privacy policy, support page answered within 2 business days, AI disclosure (model, retention, tenancy) | Drafts in `docs/legal/` | Founder |
