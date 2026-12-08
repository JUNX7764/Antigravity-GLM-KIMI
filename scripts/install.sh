#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
printf '正在严格校验插件：%s\n' "$ROOT"
agy plugin validate --strict "$ROOT"
printf '校验通过，正在安装并启用 Kimi 协同插件。\n'
agy plugin install "$ROOT"
agy plugin enable kimi-collaborator
printf '安装完成。在 Antigravity 中输入 /kimi 打开控制台。\n'
