# Runbook: incident

**Is it one?** Customers cannot sign in, read or answer; messages are lost or late; anybody saw data of somebody else; a credential leaked.

| Severity | Example | First action |
|---|---|---|
| 1 | App down, data loss, **any** sight of another workspace's data, leaked credential | Now, day or night |
| 2 | One channel down, replies or SLA late | Within an hour, in working hours |
| 3 | One customer, with a way around | Next working day |

1. **Write down the time and what you see.** Keep a running list with times: the postmortem needs it.
2. **What changed?** Last deployment (GitHub → Actions → Deploy), last configuration change, status pages of Fly, Neon, Cloudflare, Postmark, Slack.
3. **Where is it?**
   ```bash
   fly status --app tickzy-production
   ```
   ```bash
   fly logs --app tickzy-production
   ```
   `/healthz` answers and `/readyz` does not: the database or a missing migration. Alerts and their meaning: `../slo.md`. A customer's message carries a request id (`req_…`): search Sentry and the logs for it.
4. **Stop the damage before looking for the cause.** A release is suspect → `rollback.md`. A leaked key → `key-rotation.md`. Data of others visible → stop the web machine (`fly machine stop <id>`): down is better than leaking.
5. **Tell customers** within an hour for severity 1, even without an answer: what does not work, since when, when you will write again.
6. **Personal data exposed, lost or changed?** The GDPR clock is **72 hours** from when you knew, to the supervisory authority; customers whose data it was (we are their processor) without undue delay. Call the lawyer first. Do not delete logs or machines: they are evidence.
7. Over when the smoke test passes, no alert is active and the waiting messages were processed. Then write the postmortem (`postmortem-template.md`) within three working days.

## Messages that failed
They are kept in `inbound_events`. As the owner, see what failed and why:
```sql
SELECT id, workspace_id, channel, received_at, last_error FROM inbound_events WHERE status = 'failed' ORDER BY received_at;
```
Correct the cause and deploy it. Then process all failed ones again; a message that did get through is recognised and not added twice:
```sql
WITH again AS (
  UPDATE inbound_events SET status = 'received', attempts = 0, processed_at = NULL WHERE status = 'failed' RETURNING id, workspace_id, channel
)
INSERT INTO outbox (workspace_id, type, payload)
SELECT workspace_id, 'inbound.received', jsonb_build_object('inbound_event_id', id, 'channel', channel) FROM again;
```
