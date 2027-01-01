# Service levels, alerts and dashboards (T-605, ADR-066; NFR-1, NFR-2, NFR-7)

Engineering defaults **for founder review**. Internal targets: nothing here is promised to customers yet.

| Objective (30 days) | Target | Measured by |
|---|---|---|
| The app answers | 99.9 % (43 min of downtime) | External uptime check of `/readyz`, every minute |
| API reads are fast | p95 < 150 ms | `tickzy_http_request_duration_seconds` |
| Search is fast | p95 < 300 ms | The same, route `/v1/search` |
| A customer's message is in the inbox | p95 < 5 s | `inbound_oldest_seconds`; load test |
| No inbound message is lost | 0 | `inbound_failed_last_hour`; failed ones are kept and can be processed again |
| Replies leave | 99 % within 1 min | `delivery_oldest_seconds`, `delivery_failed_last_hour` |

When a month's budget is spent, reliability work goes before features.

## Alerts
The web process looks every minute (`apps/server/src/modules/ops/monitor.ts`). A signal over its limit twice in a row becomes an error in Sentry, again every six hours while it lasts, and a log line when it is over.

| Signal | Limit | What it means, where to look |
|---|---|---|
| `worker_silent_seconds` | 120 | No worker: nothing is processed, sent or timed. `fly status`, worker logs |
| `database` | no answer | Neon status page; the processes reconnect by themselves |
| `inbound_oldest_seconds` | 300 | Customers' messages wait: worker logs, `inbound_events.last_error` |
| `inbound_failed_last_hour` | 0 | A message could not be read: `inbound_events` with `status = 'failed'` |
| `outbox_oldest_seconds` | 60 | Events are not handed on: worker logs |
| `queue_oldest_seconds` | 600 | A queue is stuck or too slow: `pgboss.queue` |
| `delivery_oldest_seconds` | 900 | Replies wait: Postmark or Slack status |
| `delivery_failed_last_hour` | 9 | Many failures at once: token revoked, sender blocked |
| `sla_overdue_seconds` | 180 | Breaches are not recorded: worker |
| `backup_age_seconds` | 30 h | `fly logs --app tickzy-backup` |

**What this cannot see:** the web process itself being down. That is the external uptime check's job, so it is not optional. In Sentry, make an alert rule: every new or returning issue in `production` → email and phone.

## Metrics
`/metrics` on port 9091, never public. Fly collects it from both processes; its managed Grafana shows it. Start with four panels: requests by status class, p95 by route, `tickzy_health_signal`, job duration by queue.

## What error tracking receives
Error type, scrubbed message and stack, release, process, route pattern, request id. Never request bodies, headers, query parameters, database parameters or addresses (`lib/safe-error.ts`). Browser errors pass through our own `/v1/client-errors`; no third-party script runs in the app.
