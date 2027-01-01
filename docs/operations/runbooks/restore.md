# Runbook: restore the database

**Which way?**
| What happened | Way | Loses |
|---|---|---|
| Data damaged or deleted, Neon works | A. Neon's history | Everything after the chosen minute |
| The Neon project or account is gone | B. Our encrypted backup | Up to a day |

Always restore **beside** the running database, look, then switch. Only what is in the old one and not in the new one is lost: if the old one still answers, keep it.

First stop writing, or messages arriving now are lost with the old database:
```bash
fly scale count web=0 worker=0 --app tickzy-production
```
Postmark (hours) and Slack (about an hour) send again what they could not deliver meanwhile.

## A. Neon's history
Neon console → Branches → new branch from `main` **at a time** just before the damage. Look at it with `psql`. Then go to *Switch*.

## B. Our backup
1. A new Neon project, database `tickzy`, Postgres 17, empty.
2. On a trusted computer with Docker, with the private key:
   ```bash
   docker build -t tickzy-backup deploy/backup
   ```
   List the backups with `rclone ls backup:<bucket>/db` (same settings as the backup app), then:
   ```bash
   docker run --rm --env-file restore.env -v "$PWD/tickzy-backup.key:/key:ro" -e AGE_IDENTITY_FILE=/key tickzy-backup restore.sh db/2027/01/01/tickzy-20270101T030000Z.dump.age
   ```
   `restore.env`: `RESTORE_OWNER_URL` (the **new** database, `?sslmode=verify-full&sslrootcert=system`), `BACKUP_BUCKET`, `RCLONE_CONFIG_BACKUP_*`. It refuses a database that is not empty. The key file must be readable for the container's user.
3. Files: only if the attachments bucket is lost too, copy `files/` of the backup bucket into the new one.

## Switch
1. Set `DATABASE_OWNER_URL` and `DATABASE_URL` of the restored database (`fly secrets set --stage …`). Keep the old values.
2. **Erase again who was erased since** — a legal duty, not a detail. If the old database still answers:
   ```bash
   docker run --rm --env-file app.env -e REPLACED_OWNER_URL=<old owner url> <image> reapply-erasures
   ```
   after `docker run --rm --env-file app.env <image> release` (`app.env`: the production settings with the new database). If the old one is gone, go through the erasure and deletion requests received since the backup by hand.
3. Deploy the running release (workflow *Deploy*), then `fly scale count web=1 worker=1 --app tickzy-production`.
4. Smoke test; sign in; newest issue is from when you expect; an email in and out.
5. Point the backup app at the new database and start one backup now.
6. Write to customers what is missing, and the postmortem.

## Drill log
A backup that was never restored is a hope. Automatic on every change in CI (`scripts/restore-drill.sh`); by hand against real services **before the first customer, then every quarter**.

| Date | Where | Backup | Result |
|---|---|---|---|
| 2027-01-01 | Local, real images, Postgres 17, S3-compatible storage | Encrypted, 51 tables | Passed: all rows, policies, owners and rights identical; an erased person erased again; 10 s from empty server to serving |
| | Neon + R2, staging | | **to do (founder + agent), gate for production** |
