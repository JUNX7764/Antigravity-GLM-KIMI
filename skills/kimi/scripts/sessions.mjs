import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { spawnSync } from "node:child_process";
import {
  paths, sameDir, isTable, str, toInt, readJsonSafe, truncate, oneLine, kimiBin, cliMetadataDir,
  pick,
} from "./runtime.mjs";
import { findModel } from "./model-config.mjs";

// ---------------------------------------------------------------------------
// 历史会话
// ---------------------------------------------------------------------------

function toMs(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? (value < 1e12 ? value * 1000 : value) : null;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return toMs(Number(text));
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeSession(raw, source) {
  const title = str(raw.title);
  return {
    id: str(pick(raw, "id", "sessionId")),
    title: title === "New Session" && raw.isCustomTitle === false ? "" : title,
    lastPrompt: str(raw.lastPrompt),
    workDir: str(raw.workDir),
    projectWorkDir: str(raw.projectWorkDir) || str(raw.workDir),
    sessionDir: str(raw.sessionDir),
    createdAt: toMs(raw.createdAt),
    updatedAt: toMs(raw.updatedAt),
    archived: raw.archived === true,
    lastTurnReason: str(raw.lastTurnReason) || null,
    source,
  };
}

function listSessionsViaCli({ all, cwd, includeArchived, limit, timeoutMs }) {
  const args = ["session", "list"];
  if (all) args.push("--all");
  if (cwd) args.push("--cwd", cwd);
  if (includeArchived) args.push("--archived");
  if (limit > 0) args.push("--limit", String(limit));
  args.push("--json");
  // Bun 会把命令行改写成 kimi-code。全局历史读取若继承项目 cwd，派活会误判同目录已有任务。
  const workingDir = cwd || (all ? cliMetadataDir() : undefined);
  const res = spawnSync(kimiBin(), args, { encoding: "utf8", timeout: timeoutMs, cwd: workingDir, maxBuffer: 64 * 1024 * 1024 });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`kimi session list 退出码 ${res.status}：${truncate(res.stderr, 200)}`);
  const out = (res.stdout || "").trim();
  const parsed = out ? JSON.parse(out) : [];
  if (!Array.isArray(parsed)) throw new Error("kimi session list 输出不是数组");
  return parsed.map((item) => normalizeSession(item, "cli"));
}

/**
 * 读取 session_index.jsonl 并按行序合并：同一 sessionId 以最后一次记录为准，
 * 其后出现的 {"deleted":true} 墓碑行会把该会话标记为已删除。
 */
export function readSessionIndex(opts = {}) {
  const map = new Map();
  let text = "";
  try {
    text = fs.readFileSync(opts.indexPath || paths().sessionIndex, "utf8");
  } catch {
    return map;
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isTable(obj)) continue;
    const id = str(pick(obj, "sessionId", "id"));
    if (!id) continue;
    const prev = map.get(id);
    if (obj.deleted === true) {
      map.set(id, { ...(prev || {}), sessionId: id, deleted: true });
      continue;
    }
    map.set(id, { ...(prev || {}), ...obj, sessionId: id, deleted: false });
  }
  return map;
}

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export function isValidSessionId(sessionId) {
  return typeof sessionId === "string" && SESSION_ID_RE.test(sessionId);
}

/** 定位会话目录：先查 session_index.jsonl，再退回到 sessions 下按 <sessionId> 目录名扫描。 */
export function findSessionDir(sessionId) {
  const id = str(sessionId).trim();
  if (!isValidSessionId(id)) return null;
  const indexRecord = readSessionIndex().get(id);
  if (indexRecord?.sessionDir && fs.existsSync(indexRecord.sessionDir)) return indexRecord.sessionDir;
  const root = paths().sessionsDir;
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name, id);
    if (fs.existsSync(dir)) return dir;
  }
  return null;
}

