#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
INSTALL_DIR="${KIMI_PLUGIN_INSTALL_DIR:-${HOME}/.gemini/config/plugins/kimi-collaborator}"
AGY="${KIMI_UPDATE_AGY_BIN:-agy}"
TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/kimi-install.XXXXXXXX")"
cleanup() {
  if ! command -v trash >/dev/null 2>&1 || ! trash "$TMP_ROOT"; then
    printf '临时目录未能移入废纸篓，已保留：%s\n' "$TMP_ROOT" >&2
  fi
}
trap cleanup EXIT
PREPARED="${TMP_ROOT}/plugin"
node "${ROOT}/scripts/prepare-install.mjs" prepare "$ROOT" "$PREPARED" "$INSTALL_DIR"
printf '正在严格校验准备安装的插件：%s\n' "$PREPARED"
"$AGY" plugin validate --strict "$PREPARED"
printf '校验通过，正在安装 Kimi 协同插件。\n'
"$AGY" plugin install "$PREPARED"
node "${ROOT}/scripts/prepare-install.mjs" verify "$PREPARED" "$INSTALL_DIR"
"$AGY" plugin validate --strict "$INSTALL_DIR"
"$AGY" plugin enable kimi-collaborator
printf '安装完成。在 Antigravity 中输入 /kimi 打开控制台。\n'
