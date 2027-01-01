# Deployment (T-606, ADR-065)

One container image runs everything. Fly.io runs it, Neon is the database, Cloudflare R2 keeps files and backups.

| Process | Command | What it does |
|---|---|---|
| web (1 machine) | `web` | Web app, API, WebSocket, provider webhooks, files and widget origins, service monitor |
| worker (1 machine) | `worker` | Queue consumers and timers |
| release (temporary) | `release` | Checks the configuration, migrates, sets the app role's password; if it fails nothing changes |
| clamav (own app, private) | `clamav/clamav` | Virus scanner, reachable only at `<app>.flycast:3310` |
| backup (own app, daily) | `deploy/backup` | Encrypted database dump, mirror of the files |

**How a release travels:** merge to `main` → CI → the `Deploy` workflow builds the image, migrates and deploys **staging**, smoke test → a person approves → the *same* image goes to **production**, smoke test. Until the repository variables below exist, the workflow does nothing.

Everything was rehearsed locally and in CI with the real image (`scripts/rehearse-release.sh`, `scripts/restore-drill.sh`). **It has never run on Fly.io, Neon or R2**: there were no accounts. Treat the first staging deployment as the test of this page, and correct the page where it is wrong.

## 1. Accounts and domains
1. **Three registrable domains** (not subdomains of one): the app (`app.example.com`), files (`files.example-usercontent.com`), the widget (`widget.example-widget.com`). A file or a customer's page must never share a site with the sign-in cookie. Staging uses subdomains of its own, e.g. `app.staging.example.com`.
2. **Neon**, region Frankfurt, Postgres 17: one project per environment.
   - Database `tickzy`. The project's default role (`neondb_owner`) is the **owner**: it may create roles and bypass row security, which the migrations need. The application never gets it.
   - Production: **turn off scale to zero**, set the history retention (point-in-time restore) to at least 7 days.
   - Use the **direct** host, not the one with `-pooler`: the app keeps `LISTEN` connections and session settings.
3. **Cloudflare R2**: choose *Specify jurisdiction → European Union* when creating each bucket (it cannot be changed later, and a "location hint" is no guarantee). Such buckets answer only at `https://<account-id>.eu.r2.cloudflarestorage.com`: use that address for `S3_ENDPOINT` and the two `RCLONE_CONFIG_*_ENDPOINT`. A private bucket for attachments and, with a separate token, one for backups. Add to the backup bucket a lifecycle rule that deletes `db/` and `files-removed/` after 30 days and a bucket lock of 30 days on `db/`, so that a stolen token cannot delete the backups.
4. **Fly.io**, an organisation with a payment method, two-factor sign-in for everybody.
5. **Sentry** project (Node), EU region. **Postmark** (stores emails in the **United States** for 45 days; the Retention Add-on lowers it to 7): see `.env.example`; **Google/Microsoft**: `sign-in-providers.md`; **Slack**: `slack-app.md`.

## 2. Create the apps
For each environment (`staging`, then `production`). App names are global on Fly: if one is taken choose another and use it everywhere below.

```bash
fly apps create tickzy-staging
```
```bash
fly apps create tickzy-clamav-staging && fly volumes create signatures --app tickzy-clamav-staging --region fra --size 5 --yes
```
```bash
fly deploy --app tickzy-clamav-staging --config deploy/clamav/fly.toml --flycast --ha=false
```

## 3. Secrets
Write them to a file outside the repository, then delete it: `fly secrets import --stage --app tickzy-staging < secrets.txt`. Different values in each environment.

