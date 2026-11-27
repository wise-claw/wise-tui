#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$HOME/.cargo/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

echo "=== [1/4] TypeScript 静态类型检查 ==="
cd "$ROOT_DIR"
./node_modules/.bin/tsc -p tsconfig.app.json --noEmit

echo "=== [2/4] 前端服务层单元测试 (cuaDriver + computerUse) ==="
bun test src/services/cuaDriver.test.ts src/services/computerUse.test.ts

echo "=== [3/4] Rust 后端单元测试与集成测试 (computer_use + wise_db 迁移) ==="
cd "$ROOT_DIR/src-tauri"
cargo test --lib computer_use
cargo test --lib wise_db::tests::migration_registry_preserves_ordered_names
cargo test --lib wise_db::tests::run_migrations_applies_all_entries_and_is_idempotent

echo "=== [4/4] 实机 cua-driver 探测与 AX 快照耗时基准 ==="
CUA_BIN="$(command -v cua-driver || true)"
if [[ -z "$CUA_BIN" && -x "$HOME/.local/bin/cua-driver" ]]; then
  CUA_BIN="$HOME/.local/bin/cua-driver"
elif [[ -z "$CUA_BIN" && -x "/Applications/CuaDriver.app/Contents/MacOS/cua-driver" ]]; then
  CUA_BIN="/Applications/CuaDriver.app/Contents/MacOS/cua-driver"
fi

if [[ -n "$CUA_BIN" ]]; then
  echo "已检测到 cua-driver: $CUA_BIN"
  "$CUA_BIN" --version || true
  "$CUA_BIN" permissions status --json || true
  START_MS="$(python3 -c 'import time; print(int(time.time()*1000))')"
  if "$CUA_BIN" get_window_state '{"include_screenshot":false}' >/dev/null 2>&1; then
    END_MS="$(python3 -c 'import time; print(int(time.time()*1000))')"
    echo "R3 AX-only get_window_state 实测耗时: $((END_MS - START_MS)) ms"
  else
    echo "提示：get_window_state 需要先授予 CuaDriver 辅助功能与屏幕录制权限。"
  fi
else
  echo "未检测到本机 cua-driver，跳过实机驱动延迟基准。"
fi

if [[ "${1:-}" == "--bench" ]]; then
  echo "=== [5/5] 本地黄金回归基准 (bench-computer-use.mjs) ==="
  cd "$ROOT_DIR"
  node scripts/bench-computer-use.mjs
fi

echo "=== 全部自动化验证通过 ==="