function listSessionsViaIndex({ all, cwd, includeArchived }) {
  const out = [];
  for (const record of readSessionIndex().values()) {
    if (record.deleted) continue;
    const sessionDir = str(record.sessionDir) || findSessionDir(record.sessionId) || "";
    if (sessionDir && !fs.existsSync(sessionDir)) continue;
    const state = sessionDir ? readJsonSafe(path.join(sessionDir, "state.json")) : null;
    const workDir = str(record.workDir) || str(state?.workDir);
    if (!all && cwd && !sameDir(workDir, cwd)) continue;
    const archived = record.archived === true || state?.archived === true;
    if (archived && !includeArchived) continue;
    out.push(
      normalizeSession(
        {
          id: record.sessionId,
          title: state ? pick(state, "title") : undefined,
          isCustomTitle: state ? state.isCustomTitle : undefined,
          workDir,
          sessionDir,
          createdAt: state ? pick(state, "createdAt") : undefined,
          updatedAt: state ? pick(state, "updatedAt") : undefined,
          archived,
        },
        "index",
      ),
    );
  }
  return out;
}

/**
 * 读取历史会话，按 updatedAt 降序。
 * 返回 { sessions, source, cliError }：source 为 "cli"（结构化命令）或 "index"（CLI 不可用时的降级来源）。
 */
export function listKimiSessions(opts = {}) {
  const { all = true, cwd = null, limit = 50, includeArchived = false, timeoutMs = 8000 } = opts;
  let items;
  let source = "cli";
  let cliError = null;
  try {
    items = listSessionsViaCli({ all, cwd, includeArchived, limit, timeoutMs });
  } catch (error) {
    cliError = error instanceof Error ? error.message : String(error);
  }
  if (items === undefined) {
    source = "index";
    items = listSessionsViaIndex({ all, cwd, includeArchived });
  }
  const seen = new Set();
  const sessions = [];
  for (const item of items) {
    if (!item.id || seen.has(item.id)) continue;
    if (!all && cwd && !sameDir(item.workDir || item.projectWorkDir, cwd)) continue;
    if (item.archived && !includeArchived) continue;
    seen.add(item.id);
    sessions.push(item);
  }
  sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return { sessions: limit > 0 ? sessions.slice(0, limit) : sessions, source, cliError };
}

export function findSession(sessionId, opts = {}) {
  const id = str(sessionId).trim();
  if (!id) return null;
  const { sessions } = listKimiSessions({ all: true, includeArchived: true, limit: 0, timeoutMs: opts.timeoutMs });
  return sessions.find((item) => item.id === id) || null;
}

// ---------------------------------------------------------------------------
// wire.jsonl
// ---------------------------------------------------------------------------

/** 逐行读取文件；fromEndBytes 给定时只读文件尾部，并丢弃起点处的残行。 */
export function* iterLines(file, { fromEndBytes = null, startOffset = 0, endOffset = Infinity } = {}) {
  const fd = fs.openSync(file, "r");
  try {
    const size = Math.min(fs.fstatSync(fd).size, endOffset);
    const start = fromEndBytes && size > fromEndBytes ? size - fromEndBytes : startOffset;
    const decoder = new StringDecoder("utf8");
    const buffer = Buffer.allocUnsafe(512 * 1024);
    let rest = "";
    let pos = start;
    let skipPartial = !!fromEndBytes && start > 0;
    while (pos < size) {
      const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - pos), pos);
      if (read <= 0) break;
      pos += read;
      const chunk = rest + decoder.write(buffer.subarray(0, read));
      const lines = chunk.split("\n");
      rest = lines.pop();
      for (const line of lines) {
        if (skipPartial) {
          skipPartial = false;
          continue;
        }
        yield line;
      }
    }
    const tail = rest + decoder.end();
    if (tail && !skipPartial) yield tail;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 读取会话 main agent 的 wire.jsonl 事件。
 * types 给定时先用子串粗筛再 JSON.parse（大文件里绝大多数行是不关心的事件）。
 */
export function scanWire(sessionDir, { types = [], tailBytes = null } = {}) {
  if (!sessionDir) return [];
  const file = path.join(sessionDir, "agents", "main", "wire.jsonl");
  if (!fs.existsSync(file)) return [];
  const wanted = types.map((t) => `"${t}"`);
  const events = [];
  for (const line of iterLines(file, { fromEndBytes: tailBytes })) {
    if (!line || (wanted.length && !wanted.some((needle) => line.includes(needle)))) continue;
    try {
      const event = JSON.parse(line);
      if (types.length && !types.includes(event.type)) continue;
      events.push(event);
    } catch {
      // 半行或损坏行直接跳过
    }
  }
  return events;
}

