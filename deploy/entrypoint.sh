#!/bin/sh
# tickzy web | worker | all   run that process
# tickzy release              check the configuration, migrate, make sure the app can log in (Fly's release_command)
# tickzy reapply-erasures     after a restore (docs/operations/runbooks/restore.md)
set -eu
cd /app/apps/server
case "${1:-web}" in
  web|worker|all|api|ingest)
    # The running application never holds the owner credentials: a hole in it must not be a way around RLS.
    exec env -u DATABASE_OWNER_URL node src/main.ts "--role=$1" ;;
  release)
    node src/cli/check-config.ts
    exec node /app/packages/db/src/cli/migrate.ts --app-login ;;
  reapply-erasures)
    exec node src/cli/reapply-erasures.ts ;;
  *)
    exec "$@" ;;
esac
