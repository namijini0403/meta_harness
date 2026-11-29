#!/usr/bin/env bash
# 하네스 훅 런처 — node를 찾아 가드 스크립트(.claude/hooks/guard-*.mjs)를 실행한다.
# Claude Code가 훅을 띄우는 셸(Windows=Git Bash)에는 fnm·nvm·Volta로 설치한 node가 PATH에 없을 수 있다.
# 끝내 못 찾으면 차단(exit 2)한다: 안전 훅이 말없이 꺼진 상태(유령 자동화)보다 낫다.
# 외부 명령(dirname 등)에 기대지 않는다 — PATH가 비어 있어도 동작해야 하므로.
here="${BASH_SOURCE[0]%/*}"
[ "$here" = "${BASH_SOURCE[0]}" ] && here="."
case "$1" in guard-*.mjs) ;; *) echo "run-node.sh: 알 수 없는 훅 스크립트" >&2; exit 2 ;; esac
script="$here/$1"
[ -f "$script" ] || { echo "하네스 훅 스크립트가 없습니다: .claude/hooks/$1 — 하네스 파일을 복원하세요." >&2; exit 2; }

find_node() {
  if [ -n "${HARNESS_NODE:-}" ] && [ -x "$HARNESS_NODE" ]; then printf '%s' "$HARNESS_NODE"; return; fi
  local c
  c="$(command -v node 2>/dev/null)" && [ -n "$c" ] && { printf '%s' "$c"; return; }
  for c in \
    "${FNM_DIR:+$FNM_DIR/aliases/default/node.exe}" "${FNM_DIR:+$FNM_DIR/aliases/default/bin/node}" \
    "${APPDATA:+$APPDATA/fnm/aliases/default/node.exe}" "${LOCALAPPDATA:+$LOCALAPPDATA/fnm/aliases/default/node.exe}" \
    "$HOME/.local/share/fnm/aliases/default/bin/node" "$HOME/Library/Application Support/fnm/aliases/default/bin/node" \
    "$HOME/.fnm/aliases/default/bin/node" "$HOME/.volta/bin/node" "${LOCALAPPDATA:+$LOCALAPPDATA/Volta/bin/node.exe}" \
    "${NVM_SYMLINK:+$NVM_SYMLINK/node.exe}" "${ProgramFiles:+$ProgramFiles/nodejs/node.exe}" "/c/Program Files/nodejs/node.exe" \
    /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
    [ -n "$c" ] && [ -x "$c" ] && { printf '%s' "$c"; return; }
  done
  local latest=""
  for c in "$HOME"/.nvm/versions/node/*/bin/node; do [ -x "$c" ] && latest="$c"; done
  printf '%s' "$latest"
}

node_bin="$(find_node)"
if [ -z "$node_bin" ]; then
  echo "하네스 안전 훅을 실행할 node를 찾지 못해 차단했습니다 — Node.js를 설치하거나 PATH에 등록하세요(또는 환경 변수 HARNESS_NODE=<node 실행 파일 경로>). 훅을 끄는 것은 사용자 승인 사항입니다." >&2
  exit 2
fi
exec "$node_bin" "$script"
