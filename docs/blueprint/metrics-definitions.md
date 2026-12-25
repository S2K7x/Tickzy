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
- **Merged issues are one issue** (ADR-055): an issue merged into another is not counted in created, first response,
  resolved, volume or product areas — the issue it was merged into is. SLA results it already had still count: merging
  cannot improve compliance.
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
WHERE workspace_id = $1 AND status_category <> 'ignored' AND merged_into_issue_id IS NULL
  AND created_at >= $2::date::timestamp AT TIME ZONE 'UTC' AND created_at < ($3::date + 1)::timestamp AT TIME ZONE 'UTC'
```

## First response time (median, p90)
For each issue whose **first public team reply** was sent in the range: the time from the issue's creation to that
reply. Internal notes are not responses, and neither is a reply known not to have reached the customer (ADR-057; if it
is sent again, that moment counts). Issues not answered yet are not counted (they appear in Open issues and in
SLA at risk).

```sql
-- metric: first_responses
SELECT count(*)::int AS value FROM issues
WHERE workspace_id = $1 AND status_category <> 'ignored' AND merged_into_issue_id IS NULL
  AND first_response_at >= $2::date::timestamp AT TIME ZONE 'UTC' AND first_response_at < ($3::date + 1)::timestamp AT TIME ZONE 'UTC'
```

```sql
-- metric: median_first_response_seconds
SELECT round(percentile_cont(0.5) WITHIN GROUP (ORDER BY greatest(round(extract(epoch FROM first_response_at - created_at)), 0)))::int AS value FROM issues
WHERE workspace_id = $1 AND status_category <> 'ignored' AND merged_into_issue_id IS NULL
  AND first_response_at >= $2::date::timestamp AT TIME ZONE 'UTC' AND first_response_at < ($3::date + 1)::timestamp AT TIME ZONE 'UTC'
```

```sql
-- metric: p90_first_response_seconds
SELECT round(percentile_cont(0.9) WITHIN GROUP (ORDER BY greatest(round(extract(epoch FROM first_response_at - created_at)), 0)))::int AS value FROM issues
WHERE workspace_id = $1 AND status_category <> 'ignored' AND merged_into_issue_id IS NULL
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
WHERE workspace_id = $1 AND status_category IN ('resolved', 'closed') AND merged_into_issue_id IS NULL
  AND coalesce(resolved_at, closed_at) >= $2::date::timestamp AT TIME ZONE 'UTC' AND coalesce(resolved_at, closed_at) < ($3::date + 1)::timestamp AT TIME ZONE 'UTC'
```

```sql
-- metric: median_resolution_seconds
SELECT round(percentile_cont(0.5) WITHIN GROUP (ORDER BY greatest(round(extract(epoch FROM coalesce(resolved_at, closed_at) - created_at)), 0)))::int AS value FROM issues
WHERE workspace_id = $1 AND status_category IN ('resolved', 'closed') AND merged_into_issue_id IS NULL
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

## Overview attention lists (T-406b, ADR-053)
Served by `GET /v1/analytics/attention?from&to&channel` (same range and channel rules as the overview). These lists are
read **live** from `issues` (not from the rollups), so they change as soon as an issue does. Ignored issues are excluded;
the channel filter keeps only issues from those channels. In the SQL below, `$1` = workspace id, `$2` = first day,
`$3` = last day, `$4` = first day of the previous period. The test runs each block and compares its rows with the API.

### SLA at risk
The Overview's **SLA at risk** table is the inbox's **Breaching** view (`GET /v1/issues?sla=breaching&sort=sla`), not a
second definition: an open issue whose latest timer of some metric is running and has passed its warning point (or its
deadline), or has breached and is still owed — first response not given yet, next response while waiting on us,
follow-up while blocked, resolution while open. Earliest deadline first; the table shows the first 10.

### Accounts needing attention
An account (not deleted) is listed when its issues show at least one **signal**:
- **SLA breach or risk** (`sla_breach`): it has an open issue in the Breaching view (definition above);
- **Urgent open issue** (`urgent_open`): it has an open issue with priority Urgent;
- **Volume spike** (`volume_spike`): at least **3** issues were created in the range, and at least **twice** as many
  as in the previous period.

