#!/bin/sh
# Restores one backup into an EMPTY database: restore.sh <object name | file>   (docs/operations/runbooks/restore.md)
# Environment: RESTORE_OWNER_URL (the new database, never the running one), AGE_IDENTITY_FILE (the private key), and for
# an object name BACKUP_BUCKET and the rclone settings of backup.sh.
set -eu
: "${RESTORE_OWNER_URL:?}" "${AGE_IDENTITY_FILE:?}" "${1:?which backup}"
sql() { psql --no-psqlrc --quiet --tuples-only --no-align --set ON_ERROR_STOP=1 --dbname "$RESTORE_OWNER_URL" "$@"; }
if [ "$(sql --command "SELECT count(*) FROM pg_tables WHERE schemaname IN ('public', 'pgboss')")" != 0 ]; then
  echo "refused: the target database is not empty" >&2; exit 1
fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
if [ -f "$1" ]; then cp "$1" "$work/dump.age"; else rclone copyto "backup:${BACKUP_BUCKET:?}/$1" "$work/dump.age"; fi
age --decrypt --identity "$AGE_IDENTITY_FILE" --output "$work/dump" "$work/dump.age"
sql --file /usr/local/bin/prepare-restore.sql
pg_restore --exit-on-error --no-password --jobs="${RESTORE_JOBS:-4}" --dbname "$RESTORE_OWNER_URL" "$work/dump"
# Back to the rights the migrations leave behind.
sql --command "REVOKE CREATE ON SCHEMA public FROM tickzy_app, tickzy_system" --command "DO \$\$ BEGIN EXECUTE format('REVOKE CREATE ON DATABASE %I FROM tickzy_app', current_database()); END \$\$" --command "SET client_min_messages = error" --command "ANALYZE"
echo "restored: $(sql --command "SELECT count(*) || ' migrations, ' || (SELECT count(*) FROM workspaces) || ' workspaces, ' || (SELECT count(*) FROM messages) || ' messages' FROM _migrations")"
echo "next: run 'tickzy release' against it, then 'tickzy reapply-erasures'"
