#!/usr/bin/env node
/** PreInvocation：只播报最近完成且未播报的任务，不阻断对话。 */

import fs from "node:fs";
import { taskNotice } from "./task-events.mjs";
import os from "node:os";
import path from "node:path";

const MAX_AGE_MS = 5 * 60 * 1000;
const MAX_MARKERS = 64;
const FINISHED_STATES = new Set(["done", "failed", "stopped", "timeout"]);

/** 与 /codex 严格互斥：消息里出现 /codex 或 Codex 字样就当没看见。 */
const CODEX_RE = /codex/i;
/** Antigravity 把斜杠命令包装成 @[…:/kimi] 形式的提及，需要还原成 /kimi。 */
const MENTION_RE = /@\[[^\]]*?:?\/?kimi\]/gi;

function writeSilent(respond) {
  respond("{}");
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function oneLine(text, max) {
  const s = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** 从一段可能混有标签的文本里取出用户请求本身。 */
function cleanRequestText(value) {
  let text = String(value ?? "");
  const tagged = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(text);
  if (tagged) return tagged[1].trim();
  const metadataIndex = text.search(/<ADDITIONAL_METADATA>/i);
  return metadataIndex === -1 ? text.trim() : text.slice(0, metadataIndex).trim();
}

/**
 * 取出用户本轮输入的文本。
 * 优先用结构化字段 lastUserInput（agy 专门为“让钩子检查用户最新消息”提供的字段）；
 * 兼容旧版载荷：请求文本包在 <USER_REQUEST> 标签里，最后退回到从原始载荷文本中提取。
 */
function extractCommandText(payload, raw) {
  const common = payload.common && typeof payload.common === "object" ? payload.common : {};
  for (const source of [payload, common]) {
    for (const key of ["lastUserInput", "prompt", "userInput"]) {
      const value = source[key];
      if (typeof value === "string" && value.trim()) return cleanRequestText(value);
    }
  }
  return cleanRequestText(raw);
}

/** 裸 /kimi：去掉命令提及包装后只剩 /kimi 本身，不带任务文字。 */
function isBareKimi(text) {
  const normalized = String(text || "")
    .replace(MENTION_RE, "/kimi")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return /^\/kimi$/i.test(normalized);
}

function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m${s % 60}s` : `${Math.floor(m / 60)}h${m % 60}m`;
}

/** 1 行任务播报：状态、模型、耗时、改动文件数；成功附回复摘要，失败附原因（中断不附，避免误导）。 */
function formatBanner(run) {
  const parts = [];
  if (run.model) parts.push(`模型 \`${run.model}\``);
  if (Number.isFinite(run.durationS)) parts.push(`耗时 ${formatDuration(run.durationS)}`);
  const git = run.git && typeof run.git === "object" ? run.git : {};
  const changed = Array.isArray(git.changedFiles) ? git.changedFiles.length : String(git.status || "").split(/\r?\n/).filter(Boolean).length;
  if (run.towerKey) {
    const files = run.delivery?.files;
    const state = run.appliedAt ? '已应用至原项目' : run.cleanedAt ? '已清理，未应用' :
      run.status !== 'done' || !run.delivery ? '未应用，请核对' :
        run.delivery.blocked ? '仅供预览，未应用' : '等待验收，未应用';
    parts.push('Tower 副本' + (Array.isArray(files) ? ' ' + files.length + ' 个文件' : '') + ' · ' + state);
    if (changed) parts.push('原项目另有 ' + changed + ' 个文件改动');
  }
  else if (git.statusUnavailable || git.isRepo === false || (!changed && git.isRepo !== true)) parts.push("未统计文件改动");
  else parts.push(changed > 0 ? `${changed} 个文件改动` : "无文件改动");
  const label = { failed: "执行失败", stopped: "已被中断", timeout: "超时中断" }[run.status] || "已结束";
  const exitCode = Number.isFinite(run.exitCode) ? `（退出码 ${run.exitCode}）` : "";
  const preview = run.status === "done" ? oneLine(run.finalMessage || "", 100) : run.status === "failed" ? oneLine(run.apiError?.message || run.cliErrorLine || "", 100) : "";
  const notice = [taskNotice(run.background), run.team?.usageIncomplete && '服务商回执不全，实际用量未知', run.team?.issues?.message ||
    (run.intercepted && '有工具操作被拒绝或拦截，请核对')].filter(Boolean).join(' ');
  if (notice) parts.push(notice);
  if ((run.status === "done" && notice) || (run.status === 'failed' && run.intercepted))
    return "> **Kimi 执行结束，待复核** · " + parts.join(" · ");
  if (run.status === "done") return `> **Kimi 执行完成** · ${parts.join(" · ")}${preview ? ` · 回复：${preview}` : ""}`;
  return `> **Kimi ${label}**${exitCode} · ${parts.join(" · ")}${preview ? ` · ${preview}` : ""}`;
}

