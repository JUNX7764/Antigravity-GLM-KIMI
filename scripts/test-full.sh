#!/usr/bin/env bash
# Run every test, including the browser suite. Missing browser support must fail this command.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
: "${PLAYWRIGHT_CORE:?请指定 playwright-core/index.mjs 的绝对路径}"
: "${CHROME_PATH:?请指定 Chrome 或 Chromium 可执行文件的绝对路径}"
if [[ ! -r "$PLAYWRIGHT_CORE" || ! -x "$CHROME_PATH" ]]; then
  echo '无法读取 Playwright 或启动浏览器，请检查 PLAYWRIGHT_CORE 和 CHROME_PATH。' >&2
  exit 1
fi
node --test --test-reporter=tap tests/*.test.mjs | awk '
  { print }
  /^# tests [1-9][0-9]*$/ { tested=$3 }
  /^# pass [0-9]+$/ { passed=$3 }
  /^# skipped 0$/ { complete=1 }
  END {
    if (!tested || tested != passed || !complete) {
      print "测试未全部通过或存在跳过项。" > "/dev/stderr"
      exit 1
    }
  }'
