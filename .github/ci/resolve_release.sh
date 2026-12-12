#!/usr/bin/env bash
# A read-only token can list published releases. Hidden drafts are verified in stage-draft.
set -euo pipefail
manifest=.github/ci/release.json
tag=$(jq -er '.tag | strings' "$manifest")
id=$(jq -er '.release_id | numbers' "$manifest")
[[ "$tag" =~ ^release-[0-9.]+$ && "$id" =~ ^[1-9][0-9]*$ ]] || { echo "Invalid release ID or tag" >&2; exit 1; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
draft=true
for ((page=1; ; page++)); do
  url="$GITHUB_API_URL/repos/$GITHUB_REPOSITORY/releases?per_page=100&page=$page"
  if ! status=$(curl --silent --show-error --fail --retry 3 --retry-max-time 45 \
    --connect-timeout 8 --max-time 20 --header "Authorization: Bearer $GH_TOKEN" \
    --header 'Accept: application/vnd.github+json' --dump-header "$work/headers" \
    --output "$work/releases" --write-out '%{http_code}' "$url"); then
    echo "Authenticated release lookup failed (page $page, HTTP $status)." >&2
    grep -Ei '^(x-ratelimit-(remaining|reset)|retry-after|x-github-request-id):' "$work/headers" >&2 || true
    exit 1
  fi
  if [[ "$status" != 200 ]]; then
    echo "Unexpected release list response (page $page, HTTP $status)." >&2
    exit 1
  fi
  count=$(jq -ser 'if length == 1 and (.[0] | type) == "array" then (.[0] | length) else error("invalid release list") end' "$work/releases")
  match=$(jq -r --argjson id "$id" '.[] | select(.id == $id) | if (.draft | type) == "boolean" then [.tag_name, .draft] | @tsv else error("invalid release state") end' "$work/releases")
  if [[ -n "$match" ]]; then
    case "$match" in
      "$tag"$'\tfalse') draft=false ;;
      "$tag"$'\ttrue') draft=true ;;
      *) echo "Release $id does not match the pinned tag and state." >&2; exit 1 ;;
    esac
    break
  fi
  if (( count < 100 )); then break; fi
done
printf 'Release %s (%s), draft validation required: %s\n' "$tag" "$id" "$draft"
printf 'release_id=%s\ntag=%s\ndraft=%s\n' "$id" "$tag" "$draft" >> "$GITHUB_OUTPUT"
