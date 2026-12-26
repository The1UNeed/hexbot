#!/usr/bin/env bash
# The repository is public. Only the receipts go to Actions. Draft assets
# are available to maintainers during the trial, never to the public updater.
set -euo pipefail
: "${GH_TOKEN:?}" "${GITHUB_REPOSITORY:?}" "${DRAFT_ID:?}"
api="repos/$GITHUB_REPOSITORY/releases"
stage() {
  local file="$1"
  curl --fail --silent --show-error --retry 3 -X POST \
    -H "Authorization: Bearer $GH_TOKEN" -H 'Content-Type: application/octet-stream' \
    --upload-file "$file" "https://uploads.github.com/$api/$DRAFT_ID/assets?name=$file" >/dev/null
  shasum -a 256 "$file" > "$file.sha256"
}
fetch() {
  local file="$1" id
  id=$(jq -er --arg name "$file" '.assets[] | select(.name == $name) | .id' draft.json)
  gh api -H 'Accept: application/octet-stream' "$api/assets/$id" > "$file"
  shasum -a 256 -c "$file.sha256"
  tar -xf "$file"
  rm "$file"
}
case "$1" in
  store)
    name="$2"
    mkdir -p "artifacts/$name"
    if [[ $name == installer-* ]]; then
      cp installer-artifacts/* "artifacts/$name/"
    else
      shopt -s nullglob
      files=(apps/desktop/release/*.{dmg,zip,AppImage,deb,blockmap})
      if [[ -f apps/desktop/release/latest-linux.yml ]]; then files+=(apps/desktop/release/latest-linux.yml); fi
      cp "${files[@]}" "artifacts/$name/"
      if [[ $name == full-* ]]; then
        cp -R native-updates/daemon/native "artifacts/daemon-native-${name#full-}"
        if [[ $name == full-linux-x64 ]]; then
          mkdir artifacts/daemon-src
          cp hexbot-src-*.tar.gz artifacts/daemon-src/
        fi
      fi
    fi
    COPYFILE_DISABLE=1 tar -cf "$name.tar" artifacts
    stage "$name.tar"
    ;;
  retrieve|mac-test)
    gh api "$api/$DRAFT_ID" > draft.json
    jq -e --arg tag "candidate-$GITHUB_RUN_ID" --arg sha "$GITHUB_SHA" \
      '.draft and .tag_name == $tag and .target_commitish == $sha' draft.json >/dev/null
    builds=(mac-arm64 mac-x64 linux-x64)
    if [[ $1 == mac-test ]]; then builds=("mac-$2"); fi
    for build in "${builds[@]}"; do
      for name in {full,client,installer}-"$build"; do
        cp "receipts/$name.tar.sha256" .
        fetch "$name.tar"
      done
    done
    if [[ $1 == mac-test ]]; then
      echo "${DIGEST:?}  metadata.tar" > metadata.tar.sha256
      fetch metadata.tar
      for edition in full client; do
        cp "artifacts/$edition-mac-$2/"*.zip "dist/updates/$edition/mac/$2/"
      done
      cp "artifacts/installer-mac-$2/"hexbot-install-* "dist/updates/install/$VERSION/"
      cp -R "artifacts/daemon-native-mac-$2/." dist/updates/daemon/native/
    fi
    ;;
  seal)
    # Cover the complete public file set, including packages that are only
    # distributed on GitHub. Save the signed metadata alongside the packages.
    find dist/updates release -type f -print0 | sort -z | xargs -0 sha256sum > checksums
    find dist/updates -type f \( -name '*.yml' -o -name '*.json' -o -name '*.sig' -o -name '*.txt' \) -print0 |
      tar -cf metadata.tar --null -T - checksums
    stage metadata.tar
    echo "digest=$(cut -d' ' -f1 metadata.tar.sha256)" >> "$GITHUB_OUTPUT"
    echo "ready=$(date +%s)" >> "$GITHUB_OUTPUT"
    ;;
  verify)
    echo "${DIGEST:?}  metadata.tar" > metadata.tar.sha256
    fetch metadata.tar
    find dist/updates release -type f -print0 | sort -z | xargs -0 sha256sum | diff -u checksums -
    ;;
  *) exit 2 ;;
esac