/**
 * 找到属于当前上下文、刚完成且未播报的任务，并立刻写播报标记（拿不到锁就放弃，宁可不报也不重复报）。
 * 归属判定：任务与消息都带对话 ID 时必须相同；任务没有对话 ID（终端手动派活）时要求工作区一致。
 */
function takeUnannouncedRun(lib, convId, payload) {
  const p = lib.paths();
  const store = lib.readJsonSafe(p.status);
  if (!store || typeof store !== "object") return null;

  const convKey = lib.normalizeConvId(convId);
  const workspaces = (Array.isArray(payload.workspacePaths) ? payload.workspacePaths : []).map((item) => lib.normalizeWorkspace(item));
  const now = Date.now();
  const seen = new Set();
  const finished = [];
  for (const run of [...Object.values(store.runs || {}), store.lastRun, store.activeRun]) {
    if (!run || typeof run !== "object" || !run.runId || seen.has(run.runId)) continue;
    seen.add(run.runId);
    if (!FINISHED_STATES.has(run.status)) continue;
    const finishedAt = Number(run.finishedAt || 0);
    if (!(finishedAt > 0) || now - finishedAt > MAX_AGE_MS || finishedAt - now > 60_000) continue;
    const runConv = lib.normalizeConvId(run.convId);
    if (convKey && runConv) {
      if (runConv !== convKey) continue;
    } else if (runConv || !workspaces.length) {
      continue;
    } else if (!workspaces.some((dir) => lib.sameDir(dir, run.workspace))) {
      continue;
    }
    finished.push(run);
  }
  if (!finished.length) return null;

  const latest = finished.sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0))[0];
  const markerKey = convKey && lib.normalizeConvId(latest.convId) ? convKey : `ws:${lib.workspaceKey(workspaces[0] || "")}`;
  let announced = false;
  try {
    lib.withFileLock(
      `${p.announced}.lock`,
      () => {
        const markers = lib.readJsonSafe(p.announced) || {};
        if (markers[markerKey] === latest.runId) return;
        markers[markerKey] = latest.runId;
        const keys = Object.keys(markers);
        for (const key of keys.slice(0, Math.max(0, keys.length - MAX_MARKERS))) delete markers[key];
        const tmp = `${p.announced}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(markers, null, 2), { encoding: "utf8", mode: 0o600 });
        fs.renameSync(tmp, p.announced);
        announced = true;
      },
      { timeoutMs: 150, staleMs: 5000 },
    );
  } catch {
    announced = false;
  }
  return announced ? latest : null;
}

async function run(respond) {
  if (process.stdin.isTTY) return writeSilent(respond);
  let raw = "";
  try {
    raw = stripBom(fs.readFileSync(0, "utf8"));
  } catch {
    return writeSilent(respond);
  }
  if (!raw.trim()) return writeSilent(respond);

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return writeSilent(respond);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return writeSilent(respond);
  const eventName = payload.hookEventName ?? payload.common?.hookEventName;
  if (eventName && eventName !== "PreInvocation") return writeSilent(respond);

  // 与 /codex 严格互斥：只要用户消息涉及 Codex 就完全静默，连任务播报也不注入
  const text = extractCommandText(payload, raw);
  if (CODEX_RE.test(text)) return writeSilent(respond);

  if (isBareKimi(text)) return writeSilent(respond);
  const stateHome = process.env.KIMI_COLLABORATOR_STATE_HOME?.trim() || process.env.KIMI_CODE_HOME?.trim() || path.join(os.homedir(), ".kimi-code");
  if (!fs.existsSync(path.join(path.resolve(stateHome), "antigravity-kimi-status.json"))) return writeSilent(respond);
  const lib = await import("./kimi-lib.mjs");
  const bannerRun = takeUnannouncedRun(lib, payload.conversationId ?? payload.common?.conversationId, payload);
  if (!bannerRun) return writeSilent(respond);

  // 普通消息：只注入 1 行播报，本轮照常进行。
  // 不带 metadata.user_markdown：该字段曾触发 Antigravity 的 protobuf 反射缺陷导致整条响应被丢弃。
  respond(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: formatBanner(bannerRun) } }] }));
}

// 钩子响应只能写一次：任何后续异常都不能再往 stdout 追加内容，否则会把合法 JSON 弄坏
let responded = false;
const respond = (text) => {
  if (responded) return;
  responded = true;
  process.stdout.write(text);
};

process.on("uncaughtException", () => writeSilent(respond));
process.on("unhandledRejection", () => writeSilent(respond));

run(respond).then(
  () => writeSilent(respond),
  () => writeSilent(respond),
);
