#!/usr/bin/env bash
# The signed JSON goes last. The shell installer already needs the text
# index when it sees a Stable manifest for the first time.
set -euo pipefail
for edition in full client; do
  for platform in mac/arm64 mac/x64 linux/x64; do
    prefix=nightly
    if [[ $CHANNEL == stable ]]; then prefix=latest; fi
    path="$edition/$platform/$prefix-${platform%/*}.yml"
    aws s3 cp "dist/updates/$path" "s3://$R2_BUCKET/$path" --no-progress --cache-control no-cache --content-type text/yaml
  done
done
if [[ $CHANNEL == stable ]]; then
  printf 'true\n' | aws s3 cp - "s3://$R2_BUCKET/install/stable-started" --no-progress --cache-control no-cache
fi
aws s3 cp "dist/updates/install/$CHANNEL.txt" "s3://$R2_BUCKET/install/$CHANNEL.txt" --no-progress --cache-control no-cache --content-type text/plain
aws s3 cp "dist/updates/install/$CHANNEL.json" "s3://$R2_BUCKET/install/$CHANNEL.json" --no-progress --cache-control no-cache --content-type application/json
