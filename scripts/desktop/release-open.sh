#!/usr/bin/env bash
# Repository variables stop future runs. GitHub reads them when it queues
# the run, so also honor a live repository label with the same name.
set -euo pipefail
case "$CHANNEL" in
  stable) hold=PAUSE_STABLE ;;
  nightly) hold=PAUSE_NIGHTLY ;;
  *) exit 2 ;;
esac
labels=$(gh api --paginate "repos/$GITHUB_REPOSITORY/labels?per_page=100" --jq '.[].name')
if [[ "${PAUSED:-false}" == true ]] || grep -iqx "$hold" <<< "$labels"; then
  echo "::error::Publishing is paused by $hold"
  exit 1
fi
