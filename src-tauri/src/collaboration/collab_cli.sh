#!/bin/sh
# Wise 群组和智能体管理、内置浏览器 UI 动作，以及原有任务工具通道。由 Wise 自动安装。
DIR='@DIR@'
# `wise open <url>` / `wise web open <url>` 与 `wise reload [url]` 的落地入口：
# 裸 URL / 选项无需拼 JSON，与 `wise-collab ui open-web` / `ui reload-web` 走同一条鉴权管理通道。
if [ "${1-}" = '--open' ]; then
  shift
  RELOAD=''
  FOCUS=''
  INTERVAL=''
  URL=''
  while [ $# -gt 0 ]; do
    case "$1" in
      --reload|-r) RELOAD='true'; shift ;;
      --no-reload) RELOAD='false'; shift ;;
      --focus) FOCUS='true'; shift ;;
      --no-focus) FOCUS='false'; shift ;;
      --off|--stop) INTERVAL='0'; shift ;;
      --interval|--every)
        [ $# -ge 2 ] || { echo '{"ok":false,"error":{"code":"INVALID_PAYLOAD","message":"--interval 需要秒数参数"}}'; exit 2; }
        INTERVAL="$2"; shift 2 ;;
      --interval=*|--every=*)
        INTERVAL="${1#*=}"; shift ;;
      --) shift; while [ $# -gt 0 ]; do URL="${URL:+$URL }$1"; shift; done ;;
      *) URL="${URL:+$URL }$1"; shift ;;
    esac
  done
  [ -n "$URL" ] || { echo '{"ok":false,"error":{"code":"INVALID_PAYLOAD","message":"用法：wise open <url> [--reload] [--interval <秒>] [--no-focus]"}}'; exit 2; }
  URL="$(printf '%s' "$URL" | tr -d '\011\012\015')"
  [ -n "$URL" ] || { echo '{"ok":false,"error":{"code":"INVALID_PAYLOAD","message":"url 不能为空"}}'; exit 2; }
  if [ -n "$INTERVAL" ]; then
    case "$INTERVAL" in *[!0-9]*) echo '{"ok":false,"error":{"code":"INVALID_PAYLOAD","message":"--interval 须为非负整数（秒，0 表示关闭）"}}'; exit 2 ;; esac
  fi
  ESCAPED="$(printf '%s' "$URL" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
  BODY="{\"url\":\"$ESCAPED\""
  [ -n "$RELOAD" ] && BODY="$BODY,\"reload\":$RELOAD"
  [ -n "$FOCUS" ] && BODY="$BODY,\"focus\":$FOCUS"
  [ -n "$INTERVAL" ] && BODY="$BODY,\"intervalSeconds\":$INTERVAL"
  BODY="$BODY}"
  PORT=$(sed -n 's/.*"port":[ ]*\([0-9]*\).*/\1/p' "$DIR/bridge.json" 2>/dev/null)
  SECRET=$(sed -n 's/.*"secret":[ ]*"\([^"]*\)".*/\1/p' "$DIR/management.json" 2>/dev/null)
  [ -n "$PORT" ] && [ -n "$SECRET" ] || { echo '{"ok":false,"error":{"code":"NOT_FOUND","message":"Wise 管理服务未运行，请先启动 Wise"}}'; exit 3; }
  exec curl --fail-with-body --connect-timeout 5 --max-time 30 -sS -X POST "http://127.0.0.1:$PORT/v1/manage/ui.open-web" \
    -H "Content-Type: application/json" -H "X-Wise-Management-Secret: $SECRET" --data-binary "$BODY"
