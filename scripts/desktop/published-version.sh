#!/usr/bin/env bash
# Include withdrawn releases. A fixed version must be higher than every
# version someone could already have installed.
set -euo pipefail
gh release list --limit 200 --json tagName,isDraft \
  --jq '.[] | select(.isDraft | not) | .tagName' |
  sed -En 's/^v([0-9]+\.[0-9]+\.[0-9]+)$/\1/p' | sort -V | tail -1
