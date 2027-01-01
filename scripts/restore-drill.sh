#!/usr/bin/env bash
# Restore drill (ADR-065, docs/operations/runbooks/restore.md) with the real image and the real backup container:
#   scripts/restore-drill.sh <app image> <backup image>
# Customers work → backup to S3-compatible storage → a person is erased after it → the database server is lost → restore on
# a new server → migrations, login, erasures again → the same customers sign in and find everything. Removes its stack at the end.
set -euo pipefail
cd "$(dirname "$0")/.."
export IMAGE=$1 BACKUP_IMAGE=$2
DIR=$(mktemp -d); chmod 755 "$DIR"
OWNER=postgres://tickzy_owner:rehearsal-owner-password
dc() { docker compose -f deploy/rehearsal/compose.yml --profile restore --profile release "$@"; }
cleanup() { code=$?; [ $code -eq 0 ] || dc logs --tail 20 web worker storage || true; dc down -v --remove-orphans >/dev/null 2>&1; rm -rf "$DIR"; exit $code; }
trap cleanup EXIT
node_in() { docker run --rm --init --network tickzy-rehearsal_default -v tickzy-rehearsal_ca:/ca:ro -v "$PWD:/repo:ro" -v "$DIR:/state:ro" -e NODE_EXTRA_CA_CERTS=/ca/caddy/pki/authorities/local/root.crt --entrypoint node "$IMAGE" --disable-warning=ExperimentalWarning "$@"; }
backup_in() { docker run --rm --network tickzy-rehearsal_default -v "$DIR:/state:ro" -e BACKUP_BUCKET=backups -e RCLONE_CONFIG_BACKUP_TYPE=s3 -e RCLONE_CONFIG_BACKUP_PROVIDER=Rclone -e RCLONE_CONFIG_BACKUP_ENDPOINT=http://storage:9000 \
  -e RCLONE_CONFIG_BACKUP_ACCESS_KEY_ID=rehearsal -e RCLONE_CONFIG_BACKUP_SECRET_ACCESS_KEY=rehearsal-storage-key "$@"; }
query() { dc exec -T "$1" psql -X -U postgres -d tickzy -At -c "$2"; }
# Exact rows of every table; the job queue and the heartbeats move on their own.
counts() { query "$1" "SELECT table_name || '=' || (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM public.%I', table_name), false, true, '')))[1] FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'ops_heartbeats' ORDER BY 1"; }

dc down -v --remove-orphans >/dev/null 2>&1 || true
dc up -d --wait db proxy postmark storage >/dev/null 2>&1
dc run --rm release 2>/dev/null
dc up -d --wait web worker >/dev/null 2>&1
echo "== two customers work"
node_in /repo/deploy/rehearsal/journey.mjs new 2>/dev/null > "$DIR/a.json"
node_in /repo/deploy/rehearsal/journey.mjs new 2>/dev/null > "$DIR/b.json"
sleep 6 # the relay and the workers finish what the two started
echo "== backup"
docker run --rm "$BACKUP_IMAGE" age-keygen 2>/dev/null > "$DIR/identity"; chmod 644 "$DIR/identity"
counts db > "$DIR/before"
started=$(date +%s)
backup_in -e DATABASE_OWNER_URL="$OWNER@db:5432/tickzy" -e BACKUP_AGE_RECIPIENT="$(sed -n 's/^# public key: //p' "$DIR/identity")" "$BACKUP_IMAGE" backup.sh | tee "$DIR/backup.log"
echo "   took $(($(date +%s) - started)) s"
object=$(sed -n 's/^backup stored: \([^ ]*\) .*/\1/p' "$DIR/backup.log")
[ "$(query db "SELECT count(*) FROM ops_heartbeats WHERE process = 'backup'")" = 1 ] && echo "PASS the service monitor knows about the backup"
backup_in "$BACKUP_IMAGE" sh -c "rclone cat --head 30 backup:backups/$object" | grep -aq '^age-encryption.org' && echo "PASS the stored backup is encrypted"

echo "== after the backup, one customer erases a person"
node_in /repo/deploy/rehearsal/journey.mjs erase /state/a.json

echo "== the database server is lost; restore on a new one"
dc stop web worker >/dev/null 2>&1
started=$(date +%s)
dc up -d --wait db-restored >/dev/null 2>&1
backup_in -e RESTORE_OWNER_URL="$OWNER@db-restored:5432/tickzy" -e AGE_IDENTITY_FILE=/state/identity "$BACKUP_IMAGE" restore.sh "$object"
counts db-restored > "$DIR/after"
diff "$DIR/before" "$DIR/after" && echo "PASS every table has exactly the rows it had ($(wc -l < "$DIR/after") tables)"
if backup_in -e RESTORE_OWNER_URL="$OWNER@db-restored:5432/tickzy" -e AGE_IDENTITY_FILE=/state/identity "$BACKUP_IMAGE" restore.sh "$object" >/dev/null 2>&1; then echo "FAIL restored over a database in use"; exit 1; fi
echo "PASS a second restore over it is refused"
export DB_HOST=db-restored
dc run --rm release 2>/dev/null
person="SELECT count(*) FROM contact_identities WHERE external_key = 'jane@customer.example'"
[ "$(query db-restored "$person")" = 2 ] && echo "PASS as expected, the erased person is back in the restored data"
dc run --rm -e REPLACED_OWNER_URL="$OWNER@db:5432/tickzy" release reapply-erasures 2>/dev/null
[ "$(query db-restored "$person")" = 1 ] || { echo "FAIL the erased person is still there"; exit 1; }
echo "PASS erased again; the other customer's contact of the same name is untouched"
dc up -d --wait web worker >/dev/null 2>&1
echo "   from empty server to serving customers: $(($(date +%s) - started)) s"
node_in /repo/deploy/rehearsal/journey.mjs check /state/a.json erased
node_in /repo/deploy/rehearsal/journey.mjs check /state/b.json
node_in /repo/deploy/rehearsal/journey.mjs new >/dev/null 2>&1 && echo "PASS new customers can work on it"
# The tenant wall must survive a restore: no rights, owners or policies lost.
shape="SELECT md5(string_agg(x, '|' ORDER BY x)) FROM (SELECT 'p' || tablename || policyname || roles::text || coalesce(qual, '') || coalesce(with_check, '') AS x FROM pg_policies UNION ALL SELECT 't' || n.nspname || relname || relrowsecurity || relforcerowsecurity || pg_get_userbyid(relowner) || (SELECT coalesce(string_agg(a::text, ',' ORDER BY a::text), '') FROM unnest(relacl) a) FROM pg_class c JOIN pg_namespace n ON n.oid = relnamespace WHERE n.nspname IN ('public', 'pgboss') AND relkind IN ('r', 'p', 'v', 'S') UNION ALL SELECT 'f' || p.oid::regprocedure || pg_get_userbyid(proowner) || prosecdef || (SELECT coalesce(string_agg(a::text, ',' ORDER BY a::text), '') FROM unnest(proacl) a) FROM pg_proc p WHERE pronamespace = 'public'::regnamespace AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')) s"
[ "$(query db "$shape")" = "$(query db-restored "$shape")" ] || { echo "FAIL rights differ from the original"; exit 1; }
echo "PASS policies, owners and rights are identical"
echo "DRILL PASSED"