fi
if [ "${1-}" = '--reload' ]; then
  shift
  ALL=''
  FOCUS=''
  RELOAD=''
  INTERVAL=''
  URL=''
  while [ $# -gt 0 ]; do
    case "$1" in
      --all|-a) ALL='true'; shift ;;
      --focus) FOCUS='true'; shift ;;
      --no-focus) FOCUS='false'; shift ;;
      --reload|-r) RELOAD='true'; shift ;;
      --no-reload) RELOAD='false'; shift ;;
      --off|--stop) INTERVAL='0'; shift ;;
      --interval|--every)
        [ $# -ge 2 ] || { echo '{"ok":false,"error":{"code":"INVALID_PAYLOAD","message":"--interval 需要秒数参数"}}'; exit 2; }
        INTERVAL="$2"; shift 2 ;;
      --interval=*|--every=*)
        INTERVAL="${1#*=}"; shift ;;
      --) shift; while [ $# -gt 0 ]; do URL="${URL:+$URL }$1"; shift; done ;;
      -*) echo '{"ok":false,"error":{"code":"INVALID_PAYLOAD","message":"用法：wise reload [url] [--all] [--interval <秒>|--off] [--focus]"}}'; exit 2 ;;
      *) URL="${URL:+$URL }$1"; shift ;;
    esac
  done
  if [ -n "$INTERVAL" ]; then
    case "$INTERVAL" in *[!0-9]*) echo '{"ok":false,"error":{"code":"INVALID_PAYLOAD","message":"--interval 须为非负整数（秒，0 表示关闭）"}}'; exit 2 ;; esac
  fi
  SEP=''
  BODY='{'
  if [ -n "$URL" ]; then
    URL="$(printf '%s' "$URL" | tr -d '\011\012\015')"
    if [ -n "$URL" ]; then
      ESCAPED="$(printf '%s' "$URL" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
      BODY="$BODY${SEP}\"url\":\"$ESCAPED\""
      SEP=','
    fi
  fi
  [ -n "$ALL" ] && { BODY="$BODY${SEP}\"all\":$ALL"; SEP=','; }
  [ -n "$FOCUS" ] && { BODY="$BODY${SEP}\"focus\":$FOCUS"; SEP=','; }
  [ -n "$RELOAD" ] && { BODY="$BODY${SEP}\"reload\":$RELOAD"; SEP=','; }
  [ -n "$INTERVAL" ] && { BODY="$BODY${SEP}\"intervalSeconds\":$INTERVAL"; SEP=','; }
  BODY="$BODY}"
  PORT=$(sed -n 's/.*"port":[ ]*\([0-9]*\).*/\1/p' "$DIR/bridge.json" 2>/dev/null)
  SECRET=$(sed -n 's/.*"secret":[ ]*"\([^"]*\)".*/\1/p' "$DIR/management.json" 2>/dev/null)
  [ -n "$PORT" ] && [ -n "$SECRET" ] || { echo '{"ok":false,"error":{"code":"NOT_FOUND","message":"Wise 管理服务未运行，请先启动 Wise"}}'; exit 3; }
  exec curl --fail-with-body --connect-timeout 5 --max-time 30 -sS -X POST "http://127.0.0.1:$PORT/v1/manage/ui.reload-web" \
    -H "Content-Type: application/json" -H "X-Wise-Management-Secret: $SECRET" --data-binary "$BODY"
