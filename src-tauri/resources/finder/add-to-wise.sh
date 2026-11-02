#!/bin/zsh
set -eu
queue="$HOME/.wise/finder-imports"
mkdir -p "$queue"
chmod 700 "$queue"
request=$(/usr/bin/mktemp "$queue/.pending.XXXXXXXX")
trap '/bin/rm -f "$request"' EXIT
for folder in "$@"; do
  if [[ -d "$folder" ]]; then
    /usr/bin/printf '%s\0' "$folder" >> "$request"
  fi
done
if [[ -s "$request" ]]; then
  /bin/mv "$request" "$queue/$(/usr/bin/uuidgen).request"
  # 已运行的 Wise（包括开发版）自行接收请求并聚焦，避免启动另一份安装版。
  if ! /usr/bin/pgrep -x wise >/dev/null; then
    /usr/bin/open -b com.wise.desktop
  fi
fi
