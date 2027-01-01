#!/bin/sh
# One backup. Environment: DATABASE_OWNER_URL, BACKUP_BUCKET, BACKUP_AGE_RECIPIENT (public key; the private one never
# comes here), and the storage account as rclone settings (RCLONE_CONFIG_BACKUP_TYPE=s3, _PROVIDER, _ENDPOINT, …).
# With FILES_BUCKET (and RCLONE_CONFIG_FILES_*) attachments are mirrored too.
# Old backups are removed by the bucket's own lifecycle rule (30 days), not from here.
set -eu
set -o pipefail
: "${DATABASE_OWNER_URL:?}" "${BACKUP_BUCKET:?}" "${BACKUP_AGE_RECIPIENT:?}"
name="db/$(date -u +%Y/%m/%d)/tickzy-$(date -u +%Y%m%dT%H%M%SZ).dump.age"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# A dump that leaves rows out because of row-level security fails instead: pg_dump turns row_security off itself.
pg_dump --format=custom --compress=6 --no-password --dbname="$DATABASE_OWNER_URL" --file="$work/dump"
# Readable, and it holds the tables that matter.
pg_restore --list "$work/dump" > "$work/list"
for table in workspaces issues messages _migrations erasure_log; do
  grep -q "TABLE DATA public $table " "$work/list" || { echo "backup is incomplete: no data of $table" >&2; exit 1; }
done
age --recipient "$BACKUP_AGE_RECIPIENT" --output "$work/dump.age" "$work/dump"
rclone copyto --s3-no-check-bucket "$work/dump.age" "backup:$BACKUP_BUCKET/$name"
stored=$(rclone size --json "backup:$BACKUP_BUCKET/$name" | sed 's/.*"bytes":\([0-9]*\).*/\1/')
[ "$stored" = "$(wc -c < "$work/dump.age" | tr -d ' ')" ] || { echo "stored size differs" >&2; exit 1; }

if [ -n "${FILES_BUCKET:-}" ]; then
  # What disappears from the original is kept for 30 days under files-removed/ (lifecycle rule), then gone here as well.
  rclone sync --s3-no-check-bucket "files:$FILES_BUCKET" "backup:$BACKUP_BUCKET/files" --backup-dir "backup:$BACKUP_BUCKET/files-removed/$(date -u +%Y%m%d)"
fi
# Only now is it a backup: the service monitor alerts when this row gets too old.
psql --no-psqlrc --quiet --set ON_ERROR_STOP=1 --dbname "$DATABASE_OWNER_URL" --command "INSERT INTO ops_heartbeats (process) VALUES ('backup') ON CONFLICT (process) DO UPDATE SET seen_at = now()"
echo "backup stored: $name ($stored bytes)"