/** 读取会话最后一次保存的思考状态，兼容新旧字段及后续 config.update。 */
export function readSessionThinkingEffort(sessionDir) {
  let value = null;
  for (const event of scanWire(sessionDir, { types: ["profile.bind", "config.update"] })) {
    if (event.type === "profile.bind") value = str(event.thinkingEffort ?? event.thinkingLevel).trim().toLowerCase() || null;
    else if (event.thinkingEffort !== undefined || event.thinkingLevel !== undefined) value = str(event.thinkingEffort ?? event.thinkingLevel).trim().toLowerCase() || null;
  }
  return value;
}

/** 返回无法可靠采用任务级档位的原因；null 表示当前配置可使用进程级覆盖。 */
export function effortIsolationReason({ config, version, sessionDir, effortFlag } = {}) {
  const match = str(version).trim().match(/^(\d+)\.(\d+)\.(\d+)(?:\s|$)/);
  if (!effortFlag && (!match || !(Number(match[1]) > 2 || (Number(match[1]) === 2 && Number(match[2]) >= 9)))) return "当前 CLI 版本未验证支持任务级档位";
  if (config?.thinking?.enabled === false || str(config?.thinkingEffort).trim().toLowerCase() === "off") return "配置已关闭思考";
  if (sessionDir && readSessionThinkingEffort(sessionDir) === "off") return "历史会话的思考状态为 off";
  return null;
}

// 钩子注入块与系统提醒块：它们混在 turn.prompt.input 里，不是用户真正写的正文
const HOOK_BLOCK_RE = /<hook_result[\s\S]*?<\/hook_result>/gi;
const REMINDER_BLOCK_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi;

/** 剥离注入块，只留用户正文。 */
function stripInjectedBlocks(text) {
  return str(text).replace(HOOK_BLOCK_RE, "").replace(REMINDER_BLOCK_RE, "");
}

/**
 * 取 turn.prompt.input 里的用户正文：
 * 跳过 meta.source 含 hook 的注入项（钩子注入块常排在第一项），并剥离残留的注入块与系统提醒块。
 */
export function userInputText(input) {
  if (typeof input === "string") return stripInjectedBlocks(input).trim();
  if (!Array.isArray(input)) return "";
  return input
    .filter((part) => part && part.type === "text" && typeof part.text === "string" && !str(part.meta?.source).toLowerCase().includes("hook"))
    .map((part) => stripInjectedBlocks(part.text))
    .filter((text) => text.trim())
    .join("\n")
    .trim();
}

/** 一行 wire 事件若是「用户发起的 turn.prompt」则返回其文本，否则返回空串。 */
function userPromptFromWireLine(line) {
  // 先做子串粗筛：绝大多数行不是 turn.prompt，省掉 JSON.parse
  if (!line || !line.includes('"turn.prompt"')) return "";
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return "";
  }
  if (!isTable(event) || event.type !== "turn.prompt" || event.origin?.kind !== "user") return "";
  return userInputText(event.input);
}

// 只读文件头部这么多字节找第一条用户消息：够覆盖首轮对话，又不会为了一个标题去扫超大日志
const WIRE_HEAD_BYTES = 256 * 1024;

/**
 * 轻量提取会话的第一条用户消息，作为无标题会话的兜底展示摘要。
 * 只读 wire.jsonl 头部（默认最多 256KB）、命中即停，不解析整份日志；
 * 返回值已去掉换行与多余空白并截断到 maxChars（超出部分以 … 结尾），读不到时返回空串。
 */
export function readFirstUserPrompt(sessionDir, { maxBytes = WIRE_HEAD_BYTES, maxChars = 48 } = {}) {
  if (!sessionDir) return "";
  const file = path.join(sessionDir, "agents", "main", "wire.jsonl");
  let fd;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return "";
  }
  try {
    const limit = Math.min(fs.fstatSync(fd).size, Math.max(4096, maxBytes));
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, limit));
    const decoder = new StringDecoder("utf8");
    let pos = 0;
    let rest = "";
    while (pos < limit) {
      const read = fs.readSync(fd, chunk, 0, Math.min(chunk.length, limit - pos), pos);
      if (read <= 0) break;
      pos += read;
      const lines = (rest + decoder.write(chunk.subarray(0, read))).split("\n");
      rest = lines.pop();
      for (const line of lines) {
        const text = userPromptFromWireLine(line);
        if (text) return oneLine(text, maxChars);
      }
    }
    const tail = rest + decoder.end();
    const text = userPromptFromWireLine(tail);
    return text ? oneLine(text, maxChars) : "";
  } catch {
    return "";
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // 文件描述符已关闭
    }
  }
}

