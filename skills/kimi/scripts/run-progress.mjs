import fs from "node:fs";
import { isTable, str, truncate, oneLine } from "./runtime.mjs";
import { isValidSessionId, iterLines } from "./sessions.mjs";

// ---------------------------------------------------------------------------
// stream-json 事件解读（派活脚本实时跟踪与遗留任务补采共用同一套规则）
//
// kimi -p --output-format stream-json 每行一个 JSON，会出现的事件（CLI 2.9.0 实测 + 内嵌源码）：
//   {role:"meta", type:"system.version", version}
//   {role:"assistant", content?, tool_calls?:[{id, function:{name, arguments}}]}
//   {role:"tool", tool_call_id, content}
//   {role:"meta", type:"turn.step.retrying", next_attempt, max_attempts, error_name, error_message}
//   {type:"error", code, message, details}                 会话被占用等（退出码 4）
//   {role:"meta", type:"session.resume_hint", session_id}  仅在正常结束时输出，带会话 ID
// 注意：带 tool_calls 的 assistant 行要等该工具返回才输出（CLI 内部缓冲），长命令执行期间流上没有事件。
// ---------------------------------------------------------------------------

const MAX_LOG_LINES = 60;
const MAX_STEPS = 40;

// 非交互运行中权限策略的拒绝话术（kimi CLI 内置文案）；命中说明该工具调用被拦截
const DENIAL_PATTERNS = [
  /needs approval, but nobody can approve it in a non-interactive run/i,
  /was denied by permission policy/i,
  /was not run because the approval request was cancelled/i,
  /was not run because the user rejected the approval/i,
  /Nobody can answer questions in a non-interactive run/i,
  /matches a sensitive-file pattern/i,
  /^(?:write|edit|create|rename|delete) failed: (?:permission denied|operation not permitted|read.only file system)\b/i,
];

// 只读工具：它们的返回正文就是文件内容/搜索结果，里面碰巧出现拒绝关键词不算被拦截
const READ_ONLY_TOOLS = new Set([
  "read",
  "readmediafile",
  "glob",
  "grep",
  "ls",
  "tree",
  "todolist",
  "todoread",
  "tasklist",
  "taskoutput",
  "websearch",
  "fetchurl",
  "notebookread",
]);

// 真正的拒绝响应都很短；超过这个长度基本是文件正文或命令输出
const DENIAL_MAX_LENGTH = 500;

/** 正文是否像“带行号的文件内容 / 长输出”：这类内容里的关键词不作为拦截依据。 */
function looksLikeFileContent(text) {
  if (!text) return false;
  if (text.length > DENIAL_MAX_LENGTH) return true;
  const lines = text.split("\n");
  if (lines.length < 3) return false;
  const numbered = lines.filter((line) => /^[ \t]*\d+[→\t:]/.test(line)).length;
  return numbered >= Math.min(3, lines.length);
}

/**
 * 判定一条 tool 结果是否属于权限拦截：
 *   - 事件明确标记错误（is_error）且命中拒绝话术 → 拦截；
 *   - 否则只有“短消息 + 命中拒绝话术 + 不是文件内容 + 不是只读工具正文”才算拦截。
 */
export function isDeniedToolResult(event, resultText, toolName = "") {
  const text = str(resultText);
  if (!DENIAL_PATTERNS.some((pattern) => pattern.test(text))) return false;
  if (event?.is_error === true) return true;
  // In -p output Kimi 2.11 omits is_error even for a protected Read.
  // Match the whole CLI diagnostic, never a substring of the file body.
  if (toolName && text.startsWith('Tool "' + toolName + '" failed to resolve execution: "') &&
      /^Tool "(?:Read|ReadMediaFile)" failed to resolve execution: "[^\r\n]+" matches a sensitive-file pattern \([^\r\n]+\)\. Access is blocked to protect secrets\.$/.test(text))
    return true;
  if (toolName && READ_ONLY_TOOLS.has(String(toolName).toLowerCase())) return false;
  return !looksLikeFileContent(text);
}

export function createRunProgress() {
  return {
    sessionId: null,
    cliVersion: null,
    finalMessage: "",
    toolCalls: 0,
    apiError: null,
    cliErrorLine: null,
    intercepted: false,
    interceptions: [],
    steps: [],
    step: "等待 Kimi 首个响应…",
    logs: [],
    toolCallNames: {},
  };
}

export function appendRunLog(progress, kind, text) {
  progress.logs.push({ t: Date.now(), kind, text: truncate(oneLine(text, 400), 400) });
  if (progress.logs.length > MAX_LOG_LINES) progress.logs.splice(0, progress.logs.length - MAX_LOG_LINES);
}

function setProgressStep(progress, step) {
  progress.step = step;
  if (progress.steps[progress.steps.length - 1] !== step) {
    progress.steps.push(step);
    if (progress.steps.length > MAX_STEPS) progress.steps.splice(0, progress.steps.length - MAX_STEPS);
  }
}

/** 工具调用的可读摘要：优先取命令、路径等关键字段。 */
export function toolDetail(argsRaw) {
  let args = argsRaw;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return oneLine(args, 100);
    }
  }
  if (!isTable(args)) return "";
  for (const key of ["command", "path", "file_path", "filePath", "pattern", "url", "query", "description", "prompt", "skill"]) {
    if (typeof args[key] === "string" && args[key].trim()) return oneLine(args[key], 100);
  }
  return "";
}

