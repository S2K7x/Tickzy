# Data protection: export, erasure, deletion (T-608, ADR-064)

How Tickzy answers data-protection requests (GDPR art. 15, 17, 20; NFR-4: erasure within 30 days). The workspace is the **controller** of its customers' data, Tickzy the **processor**: requests from a workspace's customers go to that workspace.

## What admins do themselves (Settings › Data & privacy)
| Request | Action | Effect |
|---|---|---|
| "What do you hold about me?" | Find the person → **Export** | JSON file: identity, issues, what they wrote, the public replies. Internal notes are counted, not included: the workspace decides about them |
| "Forget me" | Find the person → **Erase…** | At once and for good (table below) |
| "Give us our data" | **Download the export** | ZIP with JSON, CSV and files. Built while it downloads; nothing is stored on our side |
| "We are leaving" | **Delete workspace…** (type its name) | After 14 days. Every admin is told by email; any admin can cancel until then |

All of it is for admins only and is in the audit log.

## What erasing a person removes
| Removed | Kept |
|---|---|
| Name, identities (email, Slack, chat), chat sessions | The contact's id, without anything that says who it was |
| Conversations in which they are the only customer: every text and file, the team's replies and notes included | The issue: key, dates, status, priority, labels, SLA results |
| In conversations shared with other customers: what they wrote | The other customers' and the team's words |
| Titles of their issues, also in the title history | |
| AI answers built on the removed messages; handled raw provider events that mention them | |

**Not covered automatically**, tell the person who asks if it matters to them:
- mentions of the person in *other people's* messages and in custom fields: search for the name and edit or erase by hand;
- copies at the providers: the customer's own mailbox or Slack, and Postmark's message log (45 days by default);
- backups: see below.

## Backups
A backup still holds what was erased after it was taken, until it expires (point-in-time history 7 days, dumps 30 days: `runbooks/restore.md`). Nobody reads backups except to restore them, and a restore is not finished until `reapply-erasures` has run: `erasure_log` keeps the ids (no names) of everything erased, and the runbook applies it to the restored database.

## By the operator, by hand
- **A Tickzy user asks to be deleted** while they still belong to a workspace: that workspace's admin removes them first. People who belong to no workspace any more are removed with the deletion of their last one. For anyone else, run as the migration role, after checking `SELECT * FROM memberships WHERE user_id = …` is empty: `DELETE FROM users WHERE email = …`. Write down who asked and when.
- **A request that reaches Tickzy from a customer of a workspace**: forward it to that workspace's admins, tell the person so, within 2 working days.
- **A workspace must go sooner than 14 days** (written request of an admin): after the request, as the migration role: `UPDATE workspaces SET delete_after = now() WHERE id = …` and the worker deletes it within the hour. Check with `SELECT * FROM erasure_log WHERE workspace_id = …`.

## Checks
- `apps/server/src/modules/privacy/privacy.test.ts`: searches every table for the erased person's name; fails when a new tenant table is neither exported nor listed as not exported with a reason.
- `apps/web/scripts/e2e-privacy.cjs`: the whole journey in a real browser.