/**
 * 读取会话最近若干回合的纯文本问答（供 show-session 与后续交接使用）。
 * 返回 [{ turnId, user, assistant, tools: [{ name, detail }], reason, durationMs, time }]。
 */
function keepEnds(text, limit) {
  if (text.length <= limit) return text;
  const split = Math.floor((limit - 5) / 2);
  return text.slice(0, split) + "\n[…]\n" + text.slice(-(limit - 5 - split));
}

export function readWireTurns(sessionDir, { maxTurns = 4, maxChars = 1500, handoff = false } = {}) {
  const turns = new Map();
  // 同一回合的 turnId 在 turn.prompt 里是数字、在循环事件里是字符串，统一按字符串归并
  const getTurn = (turnId, time) => {
    const key = String(turnId);
    if (!turns.has(key)) turns.set(key, { turnId, user: "", assistant: [], tools: [], reason: null, durationMs: null, time: time ?? null });
    return turns.get(key);
  };
  let current;
  const tests = new Map();
  const checks = [];
  for (const event of scanWire(sessionDir, { types: ["turn.prompt", "prompt.steered", "context.append_loop_event", "turn.ended", "task.terminated"] })) {
    if (event.type === "turn.prompt") {
      current = event.turnId;
      if (handoff && event.origin?.kind === "task") getTurn(current, event.time).notification = true;
    }
    if (handoff && event.type === "prompt.steered" && (event.turnId ?? current) != null) {
      const turn = getTurn(event.turnId ?? current, event.time);
      const text = userInputText(event.content);
      if (text) (turn.additions ||= []).push(text);
    }
    if (handoff && event.type === "task.terminated" && tests.has(event.info?.parentToolCallId)) {
      tests.get(event.info.parentToolCallId).status = event.info.status === "completed" && !event.info.exitCode ? "通过" : "未通过";
    }
    if (event.type === "turn.prompt" && event.origin?.kind === "user") {
      const text = userInputText(event.input);
      if (text) getTurn(event.turnId, event.time).user = text;
    } else if (event.type === "context.append_loop_event") {
      const inner = event.event;
      if (handoff && inner?.type === "tool.result" && tests.has(inner.toolCallId)) {
        const check = tests.get(inner.toolCallId);
        if (inner.result?.isError) check.status = "未通过";
        else if (!check.background && inner.result?.isError === false) check.status = "命令成功";
      }
      if (!inner || inner.turnId === undefined) continue;
      const turn = getTurn(inner.turnId, event.time);
      if (inner.type === "content.part" && inner.part?.type === "text" && typeof inner.part.text === "string") {
        turn.assistant.push(inner.part.text);
      } else if (inner.type === "tool.call") {
        const args = isTable(inner.args) ? inner.args : {};
        const detail = str(pick(args, "command", "path", "file_path", "filePath", "pattern", "url", "query", "description"));
        turn.tools.push({ name: str(inner.name), detail: oneLine(detail, 120) });
        // Report the command result only. Do not inject arbitrary shell output into the handoff.
        if (handoff && inner.toolCallId && /^(Bash|Shell)$/.test(inner.name)) {
          const kind = /(?:^|\s)(node --test|pytest|vitest|jest|swift test|go test|cargo test|(?:npm|pnpm|yarn) (?:run )?(?:test|build|lint|typecheck))\b/.exec(args.command)?.[1];
          if (kind) {
            const check = { kind, status: "待核实", background: !!args.run_in_background };
            checks.push(check);
            tests.set(inner.toolCallId, check);
          }
        }
      }
    } else if (event.type === "turn.ended") {
      const turn = getTurn(event.turnId, event.time);
      turn.reason = str(event.reason) || null;
      turn.durationMs = toInt(event.durationMs);
      turn.time = event.time ?? turn.time;
    }
  }

  if (handoff) {
    const list = [...turns.values()].filter(t => !t.notification && (t.user || t.additions?.length));
    const selected = list.slice(-maxTurns);
    const latestText = list.at(-1)?.assistant.at(-1);
    const additions = list.flatMap(t => t.additions || []);
    return {
      original: keepEnds(list[0]?.user || "", 1600),
      additions: keepEnds(additions.join("\n"), 2400),
      checks: checks.slice(-8).map(c => c.kind + " · " + c.status),
      final: keepEnds(latestText || "", 2400),
      turns: selected.map(t => ({ turnId: t.turnId, user: keepEnds(t.user, maxChars),
        assistant: keepEnds(t.assistant.join("\n\n").trim(), maxChars), reason: t.reason })),
    };
  }
  return [...turns.values()]
    .filter((turn) => turn.user || turn.assistant.length || turn.tools.length)
    .sort((a, b) => (a.time || 0) - (b.time || 0))
    .slice(-maxTurns)
    .map((turn) => ({ ...turn, user: truncate(turn.user, maxChars), assistant: truncate(turn.assistant.join("\n\n").trim(), maxChars) }));
}

