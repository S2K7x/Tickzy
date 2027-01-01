# Runbook: roll back a release

Use it when a release made something worse and the correction is not minutes away. It takes about five minutes and loses no data.

1. Find the last good release: GitHub → Actions → Deploy → the last green production run → its commit.
2. Actions → *Deploy* → Run workflow: environment `production`, release = that full commit id. Approve.
   The image already exists, nothing is built. Its `release` step finds the newer migrations already there and changes nothing.
3. Check: the smoke test in the run is green; `fly status --app tickzy-production`; the symptom is gone.
4. Revert the commit on `main`, or the next merge brings it back.

**Without GitHub:**
```bash
fly deploy --app tickzy-production --config deploy/fly.production.toml --image registry.fly.io/tickzy-production:<commit> --ha=false
```

**Never undo a migration.** Each one must work with the release before it (expand → migrate → contract); CI installs the previous image on the new database on every change (`scripts/rehearse-release.sh`). If a migration itself damaged data, that is a restore: `restore.md`.