Ranked by issues at risk, then urgent open issues, then growth in new issues (range minus previous period), then open
issues, then name. The first 10 are listed; `total` counts every account with a signal. These signals and thresholds
are an engineering default for founder review; sentiment, champion-left and renewal-date signals (product strategy §5)
join when their data exists.

```sql
-- list: accounts_needing_attention
WITH a AS (
  SELECT account_id,
    count(*) FILTER (WHERE status_category IN ('triage', 'waiting_on_us', 'waiting_on_customer', 'blocked'))::int AS open_issues,
    count(*) FILTER (WHERE status_category IN ('triage', 'waiting_on_us', 'waiting_on_customer', 'blocked') AND EXISTS (
      SELECT 1 FROM sla_targets t WHERE t.issue_id = issues.id
        AND NOT EXISTS (SELECT 1 FROM sla_targets l WHERE l.issue_id = t.issue_id AND l.metric = t.metric AND (l.created_at, l.id) > (t.created_at, t.id))
        AND ((t.state = 'running' AND (t.warned_at IS NOT NULL OR t.due_at <= now()))
          OR (t.state = 'breached' AND CASE t.metric
                WHEN 'first_response' THEN issues.first_response_at IS NULL
                WHEN 'next_response' THEN issues.status_category IN ('triage', 'waiting_on_us')
                WHEN 'follow_up' THEN issues.status_category = 'blocked'
                ELSE true END))))::int AS breaching,
    count(*) FILTER (WHERE status_category IN ('triage', 'waiting_on_us', 'waiting_on_customer', 'blocked') AND priority = 'urgent')::int AS urgent_open,
    count(*) FILTER (WHERE created_at >= $2::date::timestamp AT TIME ZONE 'UTC' AND created_at < ($3::date + 1)::timestamp AT TIME ZONE 'UTC')::int AS created,
    count(*) FILTER (WHERE created_at >= $4::date::timestamp AT TIME ZONE 'UTC' AND created_at < $2::date::timestamp AT TIME ZONE 'UTC')::int AS created_previous
  FROM issues
  WHERE workspace_id = $1 AND account_id IS NOT NULL AND status_category <> 'ignored' AND merged_into_issue_id IS NULL
  GROUP BY account_id
)
SELECT ac.id, a.open_issues, a.breaching, a.urgent_open, a.created, a.created_previous
FROM a JOIN accounts ac ON ac.workspace_id = $1 AND ac.id = a.account_id AND ac.deleted_at IS NULL
WHERE a.breaching > 0 OR a.urgent_open > 0 OR (a.created >= 3 AND a.created >= 2 * a.created_previous)
ORDER BY a.breaching DESC, a.urgent_open DESC, (a.created - a.created_previous) DESC, a.open_issues DESC, lower(ac.name), ac.id
LIMIT 10
```

### Top product areas
The product areas with the most issues **created in the range** (up to 8; areas are compared as written), each with
the count for the previous period and how many of the range's issues are **still open**. `created` and `unset` give
the whole range: every issue created in it, and those without a product area — so the list's share is honest.

```sql
-- list: top_product_areas
SELECT product_area,
  count(*) FILTER (WHERE created_at >= $2::date::timestamp AT TIME ZONE 'UTC')::int AS created,
  count(*) FILTER (WHERE created_at < $2::date::timestamp AT TIME ZONE 'UTC')::int AS previous,
  count(*) FILTER (WHERE created_at >= $2::date::timestamp AT TIME ZONE 'UTC'
    AND status_category IN ('triage', 'waiting_on_us', 'waiting_on_customer', 'blocked'))::int AS open
FROM issues
WHERE workspace_id = $1 AND status_category <> 'ignored' AND merged_into_issue_id IS NULL AND product_area IS NOT NULL
  AND created_at >= $4::date::timestamp AT TIME ZONE 'UTC' AND created_at < ($3::date + 1)::timestamp AT TIME ZONE 'UTC'
GROUP BY product_area HAVING count(*) FILTER (WHERE created_at >= $2::date::timestamp AT TIME ZONE 'UTC') > 0
ORDER BY created DESC, product_area
LIMIT 8
```

## Freshness
`freshness.pending_days` = days of the range (or of the previous period) changed since their last recompute — the
numbers for those days may lag by up to about a minute. `freshness.computed_at` = the latest recompute.
