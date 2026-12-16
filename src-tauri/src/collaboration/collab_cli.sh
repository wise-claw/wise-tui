#!/bin/sh
# wise-browser-shell-v1
# Wise 群组和智能体管理、内置浏览器 UI 动作，以及原有任务工具通道。由 Wise 自动安装。
DIR='@DIR@'
browser_endpoint() {
  # 纯 POSIX shell 读取端口与凭据，零 sed 子进程开销
  # read sets the value even on EOF. Wise writes compact JSON without a trailing LF.
  PORT=''; SECRET=''; _bline=''; _mline=''
  if [ -r "$DIR/bridge.json" ]; then
    IFS= read -r _bline < "$DIR/bridge.json" || :
    case "$_bline" in
      *'"port":'*)
        _p="${_bline#*\"port\":}"
        _p="${_p# }"
        PORT="${_p%%[!0-9]*}" ;;
    esac
  fi
  if [ -r "$DIR/management.json" ]; then
    IFS= read -r _mline < "$DIR/management.json" || :
    case "$_mline" in
      *'"secret":'*)
        _s="${_mline#*\"secret\":}"
        _s="${_s#*\"}"
        SECRET="${_s%%\"*}" ;;
    esac
  fi
  [ -n "$PORT" ] || PORT=$(sed -n 's/.*"port":[ ]*\([0-9]*\).*/\1/p' "$DIR/bridge.json" 2>/dev/null)
  [ -n "$SECRET" ] || SECRET=$(sed -n 's/.*"secret":[ ]*"\([^"]*\)".*/\1/p' "$DIR/management.json" 2>/dev/null)
  [ -n "$PORT" ] && [ -n "$SECRET" ] || { echo '{"ok":false,"error":{"code":"NOT_FOUND","message":"Wise 管理服务未运行，请先启动 Wise"}}'; exit 3; }
}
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
  browser_endpoint
  exec curl -q --noproxy '*' --fail-with-body --connect-timeout 5 --max-time 30 -sS -X POST "http://127.0.0.1:$PORT/v1/manage/ui.open-web" \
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
  browser_endpoint
  exec curl -q --noproxy '*' --fail-with-body --connect-timeout 5 --max-time 30 -sS -X POST "http://127.0.0.1:$PORT/v1/manage/ui.reload-web" \
    -H "Content-Type: application/json" -H "X-Wise-Management-Secret: $SECRET" --data-binary "$BODY"
