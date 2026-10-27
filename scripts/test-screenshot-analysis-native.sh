#!/bin/sh
set -eu

if [ "$(uname -s)" != "Darwin" ]; then
  printf '%s\n' 'SKIP: screenshot OCR uses macOS Vision.'
  exit 0
fi

task_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
task_temp=$(mktemp -d "${TMPDIR:-/tmp}/wise-screenshot-ocr.XXXXXX")
trap 'rm -rf "$task_temp"' EXIT HUP INT TERM
task_sdk=${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}
xcrun clang -fobjc-arc -O2 -mmacosx-version-min=12.0 -isysroot "$task_sdk" \
  -framework Foundation -framework Vision -framework ImageIO -framework CoreGraphics -framework CoreText \
  "$task_root/src-tauri/native/screenshot_analysis.m" \
  "$task_root/src-tauri/native/screenshot_analysis_test.m" -o "$task_temp/screenshot-analysis-test"
"$task_temp/screenshot-analysis-test"
