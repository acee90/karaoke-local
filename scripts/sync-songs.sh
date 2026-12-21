#!/usr/bin/env bash
# 비공개 곡 저장소를 곡 폴더로 내려받거나 최신으로 맞춘다.
# 곡은 저작물이라 이 저장소에 넣지 않고, 본인만 접근하는 비공개 저장소에 따로 둔다.
#
#   scripts/sync-songs.sh           # 내려받기 / 최신으로 갱신
#   scripts/sync-songs.sh push      # 새로 변환한 곡을 올리기
#
# 환경 변수:
#   KARAOKE_SONGS_REPO  곡 저장소 (owner/name). 기본: 이 저장소 주인의 karaoke-songs
#   KARAOKE_SONGS       곡 폴더 위치. 기본: 이 저장소의 songs/
#   GH_TOKEN 또는 GITHUB_TOKEN  gh 로그인이 없는 환경(클라우드)에서 쓸 토큰.
#                               곡 저장소를 읽을 수 있어야 한다 (올리려면 쓰기 권한도).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dir="${KARAOKE_SONGS:-$root/songs}"

repo="${KARAOKE_SONGS_REPO:-}"
if [ -z "$repo" ]; then
  origin="$(git -C "$root" remote get-url origin 2>/dev/null || true)"
  owner="$(printf '%s' "$origin" | sed -E 's#(\.git)?$##; s#.*[:/]([^/]+)/[^/]+$#\1#')"
  if [ -z "$owner" ] || [ "$owner" = "$origin" ]; then
    echo "곡 저장소를 알 수 없습니다. KARAOKE_SONGS_REPO=owner/name 을 지정하세요." >&2
    exit 1
  fi
  repo="$owner/karaoke-songs"
fi
url="https://github.com/$repo.git"

# 토큰이 있으면 그 토큰으로 인증한다. 토큰을 .git/config 에 남기지 않도록 URL에 넣지 않는다.
token="${GH_TOKEN:-${GITHUB_TOKEN:-}}"
git_auth=(git)
if [ -n "$token" ]; then
  export KARAOKE_GIT_TOKEN="$token"
  git_auth=(git -c credential.helper= -c 'credential.helper=!f() { echo username=x-access-token; echo "password=$KARAOKE_GIT_TOKEN"; }; f')
fi

if [ "${1:-}" = "push" ]; then
  [ -d "$dir/.git" ] || { echo "$dir 는 곡 저장소가 아닙니다. 먼저 scripts/sync-songs.sh 를 실행하세요." >&2; exit 1; }
  git -C "$dir" add -A
  if git -C "$dir" diff --cached --quiet; then
    echo "올릴 변경이 없습니다."
  else
    git -C "$dir" commit -q -m "곡 갱신 ($(date +%F))"
    "${git_auth[@]}" -C "$dir" push -q origin HEAD
    echo "곡을 올렸습니다 -> $repo"
  fi
  exit 0
fi

if [ -d "$dir/.git" ]; then
  "${git_auth[@]}" -C "$dir" pull -q --ff-only
  echo "곡 폴더를 최신으로 맞췄습니다: $dir"
elif [ -e "$dir" ] && [ -n "$(ls -A "$dir" 2>/dev/null)" ]; then
  echo "$dir 에 이미 파일이 있지만 곡 저장소가 아닙니다. 비우거나 KARAOKE_SONGS 로 다른 위치를 지정하세요." >&2
  exit 1
else
  "${git_auth[@]}" clone -q "$url" "$dir"
  echo "곡을 내려받았습니다: $dir"
fi
ls -d "$dir"/*/ 2>/dev/null | wc -l | xargs printf '곡 %s개\n'