fi
ATTEMPT="${WISE_COLLAB_ATTEMPT:-}"
EXPLICIT_ATTEMPT=0
MODE=''
DISCUSSION=''
if [ "${1-}" = '--attempt' ]; then
  [ $# -ge 3 ] || { echo '{"ok":false,"error":{"code":"INVALID_PAYLOAD","message":"--attempt 需要尝试 ID 和命令"}}'; exit 2; }
  ATTEMPT="$2"; EXPLICIT_ATTEMPT=1; shift 2
elif [ "${1-}" = '--discussion' ]; then
  [ $# -ge 3 ] || exit 2
  DISCUSSION="$2"; MODE='discussion'; shift 2
elif [ "${1-}" = '--manage' ]; then MODE='manage'; shift; fi
CMD="${1-}"
[ $# -gt 0 ] && shift
case "$CMD" in
  ''|help|--help|-h) cat <<'WISE_HELP'
@HELP@
WISE_HELP
    exit 0 ;;
  agent|group|catalog|a2a|repository|project|capabilities|ui|agent.*|group.*|catalog.*|a2a.*|repository.*|project.*|capabilities.*|ui.*)
    [ "$EXPLICIT_ATTEMPT" = 0 ] || { echo '{"ok":false,"error":{"code":"FORBIDDEN","message":"任务通道不能执行管理命令"}}'; exit 2; }
    [ "$MODE" != 'discussion' ] || { echo '{"ok":false,"error":{"code":"FORBIDDEN","message":"讨论通道不能执行管理命令"}}'; exit 2; }
    MODE='manage'
    while [ $# -gt 0 ]; do
      case "$1" in \{*|\[*|-|@*) break ;; esac
      CMD="$CMD.$1"; shift
    done ;;
esac
case "$CMD" in *[!a-zA-Z0-9_.-]*) echo '{"ok":false,"error":{"code":"INVALID_PAYLOAD","message":"命令名称无效"}}'; exit 2 ;; esac
[ $# -le 1 ] || { echo '{"ok":false,"error":{"code":"INVALID_PAYLOAD","message":"JSON 应作为一个参数传入，也可用 - 或 @文件"}}'; exit 2; }
BODY="${1-}"
[ -n "$BODY" ] || BODY='{}'
if [ "$BODY" = '-' ]; then BODY="$(cat)";
elif [ "${BODY#@}" != "$BODY" ]; then
  BODY="$(cat "${BODY#@}")" || exit 2
fi
PORT=$(sed -n 's/.*"port":[ ]*\([0-9]*\).*/\1/p' "$DIR/bridge.json" 2>/dev/null)
if [ "$MODE" = 'discussion' ]; then
  case "$DISCUSSION" in ''|*[!a-zA-Z0-9_-]*) exit 2 ;; esac
  SECRET=$(sed -n 's/.*"secret":[ ]*"\([^"]*\)".*/\1/p' "$DIR/discussions/$DISCUSSION.json" 2>/dev/null)
  [ -n "$PORT" ] && [ -n "$SECRET" ] || exit 3
  exec curl --fail-with-body --connect-timeout 5 --max-time 240 -sS -X POST "http://127.0.0.1:$PORT/v1/discussion/$CMD" \
    -H "Content-Type: application/json" -H "X-Wise-Discussion: $DISCUSSION" -H "X-Wise-Secret: $SECRET" --data-binary "$BODY"
fi
if [ "$MODE" = 'manage' ]; then
  SECRET=$(sed -n 's/.*"secret":[ ]*"\([^"]*\)".*/\1/p' "$DIR/management.json" 2>/dev/null)
  [ -n "$PORT" ] && [ -n "$SECRET" ] || { echo '{"ok":false,"error":{"code":"NOT_FOUND","message":"Wise 管理服务未运行，请启动更新后的 Wise"}}'; exit 3; }
  exec curl --fail-with-body --connect-timeout 5 --max-time 240 -sS -X POST "http://127.0.0.1:$PORT/v1/manage/$CMD" \
    -H "Content-Type: application/json" -H "X-Wise-Management-Secret: $SECRET" --data-binary "$BODY"
fi
case "$ATTEMPT" in ''|*[!a-zA-Z0-9_-]*) echo '{"ok":false,"error":{"code":"INVALID_PAYLOAD","message":"任务命令需要有效的 --attempt 尝试ID；管理操作运行 wise-collab help"}}'; exit 2 ;; esac
SECRET=$(sed -n 's/.*"secret":[ ]*"\([^"]*\)".*/\1/p' "$DIR/attempts/$ATTEMPT.json" 2>/dev/null)
[ -n "$PORT" ] && [ -n "$SECRET" ] || { echo '{"ok":false,"error":{"code":"STALE_ATTEMPT","message":"协作服务未运行或本尝试已结束"}}'; exit 3; }
exec curl --fail-with-body --connect-timeout 5 --max-time 240 -sS -X POST "http://127.0.0.1:$PORT/v1/collab/$CMD" \
  -H "Content-Type: application/json" -H "X-Wise-Attempt: $ATTEMPT" -H "X-Wise-Secret: $SECRET" --data-binary "$BODY"
