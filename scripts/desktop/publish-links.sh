#!/usr/bin/env bash
# Move the prepared files to the latest main without running its code.
set -euo pipefail
files=(apps/site/public/downloads/manifest.json packaging/homebrew/hexbot{,-client}.rb)
git config user.name 'github-actions[bot]'
git config user.email '41898282+github-actions[bot]@users.noreply.github.com'
for attempt in 1 2 3; do
  git fetch --no-tags origin main
  git read-tree FETCH_HEAD
  git add -f -- "${files[@]}"
  if git diff --cached --quiet FETCH_HEAD; then exit 0; fi
  tree=$(git write-tree)
  commit=$(git commit-tree "$tree" -p FETCH_HEAD -m "release: $1")
  if git push origin "$commit:refs/heads/main"; then exit 0; fi
  echo "main changed during attempt $attempt"
done
exit 1
