# Keeping Tickzy up to date (security routine)

What runs by itself, what a person does, and how fast. Rules for incidents: [`runbooks/incident.md`](runbooks/incident.md).

## By itself
| What | When | Where |
|---|---|---|
| Pull requests for npm packages, GitHub actions and base images | Weekly (actions: monthly) | `.github/dependabot.yml` |
| Pull requests for security fixes, without waiting | Within a day or so of an advisory | Dependabot security updates, **once switched on** (below) |
| All checks again on `main` with no change of ours: dependency advisories, secrets, static analysis, image scan, release rehearsal | Mondays, 04:23 UTC | `schedule` in `.github/workflows/ci.yml` |
| Virus signatures | Every day | ClamAV itself |

A new version waits **14 days** before it is proposed: most poisoned releases are discovered within days. Security fixes do not wait.

Dependabot only proposes. CI runs on each pull request, a person merges, and merging deploys to staging first.

## Switch on once (founder)
- [ ] GitHub › repository › Settings › *Advanced Security*: **Dependabot alerts** and **Dependabot security updates**.
- [ ] GitHub › your account › Settings › Notifications › *Actions*: email for failed workflows. Otherwise the Monday run fails in silence.
- [ ] Merge this file to `main`: schedules and Dependabot only work from the default branch. GitHub also pauses schedules in a public repository after 60 days without activity; it sends an email, and one click resumes them.

## Each Monday, 15 minutes
1. Is the scheduled CI run green? If not, the failing step names the package or the image.
2. Dependabot pull requests: read the release notes of anything that touches sign-in, database, encryption, HTML or file handling. CI green → merge, **one at a time**.
3. Look at staging for a few minutes (`/readyz`, one message in, one reply out), then approve production.

## How fast
| Advisory | Deadline in production |
|---|---|
| Critical or high, and our code can be reached through it, or it is being exploited | **24 h**; treat as an incident |
| Critical or high, not reachable | 7 days |
| Moderate | 30 days |
| Low, or development tools only | With the normal updates |

No fix yet? Write in an issue: what is exposed, what limits it, and when to look again. To accept one advisory, add its id to `auditConfig.ignoreGhsas` in `pnpm-workspace.yaml` with the reason and an end date. Never lower the audit level.

A fixed version younger than 14 days is fine for a security fix: check that the advisory names it, and say so in the pull request.

## By hand
| What | How often | How |
|---|---|---|
| `clamav/clamav:stable` image | Monthly | `fly deploy` again with `deploy/clamav/fly.toml` (the scanner is away for a few minutes; files wait) |
| Alpine packages in the backup image (`age`, `rclone`) | Monthly | Redeploy the backup app, then check that the next backup succeeded |
| The Trivy image pinned in `ci.yml` | Quarterly | New version and digest, by hand: Dependabot does not read it there |
| `overrides` in `pnpm-workspace.yaml` | Quarterly | Remove the ones that are no longer needed; `pnpm audit:deps` must stay clean |
| Access to GitHub, Fly, Neon, Cloudflare, Postmark, Sentry | Quarterly | Remove what is unused; two-factor everywhere |
| Keys and passwords | Yearly, and after any doubt | [`runbooks/key-rotation.md`](runbooks/key-rotation.md) |
| Restore a real backup | Quarterly | [`runbooks/restore.md`](runbooks/restore.md) |

## Dates to remember
- **Node.js 22 gets no more fixes after 30 April 2027** ([release schedule](https://endoflife.date/nodejs)). Move to Node 24 (supported until April 2028) or 26 (April 2029) **by the end of March 2027**: `Dockerfile`, `ci.yml`, `engines`, `@types/node`, then every suite and the release rehearsal.
- Postgres 17 is supported until November 2029. A major version is a project of its own: server, backup image and restore drill together.
