#!/usr/bin/env bash
# Load test (TEST-7, NFR-1, NFR-2; report: docs/operations/load-test.md): scripts/load-test.sh <app image>
# 20 000 issues and 100 000 messages in one workspace; people read while customers' emails arrive, and the worker is killed
# halfway. Passes when reads stay under 150 ms (p95), and every email is in the inbox exactly once.
set -euo pipefail
cd "$(dirname "$0")/.."
export IMAGE=$1 RATE_LIMIT=10000000 APP_CPUS=${APP_CPUS:-1} APP_MEMORY=${APP_MEMORY:-1g}
SECONDS_LOAD=${LOAD_SECONDS:-40} READS=${READS:-40} EMAILS=${EMAILS:-15}
DIR=$(mktemp -d); chmod 755 "$DIR"
dc() { docker compose -f deploy/rehearsal/compose.yml --profile release "$@"; }
cleanup() { code=$?; dc down -v --remove-orphans >/dev/null 2>&1; rm -rf "$DIR"; exit $code; }
trap cleanup EXIT
query() { dc exec -T db psql -X -U postgres -d tickzy -At -c "$1"; }
dc down -v --remove-orphans >/dev/null 2>&1 || true
dc up -d --wait db proxy postmark >/dev/null 2>&1
dc run --rm release >/dev/null 2>&1
dc up -d --wait web worker >/dev/null 2>&1
docker run --rm --init --network tickzy-rehearsal_default -v tickzy-rehearsal_ca:/ca:ro -v "$PWD:/repo:ro" -e NODE_EXTRA_CA_CERTS=/ca/caddy/pki/authorities/local/root.crt --entrypoint node "$IMAGE" /repo/deploy/rehearsal/journey.mjs new 2>/dev/null > "$DIR/state"
ws=$(sed 's/.*"workspace":"\([^"]*\)".*/\1/' "$DIR/state")
dc exec -T db psql -X -q -U postgres -d tickzy -v ws="$ws" -v issues=20000 < deploy/loadtest/seed.sql
echo "== $READS reads/s and $EMAILS emails/s for $SECONDS_LOAD s; each process: $APP_CPUS CPU, $APP_MEMORY"
( sleep $((SECONDS_LOAD / 2)); docker kill -s KILL tickzy-rehearsal-worker-1 >/dev/null; sleep 5; docker start tickzy-rehearsal-worker-1 >/dev/null ) &
killer=$!
k6=0
docker run --rm --network tickzy-rehearsal_default -v tickzy-rehearsal_ca:/ca:ro -v "$PWD/deploy/loadtest:/load:ro" -e SSL_CERT_FILE=/ca/caddy/pki/authorities/local/root.crt \
  -e STATE="$(cat "$DIR/state")" -e SECONDS="$SECONDS_LOAD" -e READS="$READS" -e EMAILS="$EMAILS" grafana/k6:latest run --quiet /load/load.js || k6=$?
docker stats --no-stream --format 'memory {{.Name}}: {{.MemUsage}}' tickzy-rehearsal-web-1 tickzy-rehearsal-worker-1
wait $killer
for _ in $(seq 60); do [ "$(query "SELECT count(*) FROM inbound_events WHERE status = 'received'")" = 0 ] && break; sleep 1; done
sent=$(( SECONDS_LOAD * EMAILS )); unique=$(( sent - sent / 10 ))
got=$(query "SELECT count(*) FROM messages WHERE workspace_id = '$ws' AND external_id LIKE '%load-%'")
distinct=$(query "SELECT count(DISTINCT body_text) FROM messages WHERE workspace_id = '$ws' AND external_id LIKE '%load-%'")
bad=$(query "SELECT count(*) FROM inbound_events WHERE status <> 'processed'")
echo "emails: $sent delivered, $unique different; in the inbox: $got messages, $distinct different; not processed: $bad"
speed() { query "SELECT 'p50 ' || round((percentile_cont(0.5) WITHIN GROUP (ORDER BY s))::numeric, 2) || ' s, p95 ' || round((percentile_cont(0.95) WITHIN GROUP (ORDER BY s))::numeric, 2) || ' s, max ' || round(max(s)::numeric, 2) || ' s (' || count(*) || ' emails)' FROM (SELECT extract(epoch FROM processed_at - received_at) AS s, received_at, min(received_at) OVER () AS first FROM inbound_events WHERE payload->>'Subject' LIKE '%Load %') x WHERE $1"; }
half=$((SECONDS_LOAD / 2))
echo "webhook → inbox, worker running: $(speed "received_at < first + interval '$((half - 3)) seconds'")"
echo "webhook → inbox, worker killed and restarted: $(speed "received_at >= first + interval '$((half - 3)) seconds'")"
# k6 may start a run or two more or less than rate × time: compare with what the web process stored.
stored=$(query "SELECT count(*) FROM inbound_events WHERE payload->>'Subject' LIKE '%Load %'")
[ "$got" = "$stored" ] && [ "$got" = "$distinct" ] && [ "$bad" = 0 ] || { echo "FAIL emails were lost or doubled (stored: $stored)"; exit 1; }
echo "PASS every accepted email is in the inbox exactly once, although the worker was killed halfway"
slow=$(query "SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM processed_at - received_at)) > 5 FROM inbound_events WHERE payload->>'Subject' LIKE '%Load %' AND received_at < (SELECT min(received_at) FROM inbound_events WHERE payload->>'Subject' LIKE '%Load %') + interval '$((half - 3)) seconds'")
[ "$slow" = f ] || { echo "FAIL emails took longer than 5 s to reach the inbox (NFR-1)"; exit 1; }
[ $k6 = 0 ] || { echo "FAIL a limit of the load test was exceeded"; exit 1; }
echo "LOAD TEST PASSED"
