#!/usr/bin/env bash
# Restore a failed tag build without changing the tag or publishing npm packages.
set -euo pipefail

repo="repos/$GITHUB_REPOSITORY"
draft() {
  gh api "$repo/releases/$DRAFT_ID" | jq -e --arg tag "$TAG" 'select(.draft and .tag_name == $tag)'
}

if [[ $1 == verify-draft ]]; then
  shift
  # Compare the complete uploaded asset set with the locally validated files.
  sha256sum "$@" | awk '{n=split($2,p,"/");print p[n],"sha256:"$1}' | sort > expected-assets
  draft | jq -r '.assets[] | [.name,.digest] | join(" ")' | sort > uploaded-assets
  diff -u expected-assets uploaded-assets
  exit 0
fi

[[ $1 == collect && $SOURCE_RUN =~ ^[0-9]+$ ]]
[[ $DMG_HASHES =~ ^[0-9a-f]{64},[0-9a-f]{64}$ ]]
gh api "$repo/actions/runs/$SOURCE_RUN" | jq -e --arg sha "$RELEASE_SHA" --arg tag "$TAG" '
  .event == "push" and .head_sha == $sha and .head_branch == $tag and
  .path == ".github/workflows/release-packages.yml" and .status == "completed"'
mkdir -p recovered
gh api "$repo/actions/runs/$SOURCE_RUN/artifacts?per_page=100" > artifacts.json
for platform in windows linux; do
  ext=exe
  if [[ $platform == linux ]]; then ext=tar.gz; fi
  for arch in x64 arm64; do
    target="$platform-$arch"
    name="codexhost-$VERSION-$target.$ext"
    info=$(jq -er --arg name "codexhost-$target" '
      [.artifacts[] | select(.name == $name and (.expired | not))] |
      select(length == 1) | .[0] | [.id,.digest] | @tsv' artifacts.json)
    read -r id digest <<< "$info"
    gh api "$repo/actions/artifacts/$id/zip" > package.zip
    [[ $digest == "sha256:$(sha256sum package.zip | cut -d' ' -f1)" ]]
    unzip -p package.zip "*/$name" > "recovered/$name"
    test -s "recovered/$name"
  done
done

DRAFT_ID=$(gh api --paginate "$repo/releases" | jq -r --arg t "$TAG" '.[] | select(.tag_name == $t) | .id')
if [[ -z $DRAFT_ID ]]; then
  DRAFT_ID=$(gh api -X POST "$repo/releases" -f tag_name="$TAG" -f name="codexhost $VERSION" \
    -F draft=true -F body=@release-notes.md --jq .id)
fi
[[ $DRAFT_ID =~ ^[0-9]+$ ]]
echo "draft_id=$DRAFT_ID" >> "$GITHUB_OUTPUT"
for arch in arm64 x64; do
  name="codexhost-$VERSION-macos-$arch.dmg"
  hash=${DMG_HASHES%,*}
  if [[ $arch == x64 ]]; then hash=${DMG_HASHES#*,}; fi
  for _ in {1..120}; do
    id=$(draft | jq -r --arg name "$name" '.assets[] | select(.name == $name and .state == "uploaded") | .id')
    if [[ -n $id ]]; then break; fi
    sleep 10
  done
  [[ $id =~ ^[0-9]+$ ]]
  gh api -H 'Accept: application/octet-stream' "$repo/releases/assets/$id" > "recovered/$name"
  echo "$hash  recovered/$name" | sha256sum -c -
done
