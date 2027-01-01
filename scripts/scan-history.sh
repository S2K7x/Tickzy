#!/usr/bin/env bash
# Secret scan of the whole git history (SEC-12, T-604): every version of every file, with the rules of `pnpm secrets`.
# A secret found here must be revoked: removing it from the history does not take it back. Needs a full clone.
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(git rev-parse --is-shallow-repository)" = false ] || { echo "this is a shallow clone: run 'git fetch --unshallow' first"; exit 2; }
dir=$(mktemp -d "$PWD/.history-scan-XXXXXX"); trap 'rm -rf "$dir"' EXIT
# <blob> <path> for every file version reachable from any branch or tag; the lockfile holds no secrets but many hashes.
git rev-list --objects --all | git cat-file --batch-check='%(objecttype) %(objectname) %(objectsize) %(rest)' \
  | awk '$1 == "blob" && $3 < 2000000 && $4 !~ /pnpm-lock.yaml$/ && $4 !~ /\.(png|jpg|ico|woff2?|pdf)$/' > "$dir/.list"
while read -r _ blob _ path; do
  mkdir -p "$dir/$blob"; git cat-file blob "$blob" > "$dir/$blob/$(basename "$path")"
done < "$dir/.list"
echo "$(wc -l < "$dir/.list") file versions in $(git rev-list --all --count) commits"
status=0
pnpm exec secretlint --secretlintrc .secretlintrc.json --secretlintignore /dev/null "$dir/**/*" || status=1
if grep -rlE -- '-----BEGIN ([A-Z]+ )*PRIVATE KEY-----[[:space:]]*$' "$dir"; then echo "private key in the history"; status=1; fi
[ $status = 0 ] && echo "no secrets in the history"
exit $status