| Name | Value |
|---|---|
| `DATABASE_OWNER_URL` | Neon owner, direct host, `?sslmode=verify-full`. Used by `release` only; `web` and `worker` drop it at start |
| `DATABASE_URL` | The same host and database, user `tickzy_app`, a password you generate (`openssl rand -hex 24`); `release` gives it to the role |
| `APP_ORIGIN`, `FILES_ORIGIN`, `WIDGET_ORIGIN` | `https://…`, three different sites |
| `EMAIL_FROM_ADDRESS`, `POSTMARK_SERVER_TOKEN`, `POSTMARK_ACCOUNT_TOKEN` | Postmark |
| `INBOUND_EMAIL_DOMAIN`, `POSTMARK_INBOUND_USER`, `POSTMARK_INBOUND_PASSWORD` | Inbound email; the password at least 24 characters |
| `ATTACHMENT_STORAGE=s3`, `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | R2, attachments bucket |
| `FILES_SIGNING_SECRET` | `openssl rand -hex 32` |
| `ATTACHMENT_SCANNER=clamav`, `CLAMD_HOST` | `<clamav app>.flycast` |
| `TOKEN_ENCRYPTION_KEYS` | `k2027a:` + `openssl rand -base64 32`. **Also keep it in the password manager**: without it every stored Slack token is lost |
| `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET` | When the Slack app exists |
| `GOOGLE_*`, `MICROSOFT_*` | When the sign-in apps exist |
| `SENTRY_DSN` | Error tracking |
| `AI_PROVIDER=anthropic`, `ANTHROPIC_API_KEY` | Only once the zero-retention terms are signed |

The configuration is checked before anything changes: a missing or unsafe value stops the release with its name.

## 4. GitHub
Settings → Environments:

| Where | Name | Value |
|---|---|---|
| Repository variables | `FLY_STAGING_APP`, `FLY_PRODUCTION_APP` | App names. Setting one switches that deployment on: do it last |
| Environments `staging`, `production`: variables | `APP_ORIGIN`, `FILES_ORIGIN`, `WIDGET_ORIGIN` | As above |
| Both: secret | `FLY_API_TOKEN` | `fly tokens create deploy --app <app>` — one per app |
| `production`: secret | `FLY_STAGING_READ_TOKEN` | A deploy token of the staging app (to copy its image) |
| `production` | Required reviewers; deployment branch `main` only | You |

Protect `main`: required checks `check`, `browser (…)` and `image`, no force push.

## 5. First deployment
1. Set `FLY_STAGING_APP`, then run the *Deploy* workflow by hand: environment `staging`, release = full commit id of `main`.
2. Certificates and DNS: `fly certs add app.staging.example.com --app tickzy-staging` and the same for the files and widget hosts; create the DNS records it prints, **DNS only** (no Cloudflare proxy: it would change the client address the rate limits rely on).
3. Check from outside:
   ```bash
   RELEASE=<commit> WIDGET_ORIGIN=https://… FILES_ORIGIN=https://… node scripts/smoke.mjs https://app.staging.example.com
   ```
4. **Client address:** sign in, then read `fly logs --app tickzy-staging`: `remoteAddress` must be *your* public address. If it is an address of Fly, `TRUST_PROXY` is wrong: everybody would share one rate limit.
5. By hand, in a browser: sign in by email, with Google, with Microsoft; send an email to the forwarding address and answer it; the widget on a test page; a file in both directions, and the [EICAR test file](https://www.eicar.org/download-anti-malware-testfile/) which must be refused.
6. Backup (below), then a restore into an empty Neon project: `runbooks/restore.md`. This is the gate for production.
7. The same for production.

## 6. Daily backup
The private key is made on your own computer and stays off every server: `age-keygen -o tickzy-backup.key`. Keep two offline copies (password manager and paper). **If it is lost, the backups are worthless.**

```bash
fly apps create tickzy-backup
```
Secrets of this app: `DATABASE_OWNER_URL`, here ending in `?sslmode=verify-full&sslrootcert=system` (Postgres' own tools need the second part, the application must not have it); `BACKUP_BUCKET`; `BACKUP_AGE_RECIPIENT` (the `age1…` public key); `RCLONE_CONFIG_BACKUP_TYPE=s3`, `RCLONE_CONFIG_BACKUP_PROVIDER=Cloudflare`, `RCLONE_CONFIG_BACKUP_ENDPOINT`, `RCLONE_CONFIG_BACKUP_ACCESS_KEY_ID`, `RCLONE_CONFIG_BACKUP_SECRET_ACCESS_KEY`; for the files `FILES_BUCKET` and the same five as `RCLONE_CONFIG_FILES_*` with a **read-only** token.

```bash
fly machine run deploy/backup --app tickzy-backup --region fra --schedule daily --vm-memory 1024
```
It runs once at creation, then daily: `fly logs --app tickzy-backup` must say `backup stored`. The service monitor alerts when there has been none for 30 hours, but only after the first one succeeded. Without Neon's own history, up to a day of data would be lost with the database; with it, minutes.

## 7. Roll back
`runbooks/rollback.md`. In short: run *Deploy* by hand with the previous commit. Never undo a migration: every migration must work with the release before it (rehearsed in CI on each change).

## Limits to know
- **One web machine** (ADR-065): rate limits are in its memory. If it dies Fly starts another within about a minute; a second one needs a shared store first (TM-1).
- Fly's scheduled machines run "about daily", not at a chosen hour.
- Updating ClamAV: redeploy its app monthly; signatures update by themselves.