fi
if [ "${1-}" = '--web' ]; then
  shift
  SUB="${1-}"
  [ $# -gt 0 ] && shift
  [ -n "$SUB" ] || { echo '{"ok":false,"error":{"code":"INVALID_PAYLOAD","message":"用法：wise web <open|tabs|snapshot|click|fill|type|select|press|hover|scroll|wait|get|eval|assert|screenshot|batch|back|forward|reload|close> [args]"}}'; exit 2; }
  json_esc() {
    # POSIX awk works on macOS and Linux. Append a record terminator so even
    # trailing newlines in pasted text survive command substitution.
    printf '%s\n' "$1" | LC_ALL=C awk '
      BEGIN { for (i = 1; i < 32; i++) esc[sprintf("%c", i)] = sprintf("\\u%04x", i) }
      NR > 1 { printf "\\n" }
      {
        while (match($0, /[\001-\037"\\]/)) {
          c = substr($0, RSTART, 1)
          printf "%s%s", substr($0, 1, RSTART - 1), (c in esc ? esc[c] : "\\" c)
          $0 = substr($0, RSTART + 1)
        }
        printf "%s", $0
      }'
  }
  # Reuse one local HTTP connection for stdio clients. A legacy install
  # without a JS runtime can still serve MCP through the curl loop below.
  if [ "$SUB" = stream ] || [ "$SUB" = mcp ]; then
    if [ -r "$DIR/bin/wise-web.mjs" ]; then
      for runtime in node bun; do
        if command -v "$runtime" >/dev/null 2>&1; then
          exec "$runtime" "$DIR/bin/wise-web.mjs" "$SUB" "$@"
        fi
      done
    fi
    if [ "$SUB" = stream ]; then
      echo 'wise web stream 需要 Node.js 或 Bun 及最新的 Wise 浏览器工具' >&2
      exit 3
    fi
  fi
  browser_endpoint
  if [ "$SUB" = 'mcp' ]; then
    while IFS= read -r _line; do
      [ -n "$_line" ] || continue
      curl -q --noproxy '*' --connect-timeout 5 --max-time 120 -sS -X POST "http://127.0.0.1:$PORT/v1/mcp/web" \
        -H "Content-Type: application/json" -H "X-Wise-Management-Secret: $SECRET" --data-binary "$_line"
      printf '\n'
    done
    exit 0
  fi
  # 若直接传入 JSON 对象/数组或 - / @file，直接透传（默认使用紧凑纯文本响应，传 --json 可取原始 JSON）
  ACCEPT_HDR='text/plain'
  [ "${WISE_WEB_FORMAT-}" = 'json' ] && ACCEPT_HDR='application/json'
  if [ $# -eq 1 ]; then
    # Keep @eN and CSS attribute selectors as positional targets.
    RAW=''
    case "$1" in
      @[eE][0-9]*) case "${1#??}" in *[!0-9]*) RAW="$1" ;; esac ;;
      \[* ) [ "$SUB" = batch ] && RAW="$1" ;;
      \{*|-|@*) RAW="$1" ;;
    esac
    if [ -n "$RAW" ]; then
      # Keep large request bodies off argv. An explicit @file is opened
      # exactly once, even when its contents also start with '@'.
      if [ "$RAW" = '-' ]; then RAW='@-'
      elif [ "${RAW#@}" != "$RAW" ]; then
        exec < "${RAW#@}"
        RAW='@-'
      fi
      exec curl -q --noproxy '*' --fail-with-body --connect-timeout 5 --max-time 120 -sS -X POST "http://127.0.0.1:$PORT/v1/manage/web.$SUB" \
        -H "Content-Type: application/json" -H "Accept: $ACCEPT_HDR" -H "X-Wise-Management-Secret: $SECRET" --data-binary "$RAW"
    fi
  fi
  TAB=''; BODY='{' ; SEP=''
  add_str() {
    case "$2" in
      *\"*|*\\*|*[[:cntrl:]]*)
        BODY="$BODY${SEP}\"$1\":\"$(json_esc "$2")\"" ;;
      *)
        BODY="$BODY${SEP}\"$1\":\"$2\"" ;;
    esac
    SEP=','
  }
  add_region_arg() {
    [ -n "$2" ] || { echo "缺少区域匹配条件 $1" >&2; exit 2; }
    case "$1" in
      --within) [ -z "$REGION_SET" ] || { echo "请只指定一个 --within" >&2; exit 2; }; REGION_SET=1 ;;
      --also) [ -z "$ALSO_SET" ] || { echo "请只指定一个 --also" >&2; exit 2; }; ALSO_SET=1 ;;
    esac
    add_str "${1#--}" "$2"
  }
  WAIT_GUARD_SET=''
  add_wait_guard() {
    [ -n "$1" ] && [ -z "$WAIT_GUARD_SET" ] || { echo '请指定一个有效的 --if-wait 等待标识' >&2; exit 2; }
    WAIT_GUARD_SET=1
    add_str ifWait "$1"
  }
  PAGE_SET=''
  add_page_guard() {
    [ -n "$1" ] && [ -z "$PAGE_SET" ] || { echo '请指定一个有效的 --if-page 页面标识' >&2; exit 2; }
    PAGE_SET=1
    add_str ifPage "$1"
  }
  REGION_SET=''; ALSO_SET=''
  add_raw() { BODY="$BODY${SEP}\"$1\":$2"; SEP=','; }
  case "$SUB" in
    tabs|status|back|forward|reload|close|switch|focus|cancel|takeover)
      while [ $# -gt 0 ]; do
        case "$1" in
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --snapshot|-s) add_raw snapshot true; shift ;;
          --no-wait) add_raw wait false; shift ;;
          *) [ -z "$TAB" ] && TAB="$1"; shift ;;
        esac
      done ;;
    batch)
      STEPS_RAW=''
      while [ $# -gt 0 ]; do
        case "$1" in
          --if-wait) add_wait_guard "${2-}"; shift 2 ;;
          --if-wait=*) add_wait_guard "${1#*=}"; shift ;;
          --if-page) add_page_guard "${2-}"; shift 2 ;;
          --if-page=*) add_page_guard "${1#*=}"; shift ;;
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --snapshot|-s) add_raw snapshot true; shift ;;
          --continue-on-error) add_raw continueOnError true; shift ;;
          --no-error-snapshot) add_raw snapshotOnError false; shift ;;
          *) [ -z "$STEPS_RAW" ] && STEPS_RAW="$1"; shift ;;
        esac
      done
      if [ "$STEPS_RAW" = '-' ]; then STEPS_RAW="$(cat)";
      elif [ "${STEPS_RAW#@}" != "$STEPS_RAW" ]; then STEPS_RAW="$(cat "${STEPS_RAW#@}")" || exit 2; fi
      [ -n "$STEPS_RAW" ] && add_raw steps "$STEPS_RAW" ;;
    open)
      URL=''
      while [ $# -gt 0 ]; do
        case "$1" in
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --wait) add_raw wait true; shift ;;
          --no-wait) add_raw wait false; shift ;;
          --wait-until) [ "$#" -ge 2 ] || { echo '--wait-until 需要 auto、domcontentloaded 或 load' >&2; exit 2; }; add_str waitUntil "$2"; shift 2 ;;
          --wait-until=*) add_str waitUntil "${1#*=}"; shift ;;
          --snapshot|-s) add_raw snapshot true; shift ;;
          --same-tab|--reuse) add_raw sameTab true; shift ;;
          --focus) add_raw focus true; shift ;;
          --no-focus) add_raw focus false; shift ;;
          --reload|-r) add_raw reload true; shift ;;
          --timeout) add_raw timeoutMs "$2"; shift 2 ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --interval|--every) add_raw intervalSeconds "$2"; shift 2 ;;
          *) URL="${URL:+$URL }$1"; shift ;;
        esac
      done
      [ -n "$URL" ] && add_str url "$URL" ;;
    search)
      Q=''
      while [ $# -gt 0 ]; do
        case "$1" in
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --site|-s|--engine) add_str site "$2"; shift 2 ;;
          --site=*) add_str site "${1#*=}"; shift ;;
          --same-tab|--reuse) add_raw sameTab true; shift ;;
          --limit|-n) add_raw limit "$2"; shift 2 ;;
          *) Q="${Q:+$Q }$1"; shift ;;
        esac
      done
      [ -n "$Q" ] && add_str query "$Q" ;;
    inspect|snapshot)
      while [ $# -gt 0 ]; do
        case "$1" in
          --within|--also) add_region_arg "$1" "${2:-}"; shift 2 ;;
          --within=*|--also=*) add_region_arg "${1%%=*}" "${1#*=}"; shift ;;
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --interactive|-i) add_raw interactive true; shift ;;
          --all) add_raw interactive false; shift ;;
          --viewport|-v) add_raw viewport true; shift ;;
          --summary) add_raw summary true; shift ;;
          --hrefs) add_raw includeHrefs true; shift ;;
          --diff|-d) add_raw diff true; shift ;;
          --filter|-f) add_str filter "$2"; shift 2 ;;
          --selector|-s) add_str selector "$2"; shift 2 ;;
          --max-nodes) add_raw maxNodes "$2"; shift 2 ;;
          *) shift ;;
        esac
      done ;;
    extract)
      KIND=''
      while [ $# -gt 0 ]; do
        case "$1" in
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --viewport|-v) add_raw viewport true; shift ;;
          --limit|-n) add_raw limit "$2"; shift 2 ;;
          *) [ -z "$KIND" ] && KIND="$1"; shift ;;
        esac
      done
      [ -n "$KIND" ] && add_str kind "$KIND" ;;
    fill-form|fillform)
      FIELDS_RAW=''
      while [ $# -gt 0 ]; do
        case "$1" in
          --if-page) add_page_guard "${2-}"; shift 2 ;;
          --if-page=*) add_page_guard "${1#*=}"; shift ;;
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --snapshot|-s) add_raw snapshot true; shift ;;
          --html) add_raw html true; shift ;;
          --wait) [ -n "${2:-}" ] || exit 2; add_raw waitMs "$2"; shift 2 ;;
          --no-wait) add_raw noWait true; shift ;;
          --submit) add_raw submit true; shift ;;
          --submit-target) [ -n "${2:-}" ] || { echo "缺少提交目标" >&2; exit 2; }; add_str submit "$2"; shift 2 ;;
          --submit-target=*) add_str submit "${1#*=}"; shift ;;
          *) [ -z "$FIELDS_RAW" ] && FIELDS_RAW="$1"; shift ;;
        esac
      done
      [ -n "$FIELDS_RAW" ] && add_raw fields "$FIELDS_RAW" ;;
    click)
      TARGET=''
      while [ $# -gt 0 ]; do
        case "$1" in
          --if-wait) add_wait_guard "${2-}"; shift 2 ;;
          --if-wait=*) add_wait_guard "${1#*=}"; shift ;;
          --if-page) add_page_guard "${2-}"; shift 2 ;;
          --if-page=*) add_page_guard "${1#*=}"; shift ;;
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --within|--also) add_region_arg "$1" "${2:-}"; shift 2 ;;
          --within=*|--also=*) add_region_arg "${1%%=*}" "${1#*=}"; shift ;;
          --strict) add_raw strict true; shift ;;
          --first) add_raw strict false; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --double) add_raw double true; shift ;;
          --right) add_raw right true; shift ;;
          --focus-only) add_raw focusOnly true; shift ;;
          --native) add_raw native true; shift ;;
          --force) add_raw force true; shift ;;
          --snapshot|-s) add_raw snapshot true; shift ;;
          --no-wait) add_raw noWait true; shift ;;
          --timeout)
            case "${2-}" in ''|0*|*[!0-9]*) echo '--timeout 需要正整数毫秒数' >&2; exit 2 ;; esac
            add_raw timeoutMs "$2"; shift 2 ;;
          --wait) add_raw waitMs "$2"; shift 2 ;;
          --x) add_raw x "$2"; shift 2 ;;
          --y) add_raw y "$2"; shift 2 ;;
          *) [ -z "$TARGET" ] && TARGET="$1"; shift ;;
        esac
      done
      [ -n "$TARGET" ] && add_str target "$TARGET" ;;
    fill|type|select)
      TARGET=''; VAL=''; HAS_VAL=0; VALUES=''
      while [ $# -gt 0 ]; do
        case "$1" in
          --if-wait) add_wait_guard "${2-}"; shift 2 ;;
          --if-wait=*) add_wait_guard "${1#*=}"; shift ;;
          --if-page) add_page_guard "${2-}"; shift 2 ;;
          --if-page=*) add_page_guard "${1#*=}"; shift ;;
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --within|--also) add_region_arg "$1" "${2:-}"; shift 2 ;;
          --within=*|--also=*) add_region_arg "${1%%=*}" "${1#*=}"; shift ;;
          --strict) add_raw strict true; shift ;;
          --first) add_raw strict false; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --by|--by=*|--values)
            if [ "$SUB" != select ]; then
              if [ -z "$TARGET" ]; then TARGET="$1";
              elif [ "$HAS_VAL" = 0 ]; then VAL="$1"; HAS_VAL=1;
              else VAL="$VAL $1"; fi
              shift
            else
              case "$1" in
                --by) [ -n "${2:-}" ] || exit 2; add_str by "$2"; shift 2 ;;
                --by=*) add_str by "${1#*=}"; shift ;;
                --values) case "${2:-}" in \[*\]) VALUES="$2" ;; *) echo "请传入 JSON 数组" >&2; exit 2 ;; esac; shift 2 ;;
              esac
            fi ;;
          --enter) add_raw enter true; shift ;;
          --append) add_raw append true; shift ;;
          --html) add_raw html true; shift ;;
          --snapshot|-s) add_raw snapshot true; shift ;;
          --no-wait) add_raw noWait true; shift ;;
          --wait) add_raw waitMs "$2"; shift 2 ;;
          *)
            if [ -z "$TARGET" ]; then TARGET="$1";
            elif [ "$HAS_VAL" = 0 ]; then VAL="$1"; HAS_VAL=1;
            else VAL="$VAL $1"; fi
            shift ;;
        esac
      done
      [ -n "$TARGET" ] && add_str target "$TARGET"
      if [ -n "$VALUES" ]; then
        [ "$HAS_VAL" = 0 ] || { echo "不能同时指定单个选项和选项数组" >&2; exit 2; }
        add_raw value "$VALUES"
      elif [ "$HAS_VAL" = 1 ]; then add_str value "$VAL"; fi ;;
    press|key)
      KEY=''; TARGET=''
      while [ $# -gt 0 ]; do
        case "$1" in
          --if-wait) add_wait_guard "${2-}"; shift 2 ;;
          --if-wait=*) add_wait_guard "${1#*=}"; shift ;;
          --if-page) add_page_guard "${2-}"; shift 2 ;;
          --if-page=*) add_page_guard "${1#*=}"; shift ;;
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --within|--also) add_region_arg "$1" "${2:-}"; shift 2 ;;
          --within=*|--also=*) add_region_arg "${1%%=*}" "${1#*=}"; shift ;;
          --strict) add_raw strict true; shift ;;
          --first) add_raw strict false; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --target) TARGET="$2"; shift 2 ;;
          --native) add_raw native true; shift ;;
          --snapshot|-s) add_raw snapshot true; shift ;;
          --ctrl) add_raw ctrl true; shift ;;
          --meta|--cmd) add_raw meta true; shift ;;
          --alt) add_raw alt true; shift ;;
          --shift) add_raw shift true; shift ;;
          *) [ -z "$KEY" ] && KEY="$1"; shift ;;
        esac
      done
      [ -n "$KEY" ] && add_str key "$KEY"
      [ -n "$TARGET" ] && add_str target "$TARGET" ;;
    hover)
      TARGET=''
      while [ $# -gt 0 ]; do
        case "$1" in
          --if-wait) add_wait_guard "${2-}"; shift 2 ;;
          --if-wait=*) add_wait_guard "${1#*=}"; shift ;;
          --if-page) add_page_guard "${2-}"; shift 2 ;;
          --if-page=*) add_page_guard "${1#*=}"; shift ;;
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --within|--also) add_region_arg "$1" "${2:-}"; shift 2 ;;
          --within=*|--also=*) add_region_arg "${1%%=*}" "${1#*=}"; shift ;;
          --strict) add_raw strict true; shift ;;
          --first) add_raw strict false; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --snapshot|-s) add_raw snapshot true; shift ;;
          --no-wait) add_raw noWait true; shift ;;
          --wait) add_raw waitMs "$2"; shift 2 ;;
          *) [ -z "$TARGET" ] && TARGET="$1"; shift ;;
        esac
      done
      [ -n "$TARGET" ] && add_str target "$TARGET" ;;
    scroll)
      FIRST=''; SECOND=''
      while [ $# -gt 0 ]; do
        case "$1" in
          --if-page) add_page_guard "${2-}"; shift 2 ;;
          --if-page=*) add_page_guard "${1#*=}"; shift ;;
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --container|-c) add_str container "$2"; shift 2 ;;
          --index|--index=*|--column|--column=*)
            case "$1" in --column*) AXIS=column ;; *) AXIS=index ;; esac
            case "$1" in --index|--column) INDEX="${2-}"; shift ;; *) INDEX="${1#*=}" ;; esac
            case "$INDEX" in
              ''|0*|*[!0-9]*) echo '{"ok":false,"error":{"code":"INVALID_PAYLOAD","message":"--index 和 --column 需要从 1 开始的正整数"}}'; exit 2 ;;
            esac
            add_raw "$AXIS" "$INDEX"; shift ;;
          --within|--also) add_region_arg "$1" "${2:-}"; shift 2 ;;
          --within=*|--also=*) add_region_arg "${1%%=*}" "${1#*=}"; shift ;;
          --strict) add_raw strict true; shift ;;
          --first) add_raw strict false; shift ;;
          --snapshot|-s) add_raw snapshot true; shift ;;
          --instant) add_raw smooth false; shift ;;
          --smooth) add_raw smooth true; shift ;;
          *)
            if [ -z "$FIRST" ]; then FIRST="$1";
            elif [ -z "$SECOND" ]; then SECOND="$1"; fi
            shift ;;
        esac
      done
      case "$FIRST" in
        up|down|left|right|top|bottom|'') [ -n "$FIRST" ] && add_str direction "$FIRST" ;;
        *) add_str target "$FIRST" ;;
      esac
      case "$SECOND" in ''|*[!0-9]*) ;; *) add_raw amount "$SECOND" ;; esac ;;
    wait)
      WAIT_STATE=''
      while [ $# -gt 0 ]; do
        case "$1" in
          --if-page) add_page_guard "${2-}"; shift 2 ;;
          --if-page=*) add_page_guard "${1#*=}"; shift ;;
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --within|--also) add_region_arg "$1" "${2:-}"; shift 2 ;;
          --within=*|--also=*) add_region_arg "${1%%=*}" "${1#*=}"; shift ;;
          --strict) add_raw strict true; shift ;;
          --first) add_raw strict false; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --text) add_str text "$2"; shift 2 ;;
          --url) add_str url "$2"; shift 2 ;;
          --load) add_raw load true; shift ;;
          --idle|--network-idle) add_raw idle true; shift ;;
          --settle) add_raw settleMs "$2"; shift 2 ;;
          --hidden|--actionable)
            [ -z "$WAIT_STATE" ] || { echo '等待状态只能指定一次' >&2; exit 2; }
            WAIT_STATE="${1#--}"; add_str state "$WAIT_STATE"; shift ;;
          --fn) add_str fn "$2"; shift 2 ;;
          --timeout) add_raw timeoutMs "$2"; shift 2 ;;
          *)
            case "$1" in
              *[!0-9]*) add_str target "$1" ;;
              *) add_raw ms "$1" ;;
            esac
            shift ;;
        esac
      done ;;
    get)
      KIND=''; TARGET=''
      while [ $# -gt 0 ]; do
        case "$1" in
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --main) add_raw main true; shift ;;
          --name|--attr) add_str name "$2"; shift 2 ;;
          --max-chars) add_raw maxChars "$2"; shift 2 ;;
          *)
            if [ -z "$KIND" ]; then KIND="$1";
            elif [ -z "$TARGET" ]; then TARGET="$1"; fi
            shift ;;
        esac
      done
      [ -n "$KIND" ] && add_str kind "$KIND"
      [ -n "$TARGET" ] && add_str target "$TARGET" ;;
    eval)
      CODE=''
      while [ $# -gt 0 ]; do
        case "$1" in
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          *) CODE="${CODE:+$CODE }$1"; shift ;;
        esac
      done
      [ -n "$CODE" ] && add_str script "$CODE" ;;
    screenshot)
      while [ $# -gt 0 ]; do
        case "$1" in
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --som) add_raw som true; shift ;;
          --jpeg|--jpg) add_raw jpeg true; shift ;;
          --png) add_raw png true; shift ;;
          --full-res|--retina) add_raw fullRes true; shift ;;
          --max-width) add_raw maxWidth "$2"; shift 2 ;;
          --quality) add_raw quality "$2"; shift 2 ;;
          --selector|-s|--target) add_str selector "$2"; shift 2 ;;
          --out|-o) add_str out "$2"; shift 2 ;;
          *) shift ;;
        esac
      done ;;
    find|locate)
      Q=''
      while [ $# -gt 0 ]; do
        case "$1" in
          --context) add_raw context true; shift ;;
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --within|--also) add_region_arg "$1" "${2:-}"; shift 2 ;;
          --within=*|--also=*) add_region_arg "${1%%=*}" "${1#*=}"; shift ;;
          --viewport|-v) add_raw viewport true; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --role|-r) add_str role "$2"; shift 2 ;;
          --tag) add_str tag "$2"; shift 2 ;;
          --limit|-n) add_raw limit "$2"; shift 2 ;;
          *) Q="${Q:+$Q }$1"; shift ;;
        esac
      done
      [ -n "$Q" ] && add_str query "$Q" ;;
    drag)
      FROM=''; TO=''
      while [ $# -gt 0 ]; do
        case "$1" in
          --if-page) add_page_guard "${2-}"; shift 2 ;;
          --if-page=*) add_page_guard "${1#*=}"; shift ;;
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --steps) add_raw steps "$2"; shift 2 ;;
          --pointer) add_str mode pointer; shift ;;
          --before|--after|--left|--right) add_str placement "${1#--}"; shift ;;
          --aim-only) add_raw aimOnly true; shift ;;
          --dx|--dy)
            printf '%s\n' "${2:-}" | LC_ALL=C grep -Eq '^-?(0|[1-9][0-9]*)(\.[0-9]+)?$' ||
              { echo "拖拽位移需要数字" >&2; exit 2; }
            case "$2" in *[!0-9.-]*) echo "拖拽位移需要数字" >&2; exit 2 ;; esac
            add_raw "${1#--}" "$2"; shift 2 ;;
          --smooth) add_raw smooth true; shift ;;
          --instant) add_raw smooth false; shift ;;
          --duration|--duration-ms) add_raw durationMs "$2"; shift 2 ;;
          --snapshot) add_raw snapshot true; shift ;;
          --no-wait) add_raw noWait true; shift ;;
          *)
            if [ -z "$FROM" ]; then FROM="$1";
            elif [ -z "$TO" ]; then TO="$1"; fi
            shift ;;
        esac
      done
      [ -n "$FROM" ] && add_str from "$FROM"
      [ -n "$TO" ] && add_str to "$TO" ;;
    highlight)
      TARGET=''; LBL=''
      while [ $# -gt 0 ]; do
        case "$1" in
          --if-page) add_page_guard "${2-}"; shift 2 ;;
          --if-page=*) add_page_guard "${1#*=}"; shift ;;
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --label|-l) LBL="$2"; shift 2 ;;
          --duration) add_raw durationMs "$2"; shift 2 ;;
          *)
            if [ -z "$TARGET" ]; then TARGET="$1";
            else LBL="${LBL:+$LBL }$1"; fi
            shift ;;
        esac
      done
      [ -n "$TARGET" ] && add_str target "$TARGET"
      [ -n "$LBL" ] && add_str label "$LBL" ;;
    upload)
      TARGET=''; FILES_JSON=''; FSEP=''
      while [ $# -gt 0 ]; do
        case "$1" in
          --if-page) add_page_guard "${2-}"; shift 2 ;;
          --if-page=*) add_page_guard "${1#*=}"; shift ;;
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --target|-t|--selector|-s) TARGET="$2"; shift 2 ;;
          --wait) add_raw waitMs "$2"; shift 2 ;;
          *)
            FILES_JSON="$FILES_JSON${FSEP}\"$(json_esc "$1")\""
            FSEP=','
            shift ;;
        esac
      done
      [ -n "$TARGET" ] && add_str target "$TARGET"
      [ -n "$FILES_JSON" ] && add_raw files "[$FILES_JSON]" ;;
    paste)
      TARGET=''; TXT=''; HTML=''; IMG=''
      while [ $# -gt 0 ]; do
        case "$1" in
          --if-wait) add_wait_guard "${2-}"; shift 2 ;;
          --if-wait=*) add_wait_guard "${1#*=}"; shift ;;
          --if-page) add_page_guard "${2-}"; shift 2 ;;
          --if-page=*) add_page_guard "${1#*=}"; shift ;;
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --within|--also) add_region_arg "$1" "${2:-}"; shift 2 ;;
          --within=*|--also=*) add_region_arg "${1%%=*}" "${1#*=}"; shift ;;
          --strict) add_raw strict true; shift ;;
          --first) add_raw strict false; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --target|-t|--selector|-s) TARGET="$2"; shift 2 ;;
          --html) HTML="$2"; shift 2 ;;
          --image|--file|-f) IMG="$2"; shift 2 ;;
          --replace) add_raw replace true; shift ;;
          --snapshot) add_raw snapshot true; shift ;;
          --wait) add_raw waitMs "$2"; shift 2 ;;
          *) TXT="${TXT:+$TXT }$1"; shift ;;
        esac
      done
      [ -n "$TARGET" ] && add_str target "$TARGET"
      [ -n "$TXT" ] && add_str text "$TXT"
      [ -n "$HTML" ] && add_str html "$HTML"
      [ -n "$IMG" ] && add_str image "$IMG" ;;
    console)
      while [ $# -gt 0 ]; do
        case "$1" in
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --level|-l) add_str level "$2"; shift 2 ;;
          --limit|-n) add_raw limit "$2"; shift 2 ;;
          --clear) add_raw clear true; shift ;;
          *) shift ;;
        esac
      done ;;
    network)
      while [ $# -gt 0 ]; do
        case "$1" in
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --failed) add_raw failed true; shift ;;
          --filter|-f) add_str filter "$2"; shift 2 ;;
          --limit|-n) add_raw limit "$2"; shift 2 ;;
          --clear) add_raw clear true; shift ;;
          *) shift ;;
        esac
      done ;;
    diagnostics)
      while [ $# -gt 0 ]; do
        case "$1" in
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --clear) add_raw clear true; shift ;;
          *) shift ;;
        esac
      done ;;
    cookies)
      OP=''
      while [ $# -gt 0 ]; do
        case "$1" in
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --filter|-f|--domain) add_str filter "$2"; shift 2 ;;
          *) [ -z "$OP" ] && OP="$1"; shift ;;
        esac
      done
      [ -n "$OP" ] && add_str op "$OP" ;;
    storage)
      OP=''; K=''; V=''
      while [ $# -gt 0 ]; do
        case "$1" in
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --session) add_str area session; shift ;;
          --local) add_str area local; shift ;;
          *)
            if [ -z "$OP" ]; then OP="$1";
            elif [ -z "$K" ]; then K="$1";
            else V="${V:+$V }$1"; fi
            shift ;;
        esac
      done
      [ -n "$OP" ] && add_str op "$OP"
      [ -n "$K" ] && add_str key "$K"
      [ -n "$V" ] && add_str value "$V" ;;
    dialog)
      MODE=''; TXT=''
      while [ $# -gt 0 ]; do
        case "$1" in
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --clear) add_raw clear true; shift ;;
          *)
            if [ -z "$MODE" ]; then MODE="$1";
            else TXT="${TXT:+$TXT }$1"; fi
            shift ;;
        esac
      done
      [ -n "$MODE" ] && add_str mode "$MODE"
      [ -n "$TXT" ] && add_str text "$TXT" ;;
    assert)
      KIND=''; OP=''; EXP=''; TARGET=''
      while [ $# -gt 0 ]; do
        case "$1" in
          --tab) TAB="$2"; shift 2 ;;
          --tab=*) TAB="${1#*=}"; shift ;;
          --json) ACCEPT_HDR='application/json'; shift ;;
          --not) add_raw negate true; shift ;;
          --target) TARGET="$2"; shift 2 ;;
          *)
            if [ -z "$KIND" ]; then KIND="$1";
            elif [ -z "$OP" ]; then OP="$1";
            elif [ -z "$EXP" ]; then EXP="$1";
            else EXP="$EXP $1"; fi
            shift ;;
        esac
      done
      [ -n "$KIND" ] && add_str kind "$KIND"
      if [ "$KIND" = "visible" ] || [ "$KIND" = "hidden" ] || [ "$KIND" = "checked" ]; then
        [ -n "$TARGET" ] && add_str target "$TARGET" || { [ -n "$OP" ] && add_str target "$OP"; }
      else
        [ -n "$TARGET" ] && add_str target "$TARGET"
        [ -n "$OP" ] && add_str op "$OP"
        [ -n "$EXP" ] && add_str expected "$EXP"
      fi ;;
    *)
      echo "{\"ok\":false,\"error\":{\"code\":\"INVALID_PAYLOAD\",\"message\":\"未知的 wise web 子命令：$SUB\"}}"; exit 2 ;;
  esac
  [ -n "$TAB" ] && add_str tab "$TAB"
  BODY="$BODY}"
  exec curl -q --noproxy '*' --fail-with-body --connect-timeout 5 --max-time 120 -sS -X POST "http://127.0.0.1:$PORT/v1/manage/web.$SUB" \
    -H "Content-Type: application/json" -H "Accept: $ACCEPT_HDR" -H "X-Wise-Management-Secret: $SECRET" --data-binary "$BODY"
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
  agent|group|catalog|a2a|repository|project|capabilities|ui|web|agent.*|group.*|catalog.*|a2a.*|repository.*|project.*|capabilities.*|ui.*|web.*)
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
