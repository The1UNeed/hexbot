#!/usr/bin/env bash
# Never overwrite a versioned file. A retry can only succeed if the public
# bytes are identical, checked by release-health before the feeds move.
set -euo pipefail
cd dist/updates
find . -type f -print0 | while IFS= read -r -d '' file; do
  key=${file#./}
  case "$key" in
    *.yml|install/stable.json|install/stable.txt|install/nightly.json|install/nightly.txt) continue ;;
    *.json) type=application/json ;;
    *.apk) type=application/vnd.android.package-archive ;;
    *) type=application/octet-stream ;;
  esac
  [[ "$key" == *"$VERSION"* ]] || { echo "Missing version in $key"; exit 1; }
  if ! result=$(aws s3api put-object --bucket "$R2_BUCKET" --key "$key" --body "$file" \
      --if-none-match '*' --content-type "$type" --cache-control 'public, max-age=31536000, immutable' 2>&1); then
    [[ "$result" == *PreconditionFailed* ]] || { echo "$result" >&2; exit 1; }
    echo "Checking the existing copy of $key"
  fi
done
