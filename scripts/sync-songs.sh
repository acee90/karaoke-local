#!/usr/bin/env bash
# 비공개 곡 저장소를 곡 폴더로 내려받거나 최신으로 맞춘다.
# 곡은 저작물이라 이 저장소에 넣지 않고, 본인만 접근하는 비공개 저장소에 따로 둔다.
#
#   scripts/sync-songs.sh           # 내려받기 / 최신으로 갱신
#   scripts/sync-songs.sh push      # 새로 변환한 곡을 올리기
#
# 곡을 먼저 변환해서 곡 폴더에 이미 파일이 있으면, 그 파일을 그대로 두고 곡 저장소에 연결한다.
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

has_files() { [ -d "$dir" ] && [ -n "$(ls -A "$dir")" ]; }

# 이미 곡이 들어 있는 폴더를 곡 저장소에 연결한다. 있던 파일은 덮어쓰지 않는다.
connect() {
  local tmp changed
  tmp="$(mktemp -d)"
  trap "rm -rf '$tmp'" EXIT
  "${git_auth[@]}" clone -q --no-checkout "$url" "$tmp/repo"
  local g=(git --git-dir="$tmp/repo/.git" --work-tree="$dir" -c core.quotePath=false)
  if "${g[@]}" rev-parse -q --verify HEAD >/dev/null; then   # 막 만든 빈 저장소에는 커밋이 없다
    "${g[@]}" read-tree HEAD
    changed="$("${g[@]}" diff --name-only --diff-filter=d)"
    if [ -n "$changed" ]; then
      echo "곡 저장소와 내용이 다른 파일이 있어 연결하지 않았습니다. 곡 폴더 이름을 바꾸거나 옮긴 뒤 다시 실행하세요:" >&2
      printf '%s\n' "$changed" >&2
      exit 1
    fi
  fi
  mv "$tmp/repo/.git" "$dir/.git"
  git -C "$dir" checkout-index -a -q   # 저장소에만 있던 곡을 채운다 (있는 파일은 건드리지 않음)
  echo "있던 곡 폴더를 곡 저장소에 연결했습니다: $dir"
}

if [ "${1:-}" = "push" ]; then
  if [ ! -d "$dir/.git" ]; then
    has_files || { echo "$dir 에 올릴 곡이 없습니다." >&2; exit 1; }
    connect
  fi
  # 새 곡 저장소에도 다시 만들 수 있는 파일은 올리지 않는다
  [ -e "$dir/.gitignore" ] || printf '%s\n' '# 다시 만들 수 있는 것은 올리지 않는다' '*/cache/*.ogg' '*/video.mp4' > "$dir/.gitignore"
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
elif has_files; then
  connect
  echo "새로 변환한 곡은 scripts/sync-songs.sh push 로 올리세요."
else
  "${git_auth[@]}" clone -q "$url" "$dir"
  echo "곡을 내려받았습니다: $dir"
fi
ls -d "$dir"/*/ 2>/dev/null | wc -l | xargs printf '곡 %s개\n'
