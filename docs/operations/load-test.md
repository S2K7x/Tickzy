# Load test report (TEST-7, T-605; NFR-1, NFR-2)

`scripts/load-test.sh <app image>` — the real image behind TLS, Postgres 17, one web and one worker process, each limited to **1 CPU and 1 GB**. One workspace with 20 000 issues and 100 000 messages. k6 sends 40 reads a second (list, issue, timeline, counters, reports, search) together with 15 customer emails a second, a tenth of them delivered twice. Halfway the worker is killed (`SIGKILL`) and started again 5 seconds later.

## Result, 2027-01-01, 40 s: passed

| Measured | Limit | Before the corrections | After |
|---|---|---|---|
| Reads, p95 | 150 ms | 11.9 s, and 738 requests never sent | **108 ms** |
| Search, p95 | 300 ms | — | **139 ms** |
| Email webhook, p95 | 500 ms | — | **27 ms** |
| Webhook → inbox, p95 | 5 s | grew without end: 2 emails/s were processed | **0.05 s** |
| The same around the killed worker, p95 / max | — | 15 min | **7.5 s / 8.3 s** |
| Emails in the inbox exactly once | all | — | **all 540** |
| Memory, web / worker | 1 GB | — | 106 MB / 101 MB |

40 reads and 15 emails a second are roughly 500 people working at the same moment and 50 000 emails in an hour: far beyond the first customers.

## What it found
1. **Inbox counters read every issue 70 times** (`/v1/issues/stats`): 1.6 s with 20 000 issues, and it blocked everything else. One pass per table now: 41 ms. It is still the slowest read (p95 181 ms on its own, inside the limit for reads together) and the first to look at when a workspace passes 50 000 issues.
2. **Each queue did one job every two seconds.** The worker now takes the next job as soon as one is done, and the relay wakes it.
3. **Jobs of a killed worker waited 15 minutes.** A heartbeat gives them back after 30 seconds.
4. **Search dropped the best matches**: with more than 5 000 matching issues it kept the oldest. It keeps the best and newest (migration 0042).

Later the same night a browser suite showed that **a database restart ended both processes**; corrected, and now part of `scripts/rehearse-release.sh`.

## Read the numbers with care
- Everything ran on one computer: no network between app and database. Within one region (Fly `fra` → Neon Frankfurt) add a few milliseconds per query, 3 to 8 queries per request. **Repeat on staging.**
- A dedicated CPU, not Fly's shared one, which slows down under lasting load.
- The search words occur in 2.5 % of the messages. In a first version they occurred in 14 %: search p95 was then **322 ms, over the limit**. A very common word in a large workspace can be that slow.
- Short: 40 seconds show throughput, not slow leaks. Watch the memory panel in the first weeks.
- Postmark was simulated, and replies to customers were not part of the load.
