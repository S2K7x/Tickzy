# Metric definitions — Analytics overview (FR-10.1)

_T-405, ADR-052. Served by `GET /v1/analytics/overview?from&to&channel`; computed from the `metrics_daily` rollups
(migration 0032), which the worker recomputes from the raw tables within about a minute of a change._

These are the definitions the dashboard tooltips (T-406) must show. Every number can be **reproduced from the raw
tables** with the SQL below; the test `apps/server/src/modules/analytics/analytics.test.ts` runs each block of this file
against the database and compares it with the API, so this document cannot drift from the code.

## Conventions
- **Days are UTC calendar days** (`from` and `to` are both included; default: the last 30 days up to today). Workspace
  time zones are not stored yet; when they are, days move to the workspace's zone (an expand migration).
- **Each fact is counted on the day it happened**: an issue on the day it was created, a first response on the day it
  was sent, a resolution on the day it happened, an SLA result on the day the timer finished. A range therefore
  counts facts whose time falls inside it, even for issues created earlier.
- **Ignored issues are excluded** from every metric (FR-3.1: spam/noise never counts).
- **Channel** = the channel the issue came from (`issues.channel_kind`: `slack`, `email`, `widget`, `api`, `ui`).
  The `channel` filter keeps only those issues.
- **Durations are calendar time** in seconds (not business hours — business-hours time is what SLA compliance
  measures). Medians and the 90th percentile are continuous (`percentile_cont`): with an even count the median is the
  mean of the two middle values.
- The **previous period** is the same number of days immediately before `from`; the dashboard's delta compares them.
- A metric with nothing to measure is `null` (shown as "—"), never 0.

In the SQL, `$1` = workspace id, `$2` = first day, `$3` = last day (both `YYYY-MM-DD`, included).

## Open issues
Issues whose status category is triage, waiting on us, waiting on customer or blocked — **right now** (not for the
range; there is no history of open counts yet, so it has no previous-period delta). Read live from `issues`.

```sql
-- metric: open_issues
SELECT count(*)::int AS value FROM issues
WHERE workspace_id = $1 AND status_category IN ('triage', 'waiting_on_us', 'waiting_on_customer', 'blocked')
```

## Created (volume)
Issues created in the range, by channel for "Volume by channel".

```sql
-- metric: created
SELECT count(*)::int AS value FROM issues
WHERE workspace_id = $1 AND status_category <> 'ignored'
  AND created_at >= $2::date::timestamp AT TIME ZONE 'UTC' AND created_at < ($3::date + 1)::timestamp AT TIME ZONE 'UTC'
```

## First response time (median, p90)
For each issue whose **first public team reply** was sent in the range: the time from the issue's creation to that
reply. Internal notes are not responses. Issues not answered yet are not counted (they appear in Open issues and in
SLA at risk).

```sql
-- metric: first_responses
SELECT count(*)::int AS value FROM issues
WHERE workspace_id = $1 AND status_category <> 'ignored'
  AND first_response_at >= $2::date::timestamp AT TIME ZONE 'UTC' AND first_response_at < ($3::date + 1)::timestamp AT TIME ZONE 'UTC'
```

```sql
-- metric: median_first_response_seconds
SELECT round(percentile_cont(0.5) WITHIN GROUP (ORDER BY greatest(round(extract(epoch FROM first_response_at - created_at)), 0)))::int AS value FROM issues
WHERE workspace_id = $1 AND status_category <> 'ignored'
  AND first_response_at >= $2::date::timestamp AT TIME ZONE 'UTC' AND first_response_at < ($3::date + 1)::timestamp AT TIME ZONE 'UTC'
```

```sql
-- metric: p90_first_response_seconds
SELECT round(percentile_cont(0.9) WITHIN GROUP (ORDER BY greatest(round(extract(epoch FROM first_response_at - created_at)), 0)))::int AS value FROM issues
WHERE workspace_id = $1 AND status_category <> 'ignored'
  AND first_response_at >= $2::date::timestamp AT TIME ZONE 'UTC' AND first_response_at < ($3::date + 1)::timestamp AT TIME ZONE 'UTC'
```

## Resolved and resolution time (median)
Issues **currently** resolved or closed whose resolution happened in the range: the time they were resolved, or —
for an issue closed without being resolved first — the time it was closed. Resolution time = that moment minus
creation. An issue that is reopened stops counting as resolved (its resolution time is cleared); when resolved again
it counts on the new day.

```sql
-- metric: resolved
SELECT count(*)::int AS value FROM issues
WHERE workspace_id = $1 AND status_category IN ('resolved', 'closed')
  AND coalesce(resolved_at, closed_at) >= $2::date::timestamp AT TIME ZONE 'UTC' AND coalesce(resolved_at, closed_at) < ($3::date + 1)::timestamp AT TIME ZONE 'UTC'
```

```sql
-- metric: median_resolution_seconds
SELECT round(percentile_cont(0.5) WITHIN GROUP (ORDER BY greatest(round(extract(epoch FROM coalesce(resolved_at, closed_at) - created_at)), 0)))::int AS value FROM issues
WHERE workspace_id = $1 AND status_category IN ('resolved', 'closed')
  AND coalesce(resolved_at, closed_at) >= $2::date::timestamp AT TIME ZONE 'UTC' AND coalesce(resolved_at, closed_at) < ($3::date + 1)::timestamp AT TIME ZONE 'UTC'
```

## SLA compliance
Of the SLA timers (ADR-045: first response, next response, follow-up, resolution) that **finished** in the range:
met ÷ (met + missed). A timer is *met* when achieved before its deadline and *missed* when breached (a breach
finishes at the deadline, so it counts on the deadline's day even if the reply came later). Canceled timers (e.g. an
issue resolved before anyone replied cancels first response) and timers still running or paused are not counted.
Shown overall and per metric; `null` when no timer finished.

```sql
-- metric: sla_met
SELECT count(*)::int AS value FROM sla_targets t JOIN issues i ON i.workspace_id = t.workspace_id AND i.id = t.issue_id
WHERE t.workspace_id = $1 AND t.state = 'achieved' AND i.status_category <> 'ignored'
  AND t.finished_at >= $2::date::timestamp AT TIME ZONE 'UTC' AND t.finished_at < ($3::date + 1)::timestamp AT TIME ZONE 'UTC'
```

```sql
-- metric: sla_missed
SELECT count(*)::int AS value FROM sla_targets t JOIN issues i ON i.workspace_id = t.workspace_id AND i.id = t.issue_id
WHERE t.workspace_id = $1 AND t.state = 'breached' AND i.status_category <> 'ignored'
  AND t.finished_at >= $2::date::timestamp AT TIME ZONE 'UTC' AND t.finished_at < ($3::date + 1)::timestamp AT TIME ZONE 'UTC'
```

## AI resolution rate
Not measured yet: the AI agent arrives in M5. The API returns `null` and the dashboard says "Not available yet" (no
placeholder numbers). Definition when built (strategy §12, strict): issues resolved by the AI with no human reply and
not reopened within 7 days, ÷ all resolved issues in the range.

## Freshness
`freshness.pending_days` = days of the range (or of the previous period) changed since their last recompute — the
numbers for those days may lag by up to about a minute. `freshness.computed_at` = the latest recompute.
