#!/usr/bin/env bash
# Wise · 自托管 SearXNG 一键安装脚本
#
# 用法：
#   ./install.sh                 安装并启动（默认 127.0.0.1:8888）
#   ./install.sh --port 8899     指定端口
#   ./install.sh --no-pull       跳过镜像拉取
#   ./install.sh status          查看状态并验证 JSON 接口
#   ./install.sh logs            跟踪日志
#   ./install.sh restart         重启
#   ./install.sh down            停止（保留数据）
#   ./install.sh uninstall       停止并删除缓存卷（--purge 同时删除 .env）

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

readonly ENV_FILE=".env"
readonly ENV_EXAMPLE=".env.example"
readonly DEFAULT_PORT="8888"
readonly CONTAINER_NAME="wise-searxng"
readonly SERVICE_NAME="searxng"
readonly PLACEHOLDER_SECRET="change-me-before-starting"

CMD="install"
PORT=""
DO_PULL=1
PURGE=0

# ---------------------------------------------------------------- 输出helper

if [ -t 1 ]; then
  C_RESET=$'\033[0m'; C_DIM=$'\033[2m'; C_RED=$'\033[31m'
  C_GREEN=$'\033[32m'; C_YELLOW=$'\033[33m'; C_BLUE=$'\033[36m'
else
  C_RESET=""; C_DIM=""; C_RED=""; C_GREEN=""; C_YELLOW=""; C_BLUE=""
fi

log()  { printf '%s\n' "$*"; }
step() { printf '%s==>%s %s\n' "$C_BLUE" "$C_RESET" "$*"; }
ok()   { printf '%s✔%s %s\n' "$C_GREEN" "$C_RESET" "$*"; }
warn() { printf '%s!%s %s\n' "$C_YELLOW" "$C_RESET" "$*" >&2; }
die()  { printf '%s✘%s %s\n' "$C_RED" "$C_RESET" "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
用法：./install.sh [命令] [选项]

命令（默认 install）：
  install     安装并启动（生成 .env、拉镜像、等待 JSON 接口就绪）
  status      查看容器状态并验证 JSON 接口
  logs        跟踪容器日志
  restart     重启服务
  down        停止服务（保留缓存卷与配置）
  uninstall   停止并删除缓存卷（加 --purge 同时删除 .env）

选项：
  --port N    指定本机监听端口（默认 8888）
  --no-pull   跳过 docker pull
  --purge     卸载时一并删除 .env
  -h, --help  显示本帮助
EOF
}

# ---------------------------------------------------------------- 参数解析

while [ $# -gt 0 ]; do
  case "$1" in
    install|up|down|restart|logs|status|uninstall)
      CMD="$1"; shift ;;
    --port)
      [ $# -ge 2 ] || die "--port 需要一个端口号"
      PORT="$2"; shift 2 ;;
    --port=*)
      PORT="${1#*=}"; shift ;;
    --no-pull)
      DO_PULL=0; shift ;;
    --purge)
      PURGE=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      die "未知参数：$1（--help 查看用法）" ;;
  esac
done