/** tool 结果既可能是纯文本，也可能是 [{"type":"text","text":"…"}]。 */
export function toolResultText(content) {
  const text = str(content);
  if (!text.startsWith("[")) return text;
  try {
    const parts = JSON.parse(text);
    if (!Array.isArray(parts)) return text;
    return parts
      .map((part) => (part && typeof part.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("\n");
  } catch {
    return text;
  }
}

/** 处理一行 stream-json 事件，更新进度对象。 */
export function applyStreamEvent(progress, event) {
  if (!isTable(event)) return;
  if (event.type === 'team.progress') {
    if (isValidSessionId(event.session_id)) progress.sessionId=event.session_id;
    progress.team=event.summary;
    if (progress.team?.issues?.denied) {
      progress.intercepted = true;
      progress.interceptions = (progress.team.issues.items || [])
        .filter(item => item.reason !== '执行失败')
        .map(item => ({ toolName: item.tool, message: item.agent + ' · ' + item.reason }));
    }
    setProgressStep(progress,event.summary?.phase || "多 Agent 协作");
  } else if (event.type === "system.version") {
    progress.cliVersion = event.version || progress.cliVersion;
  } else if (event.type === "session.resume_hint" && event.session_id) {
    progress.sessionId = event.session_id;
    progress.resumeHint = true;
  } else if (event.type === "error") {
    progress.apiError = { code: event.code ?? null, message: oneLine(event.message || JSON.stringify(event), 300) };
    appendRunLog(progress, "error", `Kimi 返回错误：${progress.apiError.message}`);
    setProgressStep(progress, "Kimi 返回错误");
  } else if (event.type === "turn.step.retrying") {
    appendRunLog(progress, "system", `重试 ${event.next_attempt}/${event.max_attempts}：${event.error_name || ""} ${oneLine(event.error_message, 160)}`);
    setProgressStep(progress, `重试中（${event.error_name || "unknown"}）…`);
  } else if (event.role === "assistant" && Array.isArray(event.tool_calls) && event.tool_calls.length) {
    const names = [];
    if (!isTable(progress.toolCallNames)) progress.toolCallNames = {};
    for (const call of event.tool_calls) {
      progress.toolCalls += 1;
      const name = call?.function?.name || "tool";
      names.push(name);
      const callId = str(call?.id);
      if (callId) progress.toolCallNames[callId] = name;
      const detail = toolDetail(call?.function?.arguments);
      appendRunLog(progress, "tool", `${name}${detail ? ` ${detail}` : ""}`);
    }
    if (typeof event.content === "string" && event.content.trim()) appendRunLog(progress, "assistant", event.content);
    setProgressStep(progress, `调用工具 ${names.join("、")}`);
  } else if (event.role === "assistant" && typeof event.content === "string") {
    progress.finalMessage = event.content.trim();
    appendRunLog(progress, "assistant", event.content);
    setProgressStep(progress, "生成回复…");
  } else if (event.role === "tool") {
    const resultText = toolResultText(event.content);
    appendRunLog(progress, "result", resultText);
    const callId = str(event.tool_call_id);
    const toolName = isTable(progress.toolCallNames) ? str(progress.toolCallNames[callId]) : "";
    if (isDeniedToolResult(event, resultText, toolName)) {
      progress.intercepted = true;
      progress.interceptions.push({ toolCallId: event.tool_call_id, toolName: toolName || null, message: oneLine(resultText, 240) });
    }
    setProgressStep(progress, "读取工具结果…");
  }
}

function cliErrorLineFrom(line) {
  return /^error:/i.test(line.trim()) ? oneLine(line, 300) : null;
}

/** 处理一行 stderr（Kimi 把工具输出与错误信息写到 stderr）。 */
export function applyStderrLine(progress, line) {
  if (!line || !line.trim()) return;
  appendRunLog(progress, "stderr", line);
  const error = cliErrorLineFrom(line);
  if (error) progress.cliErrorLine = error;
}

// stderr 还含大量普通工具输出；不把它们整份加载或复制进任务状态。
export function recoverStderrError(file) {
  if (!file) return null;
  let lastError = null;
  try {
    for (const line of iterLines(file, { fromEndBytes: 128 * 1024 })) {
      lastError = cliErrorLineFrom(line) || lastError;
    }
  } catch {
    // 旧任务没有独立 stderr，日志也可能已经清理。
  }
  return lastError;
}

/**
 * 归纳一份完整的 stream-json 日志（监督进程已退出时用来补采结果）。
 * session.resume_hint 只在正常结束时输出：有它且没有 error 事件，说明 Kimi 自己跑完了。
 */
export function readStreamLog(file) {
  if (!file || !fs.existsSync(file)) return null;
  const progress = createRunProgress();
  for (const line of iterLines(file)) {
    const text = line.trim();
    if (!text.startsWith("{")) continue;
    try {
      applyStreamEvent(progress, JSON.parse(text));
    } catch {
      // 非 JSON 行
    }
  }
  progress.completed = Boolean(progress.resumeHint) && !progress.apiError;
  return progress;
}
