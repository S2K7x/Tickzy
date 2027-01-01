#!/usr/bin/env bash
# Rehearses a release with the real image on a production-like stack (ADR-065; deploy/rehearsal/compose.yml):
#   scripts/rehearse-release.sh <image> [previous-image]
# Config check, migrations as a non-superuser, web + worker behind TLS, smoke test, a customer's first journey, a release
# that must be refused, and with a previous image: update → roll back → update again. Removes its stack at the end
# (KEEP=1 leaves it running).
set -euo pipefail
cd "$(dirname "$0")/.."
NEW=$1 PREVIOUS=${2:-}
DIR=$(mktemp -d)
dc() { docker compose -f deploy/rehearsal/compose.yml "$@"; }
cleanup() { code=$?; if [ $code -ne 0 ]; then dc --profile release logs --tail 40 release web worker || true; fi; [ -n "${KEEP:-}" ] || dc --profile release down -v --remove-orphans >/dev/null 2>&1; rm -rf "$DIR"; exit $code; }
trap cleanup EXIT
release_of() { docker image inspect "$1" --format '{{range .Config.Env}}{{println .}}{{end}}' | sed -n 's/^RELEASE=//p'; }
node_in() { docker run --rm --init --network tickzy-rehearsal_default -v tickzy-rehearsal_ca:/ca:ro -v "$PWD:/repo:ro" -v "$DIR:/state:ro" -e NODE_EXTRA_CA_CERTS=/ca/caddy/pki/authorities/local/root.crt -e RELEASE="${RELEASE_EXPECTED:-}" -e WIDGET_ORIGIN=https://widget.tickzy-widget.test:8443 --entrypoint node "$IMAGE" --disable-warning=ExperimentalWarning "$@"; }
run_processes() { IMAGE=$1; export IMAGE; dc up -d --wait --wait-timeout 90 web worker >/dev/null 2>&1; RELEASE_EXPECTED=$(release_of "$1") node_in /repo/scripts/smoke.mjs https://app.tickzy.test:8443; }
deploy() { export IMAGE=$1; echo "== release $(release_of "$1"): config check and migrations"; dc run --rm release; run_processes "$1"; }

chmod 755 "$DIR"
export IMAGE=${PREVIOUS:-$NEW}
dc --profile release down -v --remove-orphans >/dev/null 2>&1 || true
dc up -d --wait db proxy postmark >/dev/null 2>&1

deploy "$IMAGE"
echo "== a customer's first journey"
node_in /repo/deploy/rehearsal/journey.mjs new > "$DIR/session.json"

if [ -n "$PREVIOUS" ]; then
  deploy "$NEW"; node_in /repo/deploy/rehearsal/journey.mjs check /state/session.json
  echo "== roll back to $(release_of "$PREVIOUS") on the newer database"
  run_processes "$PREVIOUS"; node_in /repo/deploy/rehearsal/journey.mjs check /state/session.json; node_in /repo/deploy/rehearsal/journey.mjs new >/dev/null
  echo "== and forward again"
  run_processes "$NEW"; node_in /repo/deploy/rehearsal/journey.mjs check /state/session.json
fi

export IMAGE=$NEW
echo "== the running application does not hold the owner credentials"
for s in web worker; do
  dc exec -T "$s" sh -c 'for p in /proc/[0-9]*; do [ "$(readlink $p/exe 2>/dev/null)" = /usr/local/bin/node ] && tr "\0" "\n" < $p/environ; done' > "$DIR/env"
  grep -q '^DATABASE_URL=' "$DIR/env" || { echo "FAIL could not read the environment of $s"; exit 1; }
  if grep -q '^DATABASE_OWNER_URL=' "$DIR/env"; then echo "FAIL $s holds DATABASE_OWNER_URL"; exit 1; fi
  echo "PASS $s: no DATABASE_OWNER_URL, runs as $(dc exec -T "$s" id -un)"
done
echo "== the database restarts under the running application"
started() { dc ps -q web worker | xargs docker inspect -f '{{.Name}} {{.State.StartedAt}} {{.State.Running}}' | sort; }
before=$(started); dc restart db >/dev/null 2>&1; dc up -d --wait db >/dev/null 2>&1
for _ in $(seq 30); do dc exec -T web node -e 'fetch("http://127.0.0.1:8080/readyz").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))' && break; sleep 1; done
[ "$(started)" = "$before" ] || { echo "FAIL a process ended"; dc ps -a; exit 1; }
echo "PASS web and worker kept running"
node_in /repo/deploy/rehearsal/journey.mjs new >/dev/null # sign-in, inbound email, worker, outbound email
echo "== a release with a broken configuration is refused before anything changes"
if dc run --rm -e AUTH_DEV_MODE=true release >"$DIR/refused" 2>&1; then echo "FAIL it was accepted"; exit 1; fi
grep -q "AUTH_DEV_MODE must never be enabled" "$DIR/refused" && echo "PASS refused: $(grep -m1 -o 'AUTH_DEV_MODE must.*' "$DIR/refused")"
echo "REHEARSAL PASSED"