if [ -n "$PORT" ]; then
  case "$PORT" in
    ''|*[!0-9]*) die "--port 必须是数字，收到：$PORT" ;;
  esac
  [ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "--port 需在 1-65535 之间"
fi

# ---------------------------------------------------------------- 依赖检查

COMPOSE=()

require_docker() {
  command -v docker >/dev/null 2>&1 ||
    die "未找到 docker。macOS 请安装 Docker Desktop（或 colima），Linux 请安装 docker-ce。"

  if docker compose version >/dev/null 2>&1; then
    COMPOSE=(docker compose)
  elif command -v docker-compose >/dev/null 2>&1; then
    COMPOSE=(docker-compose)
  else
    die "未找到 Docker Compose。请安装 Compose v2（docker compose）或 docker-compose。"
  fi

  docker info >/dev/null 2>&1 ||
    die "Docker 守护进程未运行。请先启动 Docker Desktop / systemctl start docker。"
}

port_in_use() {
  local port="$1"
  command -v lsof >/dev/null 2>&1 || return 1
  lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1
}

container_running() {
  [ -n "$(docker ps -q --filter "name=^/${CONTAINER_NAME}$" 2>/dev/null)" ]
}

# ---------------------------------------------------------------- .env 维护

env_get() {
  local key="$1"
  [ -f "$ENV_FILE" ] || return 1
  sed -n "s/^${key}=//p" "$ENV_FILE" | tail -n 1
}

env_set() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp "${TMPDIR:-/tmp}/wise-searxng-env.XXXXXX")"
  if [ -f "$ENV_FILE" ]; then
    awk -v k="$key" -v v="$value" '
      $0 ~ "^" k "=" { print k "=" v; seen = 1; next }
      { print }
      END { if (!seen) print k "=" v }
    ' "$ENV_FILE" > "$tmp"
  else
    printf '%s=%s\n' "$key" "$value" > "$tmp"
  fi
  mv "$tmp" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
}

generate_secret() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  elif command -v od >/dev/null 2>&1; then
    od -An -tx1 -N32 /dev/urandom | tr -d ' \n'
  else
    die "无法生成随机密钥：缺少 openssl（可先手动在 .env 中设置 SEARXNG_SECRET）"
  fi
}

ensure_env() {
  [ -f "$ENV_FILE" ] || {
    step "创建 $ENV_FILE"
    if [ -f "$ENV_EXAMPLE" ]; then
      cp "$ENV_EXAMPLE" "$ENV_FILE"
    else
      : > "$ENV_FILE"
    fi
    chmod 600 "$ENV_FILE"
  }

  local secret
  secret="$(env_get SEARXNG_SECRET || true)"
  if [ -z "$secret" ] || [ "$secret" = "$PLACEHOLDER_SECRET" ]; then
    secret="$(generate_secret)"
    env_set SEARXNG_SECRET "$secret"
    ok "已生成 SEARXNG_SECRET（随机 64 位十六进制）"
  else
    log "${C_DIM}沿用已有的 SEARXNG_SECRET${C_RESET}"
  fi

  local port="${PORT:-$(env_get SEARXNG_PORT || true)}"
  port="${port:-$DEFAULT_PORT}"

  env_set SEARXNG_PORT "$port"
  env_set SEARXNG_BASE_URL "http://localhost:${port}/"

  if [ -n "$PORT" ] && port_in_use "$PORT" && ! container_running; then
    die "端口 $PORT 已被占用。换一个：./install.sh --port 8899"
  fi

  log "${C_DIM}端口：127.0.0.1:${port}${C_RESET}"
}

current_port() {
  local port
  port="$(env_get SEARXNG_PORT || true)"
  printf '%s' "${port:-$DEFAULT_PORT}"
}

# ---------------------------------------------------------------- 健康检查

probe_json() {
  local port="$1"
  command -v curl >/dev/null 2>&1 || return 2
  curl -fsS -m 8 \
    -A "Mozilla/5.0 (compatible; WiseMCP/1.0)" \
    "http://127.0.0.1:${port}/search?q=wise&format=json" 2>/dev/null
}

wait_ready() {
  local port="$1" attempt=1 max=60 body
  step "等待 SearXNG 就绪（最多 ${max}s）"
  while [ "$attempt" -le "$max" ]; do
    if body="$(probe_json "$port")" && printf '%s' "$body" | grep -q '"results"'; then
      ok "JSON 接口可用：http://127.0.0.1:${port}/search?q=...&format=json"
      return 0
    fi
    if ! container_running && [ "$attempt" -gt 5 ]; then
      warn "容器已退出，最近日志："
      "${COMPOSE[@]}" logs --tail=30 "$SERVICE_NAME" || true
      return 1
    fi
    sleep 1
    attempt=$((attempt + 1))
  done
  return 1
}