/** 以最近一次实际回复为准。usage 记录的是完整别名，replyModel 可能只有协议名。 */
export function readSessionModelTrail(sessionDir) {
  let lastReplyModel = null, lastAlias = "", lastUsageModel = "", turns = 0;
  for (const event of scanWire(sessionDir, { types: ["turn.ended", "profile.bind", "usage.record", "config.update"] })) {
    if (event.type === "turn.ended") {
      turns++;
      if (event.replyModel) lastReplyModel = event.replyModel;
    } else if (event.type === "usage.record" && (!event.usageScope || event.usageScope === "turn") && event.model) {
      lastUsageModel = str(event.model);
      lastReplyModel = null;
    } else if (event.modelAlias) {
      lastAlias = str(event.modelAlias);
    }
  }
  return { turns, lastReplyModel, lastAlias, lastUsageModel };
}

// Keep a one-way identity, never the URL or credentials, in persisted authorizations.
export function modelRoute(model) {
  return createHash("sha256").update(JSON.stringify([model.alias, model.model, model.provider, model.providerType,
    model.isLocal, str(model.baseUrl).replace(/\/+$/, "")])).digest("hex");
}

export function resolveSessionModel(sessionDir, config) {
  const { turns, lastReplyModel: reply, lastAlias, lastUsageModel } = readSessionModelTrail(sessionDir);
  const modelId = str(isTable(reply) ? pick(reply, "model", "modelAlias") : reply);
  const provider = str(reply?.provider);
  const candidates = config.models.filter(m => m.model === modelId || m.alias === modelId);
  const source = modelId ? "replyModel" : lastUsageModel ? "usage" : "profileBind";
  const hint = lastUsageModel && lastUsageModel !== modelId ? lastUsageModel : lastAlias || lastUsageModel;
  const hinted = findModel(config, hint);
  const ambiguous = () => ({ known: false, alias: null, requiresConfirmation: true, reason: "unverifiable", modelId, turns });
  let match = hinted;
  if (modelId) {
    const exact = candidates.filter(m => m.provider === provider);
    // Kimi 的 provider 字段常为 openai，不能把协议名当作某条供应商线路。
    const protocol = candidates.some(m => m.providerType === provider) || ["openai", "anthropic", "openai_responses"].includes(provider);
    if (hinted && candidates.includes(hinted)) {
      if (!protocol && provider && hinted.provider !== provider) return ambiguous();
    } else {
      if (lastUsageModel && lastUsageModel !== modelId) return ambiguous();
      if (hint && !hinted && hint.includes("/")) return ambiguous();
      const pool = provider && !protocol ? exact : candidates;
      if (pool.length !== 1) return ambiguous();
      match = pool[0];
    }
  }
  if (!match) return ambiguous();
  return { known: true, source, alias: match.alias, modelId: match.model, provider: match.provider,
    providerType: match.providerType, isLocal: match.isLocal, turns };
}

export function checkSessionModelCompat(sessionDir, targetAlias, config) {
  const targetModel = findModel(config, targetAlias);
  const sessionModel = resolveSessionModel(sessionDir, config);
  const ok = !!targetModel && sessionModel.known && sessionModel.alias === targetModel.alias &&
    sessionModel.provider === targetModel.provider && sessionModel.isLocal === targetModel.isLocal;
  return { ok, action: ok ? "resume" : "new-session", sessionModel, targetModel,
    reason: ok ? "same-model" : sessionModel.known ? "model-mismatch" : "unverifiable",
    switchesCloudLocal: sessionModel.known && targetModel ? sessionModel.isLocal !== targetModel.isLocal : null };
}
