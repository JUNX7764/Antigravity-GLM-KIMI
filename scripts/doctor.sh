#!/usr/bin/env bash
# kimi-collaborator 环境体检（只读）：Node、Kimi CLI、config.toml 模型、本地模型端点、agy 与插件冲突。
# 不安装、不启用、不修改任何插件或配置；FAIL 时退出码为 1，WARN 不影响退出码。
# 兼容 macOS 自带的 bash 3.2（不使用关联数组、mapfile 等 4.x 特性）。
set -u

# 从 GUI 进程启动时 PATH 里可能没有这些目录，补上兜底
export PATH="${PATH:-/usr/bin:/bin}:${HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:${HOME}/.kimi-code/bin"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
LIB="${ROOT}/skills/kimi/scripts/kimi-lib.mjs"
KIMI_HOME="${KIMI_CODE_HOME:-${HOME}/.kimi-code}"
CONFIG_FILE="${KIMI_HOME}/config.toml"
LOCAL_ENDPOINT="${KIMI_LOCAL_ENDPOINT:-http://127.0.0.1:8001/v1/models}"
DEFAULT_NEW_PROJECT_MODEL="kimi-code/k3.1-pro"
PLUGIN_NAME="kimi-collaborator"

FAILURES=0
WARNINGS=0
LOCAL_MODELS=""
ok()   { printf '  [OK]   %s\n' "$1"; }
warn() { WARNINGS=$((WARNINGS + 1)); printf '  [WARN] %s\n' "$1"; }
fail() { FAILURES=$((FAILURES + 1)); printf '  [FAIL] %s\n' "$1"; }
info() { printf '  [INFO] %s\n' "$1"; }
section() { printf '\n== %s ==\n' "$1"; }
one_line() { printf '%s' "$1" | tr '\n' ' ' | tr -s ' ' | cut -c1-240; }

# 从 stdin 读取 JSON，用 Node 按 $1 给出的表达式提取字段（表达式里可用 process.argv[2]… 取后续参数），失败时输出空串
json_pick() {
  node -e '
    let raw = "";
    process.stdin.on("data", (c) => (raw += c)).on("end", () => {
      try { const value = JSON.parse(raw); const out = eval("(" + process.argv[1] + ")"); process.stdout.write(out === undefined ? "" : String(out)); }
      catch { process.stdout.write(""); }
    });
  ' "$@" 2>/dev/null
}

echo "=== kimi-collaborator doctor ==="
info "插件目录：${ROOT}"
info "Kimi home：${KIMI_HOME}"

# ---------------------------------------------------------------------------
section "1. Node 运行时（基础运行 >= 18，协作与完整测试 >= 22.4，推荐 24）"
if command -v node >/dev/null 2>&1; then
  NODE_VER="$(node --version 2>/dev/null | head -n 1)"
  if node -e 'const major = Number(process.versions.node.split(".")[0]); process.exit(major >= 18 ? 0 : 1)' >/dev/null 2>&1; then
    ok "Node ${NODE_VER}（$(command -v node)）"
  else
    fail "Node ${NODE_VER:-版本未知} 过低，需要 >= 18"
  fi
else
  fail "未找到 node，需要 >= 18（https://nodejs.org）"
fi