print_next_steps() {
  local port="$1"
  log ""
  ok "SearXNG 已就绪：http://localhost:${port}"
  log ""
  log "在 Wise 中接入：工作台配置 → 能力 → MCP 工具 → 推荐接入"
  log "  → 安装「SearXNG 联网搜索」→ 实例地址填 ${C_BLUE}http://localhost:${port}${C_RESET} → 测试连接"
  log ""
  log "${C_DIM}或手动写入 MCP 配置：${C_RESET}"
  cat <<EOF
{
  "mcpServers": {
    "searxng": {
      "command": "npx",
      "args": ["-y", "mcp-searxng"],
      "env": { "SEARXNG_URL": "http://localhost:${port}" }
    }
  }
}
EOF
  log ""
  log "${C_DIM}提示：npx 方式需要 Node.js 22+；实例只监听 127.0.0.1，不要直接暴露到公网。${C_RESET}"
}

# ---------------------------------------------------------------- 子命令

cmd_install() {
  require_docker
  ensure_env
  local port; port="$(current_port)"

  if [ "$DO_PULL" -eq 1 ]; then
    step "拉取镜像 searxng/searxng:latest"
    "${COMPOSE[@]}" pull "$SERVICE_NAME"
  fi

  step "启动容器（名称 ${CONTAINER_NAME}）"
  "${COMPOSE[@]}" up -d "$SERVICE_NAME"

  if ! wait_ready "$port"; then
    warn "60s 内未拿到 JSON 响应。排查："
    warn "  ${COMPOSE[*]} logs --tail=100 $SERVICE_NAME"
    warn "  curl -i 'http://127.0.0.1:${port}/search?q=test&format=json'"
    die "启动未完成"
  fi

  print_next_steps "$port"
}

cmd_status() {
  require_docker
  local port; port="$(current_port)"
  step "容器状态"
  "${COMPOSE[@]}" ps
  log ""
  if ! container_running; then
    warn "服务未运行，执行 ./install.sh 启动"
    return 0
  fi
  step "接口自检"
  local body
  if body="$(probe_json "$port")" && printf '%s' "$body" | grep -q '"results"'; then
    ok "http://127.0.0.1:${port} 返回合法 JSON（$(printf '%s' "$body" | wc -c | tr -d ' ') 字节）"
  else
    warn "接口未返回 JSON。检查 settings.yml 中 search.formats 是否包含 json，或查看日志。"
  fi
}

cmd_logs() {
  require_docker
  "${COMPOSE[@]}" logs -f --tail=100 "$SERVICE_NAME"
}

cmd_restart() {
  require_docker
  local port; port="$(current_port)"
  step "重启"
  "${COMPOSE[@]}" restart "$SERVICE_NAME" >/dev/null
  wait_ready "$port" || die "重启后健康检查未通过"
  ok "已重启：http://localhost:${port}"
}

cmd_down() {
  require_docker
  step "停止容器（保留缓存卷与配置）"
  "${COMPOSE[@]}" down
  ok "已停止"
}

cmd_uninstall() {
  require_docker
  step "停止容器并删除缓存卷"
  "${COMPOSE[@]}" down -v
  if [ "$PURGE" -eq 1 ]; then
    rm -f "$ENV_FILE"
    ok "已删除 $ENV_FILE"
  else
    log "${C_DIM}保留 $ENV_FILE（含 SEARXNG_SECRET）。彻底清理请加 --purge${C_RESET}"
  fi
  ok "已卸载"
}

case "$CMD" in
  install|up) cmd_install ;;
  status)     cmd_status ;;
  logs)       cmd_logs ;;
  restart)    cmd_restart ;;
  down)       cmd_down ;;
  uninstall)  cmd_uninstall ;;
  *)          die "未知命令：$CMD" ;;
esac
