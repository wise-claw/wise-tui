#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$HOME/.cargo/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

COUNT=4
if [[ "${1:-}" == "--bench" ]]; then COUNT=7; fi
echo "=== [1/$COUNT] TypeScript 静态类型检查 ==="
cd "$ROOT_DIR"
./node_modules/.bin/tsc -p tsconfig.app.json --noEmit

echo "=== [2/$COUNT] 前端服务层单元测试 (cuaDriver + computerUse) ==="
bun test src/services/cuaDriver.test.ts src/services/computerUse.test.ts
if command -v python3 >/dev/null && python3 -c 'import sys; sys.exit(sys.version_info < (3, 10))'; then
  python3 -B scripts/test-computer-use-mlx.py
else
  echo "未找到 Python 3.10+，跳过可选的 MLX 协议测试。"
fi

echo "=== [3/$COUNT] Rust 后端单元测试与集成测试 (computer_use + wise_db 迁移) ==="
cd "$ROOT_DIR/src-tauri"
cargo test --lib computer_use
cargo test --lib wise_db::tests::migration_registry_preserves_ordered_names
cargo test --lib wise_db::tests::run_migrations_applies_all_entries_and_is_idempotent

echo "=== [4/$COUNT] 实机 cua-driver 与权限探测 ==="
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
  export CUA_DRIVER_BIN="$CUA_BIN"
  echo "通过 --bench 在临时测试窗口中测量 AX 快照和操作耗时。"
else
  echo "未检测到本机 cua-driver，跳过实机驱动延迟基准。"
fi

if [[ "${1:-}" == "--bench" ]]; then
  echo "=== [5/7] 本地黄金回归基准 (bench-computer-use.mjs) ==="
  cd "$ROOT_DIR"
  if node scripts/bench-computer-use.mjs; then
    :
  else
    status=$?
    if [[ "$status" != 75 ]]; then exit "$status"; fi
    echo "外部应用切换到前台，丢弃干扰样本，重新验证一次。"
    node scripts/bench-computer-use.mjs
  fi
  echo "=== [6/7] Wise 执行器实机对照测试（窗口、输入、回执、视觉点击和恢复） ==="
  cd "$ROOT_DIR/src-tauri"
  # AppKit treats the executable directory as bundle resources. Scanning
  # a large target/debug/deps can add seconds to every fresh test process.
  # Use the exact Cargo artifact, in a private sibling directory, for all
  # macOS fixtures. Each test still starts in its own cold process.
  fixture_bin=""
  if [[ "$(uname -s)" == Darwin ]]; then
    test_binary="$(cargo test --lib --no-run --message-format=json-render-diagnostics | node -e '
      const lines = require("node:readline").createInterface({ input: process.stdin })
      const tests = []
      lines.on("line", line => {
        const item = JSON.parse(line)
        if (item.reason === "compiler-artifact" && item.profile.test && item.executable)
          tests.push(item.executable)
      })
      lines.on("close", () => {
        if (tests.length !== 1) throw new Error("无法确认唯一的 Rust 测试程序")
        process.stdout.write(tests[0])
      })
    ')"
    fixture_dir="$(mktemp -d "$(dirname "$test_binary")/../wise-native.XXXXXX")"
    fixture_bin="$fixture_dir/$(basename "$test_binary")"
    trap 'if [[ -f "$fixture_bin" ]]; then unlink "$fixture_bin"; fi; rmdir "$fixture_dir"' EXIT
    ln "$test_binary" "$fixture_bin"
    fixture_list="$("$fixture_bin" --list)"
  fi
  run_native_fixture() {
    local name="computer_use::native_tests::$1"
    if [[ -n "${fixture_bin:-}" ]]; then
      if ! grep -Fxq "$name: test" <<< "$fixture_list"; then
        echo "未找到预期的实机测试 $name" >&2
        return 1
      fi
      "$fixture_bin" "$name" --exact --ignored --nocapture
    else
      cargo test --lib "$name" -- --exact --ignored --nocapture
    fi
  }
  run_native_fixture native_desktop_roundtrip
  echo "=== [7/7] 跨应用窗口传值、逐阶段校验和失败中止 ==="
  run_native_fixture cross_app_workflow
  run_native_fixture unlabeled_symbol_roundtrip
  if [[ -n "${WISE_CU_CHECK_TESSERACT:-}" ]]; then
    echo "=== 中英文标签、深浅色与缩放比例离线定位测试 ==="
    run_native_fixture bilingual_label_grid
  fi
  if [[ -n "${WISE_CU_REQUIRE_DIRECT_AX:-}" ]]; then
    echo "=== 后台目标激活与跨应用中断保护 ==="
    run_native_fixture background_activation_roundtrip
    echo "=== 原生 AX 密集表单读写与禁用字段保护 ==="
    run_native_fixture dense_ax_roundtrip
    run_native_fixture checkbox_roundtrip
    run_native_fixture scroll_to_roundtrip
  fi
fi

echo "=== 全部自动化验证通过 ==="