# ---------------------------------------------------------------------------
section "2. 插件脚本语法"
if command -v node >/dev/null 2>&1; then
  if node -e 'process.exit(typeof WebSocket==="function" ? 0 : 1)'; then
    ok "Node 支持 KAP WebSocket，Swarm / Tower 在派活前另行核验 CLI 能力"
  else
    warn "高级模式需要原生 WebSocket（建议 Node.js 24），普通模式不受影响"
  fi
  if CHECK=$(node "$ROOT/scripts/check-release.mjs" --source-only 2>&1); then
    ok "$CHECK"
  else
    fail "文件清单或界面组装错误 $(one_line "$CHECK")"
  fi
  if command -v trash >/dev/null 2>&1; then
    ok "支持将协作文件和普通日志移入废纸篓"
  else
    warn "未找到 trash，将保留协作文件和超龄日志"
  fi
  if FENCE=$(node --input-type=module -e '
    import { pathToFileURL } from "node:url";
    try {
      const { fenceProgram } = await import(pathToFileURL(process.argv[1]));
      console.log(fenceProgram());
    } catch (e) { console.log(e.message); process.exitCode = 1; }
  ' "$ROOT/skills/kimi/scripts/write-fence.mjs"); then
    ok "工作区写入隔离工具试运行通过 $FENCE"
  else
    fail "$FENCE"
  fi
  for script in "$ROOT"/skills/kimi/scripts/*.mjs "$ROOT"/sidecars/kimi-console/*.mjs \
    "$ROOT"/sidecars/kimi-console/*.js "$ROOT"/scripts/*.mjs; do
    if [ -f "$script" ]; then
      if node --check "$script" >/dev/null 2>&1; then ok "语法正确：${script#"${ROOT}"/}"; else fail "语法错误：${script#"${ROOT}"/}"; fi
    else
      fail "缺少文件：${script#"${ROOT}"/}"
    fi
  done
  for file in plugin.json hooks.json rules/AGENTS.md skills/kimi/SKILL.md \
    sidecars/kimi-console/sidecar.json sidecars/kimi-console/index.html sidecars/kimi-console/console.css; do
    if [ -f "${ROOT}/${file}" ]; then ok "存在：${file}"; else fail "缺少文件：${file}"; fi
  done
  if node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "${ROOT}/plugin.json" >/dev/null 2>&1; then
    if [ "$(json_pick 'value.name' < "${ROOT}/plugin.json")" = "${PLUGIN_NAME}" ]; then ok "plugin.json 可解析，name = ${PLUGIN_NAME}"; else fail "plugin.json 的 name 不是 ${PLUGIN_NAME}"; fi
  else
    fail "plugin.json 不是合法 JSON"
  fi
  if node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "${ROOT}/hooks.json" >/dev/null 2>&1; then
    HOOK_EVENTS="$(json_pick 'Object.keys(value).flatMap((key) => Object.keys(value[key]))' < "${ROOT}/hooks.json")"
    if [ "$HOOK_EVENTS" = "PreInvocation" ]; then ok "hooks.json 可解析，仅注册 PreInvocation"; else warn "hooks.json 注册的事件为：${HOOK_EVENTS:-空}（预期仅 PreInvocation）"; fi
  else
    fail "hooks.json 不是合法 JSON"
  fi
else
  warn "跳过：无 node"
fi

# ---------------------------------------------------------------------------
section "3. Kimi CLI"
if command -v kimi >/dev/null 2>&1; then
  KIMI_VER="$(kimi --version 2>&1 | head -n 1)"
  ok "Kimi CLI ${KIMI_VER}（$(command -v kimi)）"

  # 成功时输出 "OK config.toml …" 与 "All checked config files are valid."；不能只匹配 valid（invalid 也会命中）
  DOCTOR_OUT="$(kimi doctor config 2>&1)"
  if [ $? -eq 0 ] && printf '%s\n' "$DOCTOR_OUT" | grep -qE '^OK ' && ! printf '%s\n' "$DOCTOR_OUT" | grep -qiE '^FAIL|invalid'; then
    ok "kimi doctor config：config.toml 有效"
  else
    fail "kimi doctor config 未通过：$(one_line "$DOCTOR_OUT")"
  fi

  SESSIONS_OUT="$(kimi session list --all --limit 1 --json 2>&1)"
  if printf '%s' "$SESSIONS_OUT" | node -e 'let raw="";process.stdin.on("data",(c)=>(raw+=c)).on("end",()=>process.exit(Array.isArray(JSON.parse(raw))?0:1))' >/dev/null 2>&1; then
    ok "kimi session list --json 可用（历史会话走结构化命令读取）"
  else
    warn "kimi session list --json 不可用，将降级读取 session_index.jsonl：$(one_line "$SESSIONS_OUT")"
  fi
else
  fail "未找到 kimi 命令（需要安装 Kimi Code CLI 并确保 ~/.kimi-code/bin 在 PATH 中）"
fi

# ---------------------------------------------------------------------------
section "4. config.toml 模型清单与默认模型提醒"
if [ ! -f "$CONFIG_FILE" ]; then
  fail "找不到 ${CONFIG_FILE}"
elif ! command -v node >/dev/null 2>&1; then
  warn "跳过：无 node，无法解析 config.toml"
else
  MODELS_LINE="$(node "$LIB" models --json 2>/dev/null | json_pick '[value.modelCount, value.cloudCount, value.models.filter((m) => m.isLocal).map((m) => m.alias).join(","), value.defaultModel || "", value.models.some((m) => m.alias === process.argv[2]) ? "1" : "0", value.warnings.join("； ")].join("\t")' "$DEFAULT_NEW_PROJECT_MODEL")"
  COUNT="$(printf '%s' "$MODELS_LINE" | cut -f1)"
  CLOUD="$(printf '%s' "$MODELS_LINE" | cut -f2)"
  LOCAL_MODELS="$(printf '%s' "$MODELS_LINE" | cut -f3)"
  DEFAULT_MODEL="$(printf '%s' "$MODELS_LINE" | cut -f4)"
  HAS_DEFAULT="$(printf '%s' "$MODELS_LINE" | cut -f5)"
  CONFIG_WARNINGS="$(printf '%s' "$MODELS_LINE" | cut -f6)"
  if [ -z "$COUNT" ]; then
    fail "解析 config.toml 失败：$(one_line "$(node "$LIB" models 2>&1)")"
  elif [ "$COUNT" = "0" ]; then
    fail "config.toml 中没有配置任何 [models.*]"
  else
    ok "config.toml 共 ${COUNT} 个模型（云端 ${CLOUD} / 本地 $((COUNT - CLOUD))）"
    if [ -n "$LOCAL_MODELS" ]; then info "本地模型：${LOCAL_MODELS}"; fi
    if [ -n "$CONFIG_WARNINGS" ]; then warn "config.toml 提醒：${CONFIG_WARNINGS}"; fi
    if [ -n "$DEFAULT_MODEL" ]; then
      case "$LOCAL_MODELS" in *"$DEFAULT_MODEL"*) info "本机 default_model = ${DEFAULT_MODEL}（本地写作模型）。派活脚本总是显式传入 -m，不受它影响。" ;; *) info "本机 default_model = ${DEFAULT_MODEL}。派活脚本总是显式传入 -m，不受它影响。" ;; esac
    else
      info "config.toml 未设置 default_model（派活脚本总是显式传入 -m，不受影响）"
    fi
    if [ "$HAS_DEFAULT" = "1" ]; then ok "新项目默认模型 ${DEFAULT_NEW_PROJECT_MODEL} 已在配置中"; else warn "新项目默认模型 ${DEFAULT_NEW_PROJECT_MODEL} 不在 config.toml 中，派活前需在控制台选择其他模型"; fi
  fi
fi

# ---------------------------------------------------------------------------
section "5. 本地模型端点（2 秒超时）"
if command -v curl >/dev/null 2>&1; then
  HTTP_CODE="$(curl -s -m 2 -o /dev/null -w '%{http_code}' "$LOCAL_ENDPOINT" 2>/dev/null)"
  if [ "$HTTP_CODE" = "200" ]; then
    ok "本地模型端点可达：${LOCAL_ENDPOINT}"
  elif [ -n "$LOCAL_MODELS" ]; then
    warn "本地模型端点不可达（HTTP ${HTTP_CODE:-超时}）：本地模型 ${LOCAL_MODELS} 暂不可用，云端模型不受影响"
  else
    info "本地模型端点不可达（HTTP ${HTTP_CODE:-超时}）；config.toml 未配置本地模型，可忽略"
  fi
else
  warn "未找到 curl，跳过本地模型端点检查"
fi

# ---------------------------------------------------------------------------
section "6. 派活权限能力（-p 非交互模式）"
if command -v node >/dev/null 2>&1 && command -v kimi >/dev/null 2>&1; then
  CAPS="$(node "$LIB" capabilities 2>/dev/null | json_pick '[value.kimiVersion || "", value.promptAcceptsPermissionFlags ? "1" : "0", value.note || ""].join("\t")')"
  CAPS_VER="$(printf '%s' "$CAPS" | cut -f1)"
  CAPS_OK="$(printf '%s' "$CAPS" | cut -f2)"
  CAPS_NOTE="$(printf '%s' "$CAPS" | cut -f3)"
  if [ -z "$CAPS_OK" ]; then
    warn "无法探测 kimi -p 对 --yolo/--auto 的支持情况"
  elif [ "$CAPS_OK" = "1" ]; then
    ok "Kimi CLI ${CAPS_VER} 的 -p 模式支持 --yolo / --auto"
  else
    warn "Kimi CLI ${CAPS_VER}：${CAPS_NOTE}。新项目默认 auto。已有或显式指定的 yolo 会拦截派活，须经用户确认后加 --allow-auto，仅本次生效。"
  fi
else
  warn "跳过：缺少 node 或 kimi"
fi

# ---------------------------------------------------------------------------
section "7. Antigravity CLI 与插件冲突"
if command -v agy >/dev/null 2>&1; then
  AGY_VER="$(agy --version 2>&1 | head -n 1)"
  ok "agy ${AGY_VER}（$(command -v agy)）"

  PLUGINS_JSON="$(agy plugin list --json 2>/dev/null)"
  if [ "$(printf '%s' "$PLUGINS_JSON" | json_pick 'Array.isArray(value)')" = "true" ]; then
    # 其他插件是否占用了 kimi 技能名或 kimi-telemetry 钩子名
    OCCUPIED="$(printf '%s' "$PLUGINS_JSON" | json_pick 'value.filter((p) => p.name !== process.argv[2] && ((p.skills || []).includes("kimi") || (p.hooks || []).includes("kimi-telemetry"))).map((p) => p.name).join(", ")' "$PLUGIN_NAME")"
    if [ -n "$OCCUPIED" ]; then fail "以下插件已占用 kimi 技能名或 kimi-telemetry 钩子名：${OCCUPIED}"; else ok "没有其他插件占用 kimi 技能名或 kimi-telemetry 钩子名"; fi

    SELF_STATE="$(printf '%s' "$PLUGINS_JSON" | json_pick '((p) => p ? (p.enabled ? "enabled" : "disabled") : "not-installed")(value.find((item) => item.name === process.argv[2]))' "$PLUGIN_NAME")"
    case "$SELF_STATE" in
      enabled) ok "${PLUGIN_NAME} 已安装并启用" ;;
      disabled) warn "${PLUGIN_NAME} 已安装但未启用（在 Antigravity 插件面板中启用）" ;;
      *) info "${PLUGIN_NAME} 尚未安装（由 scripts/install.sh 负责安装；本次体检不会安装）" ;;
    esac

    if printf '%s' "$PLUGINS_JSON" | json_pick 'value.some((p) => p.name === "codex-collaborator" && p.enabled) ? "1" : ""' | grep -q 1; then
      ok "检测到 /codex 插件（codex-collaborator）已启用：两者路由互斥、可并存"
    else
      info "未检测到已启用的 codex-collaborator 插件"
    fi
  else
    warn "无法确认已安装插件及名称冲突（agy plugin list --json 未返回有效列表）"
  fi

  # 用户级技能/命令/钩子里是否有同名的 kimi
  USER_LEVEL_CONFLICT=0
  for candidate in "${HOME}/.gemini/config/skills/kimi" "${HOME}/.gemini/config/commands/kimi.md"; do
    if [ -e "$candidate" ]; then
      fail "存在同名的用户级技能或命令：${candidate}"
      USER_LEVEL_CONFLICT=1
    fi
  done
  if [ "$USER_LEVEL_CONFLICT" -eq 0 ]; then ok "用户级 skills / commands 中没有同名的 kimi"; fi
  if [ -f "${HOME}/.gemini/config/hooks.json" ] && grep -q '"kimi-telemetry"' "${HOME}/.gemini/config/hooks.json" 2>/dev/null; then
    fail "用户级 hooks.json 已定义 kimi-telemetry 钩子名"
  fi
else
  fail "未找到 agy 命令（需要安装 Google Antigravity CLI）"
fi

# ---------------------------------------------------------------------------
section "8. 辅助工具"
if command -v git >/dev/null 2>&1; then ok "git $(git --version 2>&1 | head -n 1 | awk '{print $3}')"; else warn "未找到 git：Git 基线与改动摘要不可用"; fi
if command -v lsof >/dev/null 2>&1; then ok "lsof（$(command -v lsof)）：同工作区并发检测可用"; else warn "未找到 lsof：并发检测降级为仅状态文件与会话锁，可能漏拦手敲命令启动的 Kimi"; fi
if command -v curl >/dev/null 2>&1; then ok "curl：本地模型端点探测可用"; else warn "未找到 curl：跳过本地模型端点探测"; fi

# ---------------------------------------------------------------------------
section "9. 插件清单校验（只读，不安装）"
if command -v agy >/dev/null 2>&1; then
  VALIDATE_OUT="$(agy plugin validate "$ROOT" 2>&1)"
  VALIDATE_RC=$?
  VALIDATE_SUMMARY="$(printf '%s\n' "$VALIDATE_OUT" | grep -E 'Validation passed|Validation failed|error|warning' | tail -n 1)"
  if [ "$VALIDATE_RC" -eq 0 ]; then
    if printf '%s' "$VALIDATE_OUT" | grep -q '⚠'; then
      warn "agy plugin validate 通过但有警告：$(one_line "$(printf '%s\n' "$VALIDATE_OUT" | grep '⚠' | sed 's/^ *//' | tr '\n' ';' | sed 's/; *$//')")"
    else
      ok "agy plugin validate 零警告通过"
    fi
  else
    fail "agy plugin validate 未通过：$(one_line "$VALIDATE_SUMMARY")"
  fi
fi

# ---------------------------------------------------------------------------
echo
if [ "$FAILURES" -gt 0 ]; then
  echo "==> Doctor 未通过：${FAILURES} 项失败，${WARNINGS} 项提醒。"
  exit 1
fi
echo "==> Doctor 通过：环境就绪（${WARNINGS} 项提醒）。"
exit 0
