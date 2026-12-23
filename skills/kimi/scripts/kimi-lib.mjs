#!/usr/bin/env node
/**
 * kimi-collaborator 公共库（纯 Node 内置模块，零 npm 依赖）。
 *
 *   1. parseKimiConfig()        解析 ~/.kimi-code/config.toml，区分云端/本地模型
 *   2. listKimiSessions()       读取历史会话（kimi session list --all --json，降级 session_index.jsonl）
 *   3. readStatus()/updateStatus()  原子读写 ~/.kimi-code/antigravity-kimi-status.json
 *   4. detectWorkspaceConflicts()   同工作区并发 Kimi 进程检测（状态文件 + ps/lsof + 锁文件）
 *   5. scanWire()/readWireTurns()   读取会话 wire.jsonl（防串台比对、历史回合）
 *      readFirstUserPrompt()    只读 wire.jsonl 头部取第一条用户消息（无标题会话的兜底摘要）
 *   6. createRunProgress() + applyStreamEvent()   解读 stream-json 事件，维护步骤、日志与错误
 *   7. gitSnapshot()            Git 基线与改动摘要
 *   8. reconcileRuns()          收口“监督进程已退出”的遗留任务（按落盘日志补采结果）
 *
 * 本文件只被 import，不产生任何副作用；直接执行时提供只读诊断子命令：
 *   node kimi-lib.mjs models | sessions [--limit N] [--cwd DIR] | status
 *                      | capabilities | check <workspace> | session-model <sessionId>
 *                      | turns <sessionId> [--turns N]
 *
 * 路径由 KIMI_CODE_HOME 推导（默认 ~/.kimi-code）；KIMI_COLLABORATOR_STATE_HOME 可单独指定
 * 插件状态文件目录，便于在不触碰真实状态的前提下做隔离测试。
 */

import fs from "node:fs";
import { observeTask, taskNotice, taskSummary } from "./task-events.mjs";
import os from "node:os";
import path from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

export const DEFAULT_MODEL = "kimi-code/k3.1-pro";
export const DEFAULT_PERMISSION = "auto";
export const PERMISSION_MODES = Object.freeze(["yolo", "auto"]);
export const STATUS_SCHEMA_VERSION = 1;
export const MAX_TRACKED_RUNS = 30;

// ---------------------------------------------------------------------------
// 路径
// ---------------------------------------------------------------------------

export function kimiHome() {
  const env = process.env.KIMI_CODE_HOME;
  return env && env.trim() ? path.resolve(env.trim()) : path.join(os.homedir(), ".kimi-code");
}

/**
 * 推导各类路径。config / sessions / locks 始终跟随 Kimi 自己的 home（KIMI_CODE_HOME，默认 ~/.kimi-code）；
 * 插件自己的状态文件默认也放在那里，可用 KIMI_COLLABORATOR_STATE_HOME 单独指到别处（隔离测试用）。
 */
export function paths() {
  const home = kimiHome();
  const stateHomeOverride = (process.env.KIMI_COLLABORATOR_STATE_HOME || "").trim();
  const stateHome = stateHomeOverride ? path.resolve(stateHomeOverride) : home;
  const status = path.join(stateHome, "antigravity-kimi-status.json");
  return {
    home,
    stateHome,
    config: path.join(home, "config.toml"),
    status,
    statusLock: `${status}.lock`,
    announced: path.join(stateHome, "antigravity-kimi-announced.json"),
    logsDir: path.join(stateHome, "antigravity-kimi-logs"),
    sessionsDir: path.join(home, "sessions"),
    sessionIndex: path.join(home, "session_index.jsonl"),
    sessionLocksDir: path.join(home, "locks", "sessions"),
  };
}

/**
 * 规范化为真实路径（解析符号链接）。目录尚不存在时，解析到最近一级存在的父目录再拼回剩余部分，
 * 保证 /tmp/x 与 /private/tmp/x 这类写法能归一。
 */
export function normalizeWorkspace(input) {
  if (!input) return "";
  let abs = path.resolve(String(input));
  const trailing = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(abs), ...trailing);
    } catch {
      const parent = path.dirname(abs);
      if (parent === abs) return abs;
      trailing.unshift(path.basename(abs));
      abs = parent;
    }
  }
}

function foldCase(p) {
  // macOS 默认文件系统不区分大小写，统一小写比较，避免同一目录因大小写被当成两个工作区
  return process.platform === "darwin" ? p.toLowerCase() : p;
}

export function sameDir(a, b) {
  const x = foldCase(normalizeWorkspace(a).replace(/\/+$/, "") || "/");
  const y = foldCase(normalizeWorkspace(b).replace(/\/+$/, "") || "/");
  return x === y;
}

/**
 * 是否视为“同一工作区”：目录完全相同，或互为上下级目录。
 * 上下级例外：较浅的一侧是家目录或其上级时不算（大量工具默认在家目录启动，误拦面太大）。
 */
export function isSameWorkspace(a, b) {
  const x = foldCase(normalizeWorkspace(a).replace(/\/+$/, ""));
  const y = foldCase(normalizeWorkspace(b).replace(/\/+$/, ""));
  if (!x || !y) return false;
  if (x === y) return true;
  const ancestor = y.startsWith(x + path.sep) ? x : x.startsWith(y + path.sep) ? y : null;
  if (ancestor === null) return false;
  const home = foldCase(normalizeWorkspace(os.homedir()).replace(/\/+$/, ""));
  return ancestor !== path.sep && ancestor !== home && !home.startsWith(ancestor + path.sep);
}

export function workspaceKey(workspace) {
  return normalizeWorkspace(workspace).replace(/\/+$/, "") || path.sep;
}

export function normalizeConvId(input) {
  const id = String(input || "").trim();
  if (!id) return "";
  return id.startsWith("conv-") ? id : `conv-${id}`;
}

// ---------------------------------------------------------------------------
// 通用小工具
// ---------------------------------------------------------------------------

export function isTable(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function str(value) {
  return value === undefined || value === null ? "" : String(value);
}

export function trashOrRemove(targets) {
  const list = (Array.isArray(targets) ? targets : [targets]).filter(target => typeof target === "string" && target);
  if (!list.length) return true;
  const result = spawnSync("trash", list, { stdio: "ignore", timeout: 4000 });
  if (result.status === 0) return true;
  try {
    for (const target of list) fs.rmSync(target, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

export function toInt(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = typeof value === "number" ? value : Number(String(value).replace(/_/g, ""));
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function toStringArray(value) {
  if (Array.isArray(value)) return value.map((v) => String(v));
  if (typeof value === "string" && value.trim()) return value.split(",").map((v) => v.trim()).filter(Boolean);
  return [];
}

/** 依次取第一个存在且非空的键（兼容 snake_case 与 camelCase 两种写法）。 */
function pick(obj, ...keys) {
  for (const key of keys) {
    if (obj !== null && typeof obj === "object" && obj[key] !== undefined && obj[key] !== null) return obj[key];
  }
  return undefined;
}

export function readJsonSafe(file) {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(stripBom(fs.readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

export function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function truncate(text, max) {
  const s = String(text ?? "");
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export function oneLine(text, max = 200) {
  return truncate(String(text ?? "").replace(/\s+/g, " ").trim(), max);
}

export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function formatContextSize(size) {
  const n = toInt(size);
  if (!n || n <= 0) return "";
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(n % (1024 * 1024) ? 1 : 0)}M`;
  if (n >= 1024) return `${Math.round(n / 1024)}K`;
  return String(n);
}

export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m${s % 60}s` : `${Math.floor(m / 60)}h${m % 60}m`;
}

// ---------------------------------------------------------------------------
// TOML 子集解析器
// 覆盖 config.toml 会用到的语法：普通/带引号/点分键、基本字符串与多行字符串、字面量字符串、
// 数组、内联表、[table] 与 [[array of table]]、整数/浮点/布尔/日期（日期按字符串保留）。
// ---------------------------------------------------------------------------

export class TomlError extends Error {
  constructor(message, line, column) {
    super(`TOML 解析失败（第 ${line} 行第 ${column} 列）：${message}`);
    this.name = "TomlError";
  }
}

const BARE_KEY_CHAR = /[A-Za-z0-9_-]/;
const LOCAL_BASE_URL = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/]+@)?(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;

/** 无原型对象：既避免键名撞上原型成员，也让 "__proto__" 之类的键无法污染原型。 */
function newTable() {
  return { __proto__: null };
}

export function parseToml(text) {
  return new TomlParser(String(text)).parseDocument();
}

class TomlParser {
  constructor(src) {
    this.src = src;
    this.pos = 0;
    this.len = src.length;
    this.root = newTable();
    this.current = this.root;
  }

  fail(message) {
    let line = 1;
    let lineStart = 0;
    for (let i = 0; i < this.pos && i < this.len; i += 1) {
      if (this.src.charCodeAt(i) === 10) {
        line += 1;
        lineStart = i + 1;
      }
    }
    throw new TomlError(message, line, this.pos - lineStart + 1);
  }

  eof() {
    return this.pos >= this.len;
  }

  at(token) {
    return this.src.startsWith(token, this.pos);
  }

  skipSpaces() {
    while (!this.eof() && (this.src[this.pos] === " " || this.src[this.pos] === "\t")) this.pos += 1;
  }

  skipComment() {
    if (!this.eof() && this.src[this.pos] === "#") {
      while (!this.eof() && this.src[this.pos] !== "\n") this.pos += 1;
    }
  }

  /** 跳过空格、制表、换行与注释。 */
  skipBlank() {
    for (;;) {
      this.skipSpaces();
      if (!this.eof() && (this.src[this.pos] === "\n" || this.src[this.pos] === "\r")) {
        this.pos += 1;
        continue;
      }
      if (!this.eof() && this.src[this.pos] === "#") {
        this.skipComment();
        continue;
      }
      return;
    }
  }

  parseDocument() {
    this.skipBlank();
    while (!this.eof()) {
      if (this.src[this.pos] === "[") this.parseTableHeader();
      else this.parseAssignment(this.current);
      this.skipSpaces();
      this.skipComment();
      if (this.eof()) return this.root;
      if (this.src[this.pos] !== "\n" && this.src[this.pos] !== "\r") this.fail("键值对之后出现多余内容");
      this.skipBlank();
    }
    return this.root;
  }

  parseTableHeader() {
    const isArray = this.at("[[");
    this.pos += isArray ? 2 : 1;
    const parts = this.parseKey();
    this.skipSpaces();
    if (!this.at(isArray ? "]]" : "]")) this.fail("表头缺少右括号");
    this.pos += isArray ? 2 : 1;
    this.current = this.descend(parts, isArray);
    if (this.current === this.root.thinking) this.thinkingHeader = this.pos;
  }

  parseAssignment(table) {
    const parts = this.parseKey();
    this.skipSpaces();
    if (this.eof() || this.src[this.pos] !== "=") this.fail("键名之后缺少 =");
    this.pos += 1;
    this.skipSpaces();
    const start = this.pos;
    const value = this.parseValue();
    const owner = this.descendForAssignment(table, parts);
    const key = parts.at(-1);
    this.onValue?.(owner, key, start, this.pos);
    owner[key] = value;
  }

  parseKey() {
    const parts = [];
    for (;;) {
      this.skipSpaces();
      const c = this.src[this.pos];
      if (c === '"') parts.push(this.at('"""') ? this.parseMultilineBasicString() : this.parseBasicString());
      else if (c === "'") parts.push(this.at("'''") ? this.parseMultilineLiteralString() : this.parseLiteralString());
      else {
        const start = this.pos;
        while (!this.eof() && BARE_KEY_CHAR.test(this.src[this.pos])) this.pos += 1;
        if (this.pos === start) this.fail("期望键名");
        parts.push(this.src.slice(start, this.pos));
      }
      this.skipSpaces();
      if (this.src[this.pos] === ".") {
        this.pos += 1;
        continue;
      }
      return parts;
    }
  }

  parseValue() {
    if (this.eof()) this.fail("期望一个值");
    const c = this.src[this.pos];
    if (c === '"') return this.at('"""') ? this.parseMultilineBasicString() : this.parseBasicString();
    if (c === "'") return this.at("'''") ? this.parseMultilineLiteralString() : this.parseLiteralString();
    if (c === "[") return this.parseArray();
    if (c === "{") return this.parseInlineTable();
    return this.parseBareValue();
  }

  parseBareValue() {
    const start = this.pos;
    while (!this.eof()) {
      const c = this.src[this.pos];
      if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "," || c === "#" || c === "]" || c === "}") break;
      this.pos += 1;
    }
    if (this.pos === start) this.fail("期望一个值");
    const token = this.src.slice(start, this.pos);
    if (token === "true") return true;
    if (token === "false") return false;
    if (/^[+-]?(inf|nan)$/i.test(token)) {
      return token.toLowerCase().endsWith("nan") ? NaN : token.startsWith("-") ? -Infinity : Infinity;
    }
    // 日期时间按原样字符串保留，避免被当成减法表达式
    if (/^\d{4}-\d{2}-\d{2}/.test(token) || /^\d{2}:\d{2}/.test(token)) return token;
    const compact = token.replace(/_/g, "");
    const sign = compact.startsWith("-") ? -1 : 1;
    const body = compact.replace(/^[+-]/, "");
    if (/^0x[0-9a-f]+$/i.test(body)) return sign * Number.parseInt(body.slice(2), 16);
    if (/^0o[0-7]+$/.test(body)) return sign * Number.parseInt(body.slice(2), 8);
    if (/^0b[01]+$/.test(body)) return sign * Number.parseInt(body.slice(2), 2);
    if (/^\d+$/.test(body)) {
      const n = sign * Number(body);
      return Number.isSafeInteger(n) ? n : token;
    }
    if (/^(?:\d+\.\d+(?:[eE][+-]?\d+)?|\d+[eE][+-]?\d+|\.\d+(?:[eE][+-]?\d+)?)$/.test(body)) return sign * Number(body);
    return token;
  }

  parseArray() {
    this.pos += 1;
    const out = [];
    for (;;) {
      this.skipBlank();
      if (this.eof()) this.fail("数组缺少 ]");
      if (this.src[this.pos] === "]") {
        this.pos += 1;
        return out;
      }
      out.push(this.parseValue());
      this.skipBlank();
      if (this.src[this.pos] === ",") {
        this.pos += 1;
        continue;
      }
      if (this.src[this.pos] === "]") {
        this.pos += 1;
        return out;
      }
      this.fail("数组元素之间缺少逗号");
    }
  }

  parseInlineTable() {
    this.pos += 1;
    const table = newTable();
    this.skipSpaces();
    if (this.src[this.pos] === "}") {
      this.pos += 1;
      return table;
    }
    for (;;) {
      const parts = this.parseKey();
      this.skipSpaces();
      if (this.src[this.pos] !== "=") this.fail("内联表缺少 =");
      this.pos += 1;
      this.skipSpaces();
      const start = this.pos;
      const value = this.parseValue();
      const owner = this.descendForAssignment(table, parts);
      this.onValue?.(owner, parts.at(-1), start, this.pos);
      owner[parts[parts.length - 1]] = value;
      this.skipSpaces();
      if (this.src[this.pos] === ",") {
        this.pos += 1;
        this.skipSpaces();
        continue;
      }
      if (this.src[this.pos] === "}") {
        this.pos += 1;
        return table;
      }
      this.fail("内联表缺少 }");
    }
  }

  descendForAssignment(table, parts) {
    let node = table;
    for (const key of parts.slice(0, -1)) {
      if (!Object.hasOwn(node, key)) node[key] = newTable();
      node = Array.isArray(node[key]) ? node[key][node[key].length - 1] : node[key];
      if (!isTable(node)) this.fail(`键 "${key}" 已是非表值，无法继续展开`);
    }
    return node;
  }

  descend(parts, isArray) {
    let node = this.root;
    for (let i = 0; i < parts.length; i += 1) {
      const key = parts[i];
      const last = i === parts.length - 1;
      if (!Object.hasOwn(node, key)) node[key] = last && isArray ? [] : newTable();
      let target = node[key];
      if (Array.isArray(target)) target = target[target.length - 1];
      if (last) {
        if (isArray) {
          const arr = node[key];
          if (!Array.isArray(arr)) this.fail(`"${key}" 已定义为非数组，不能再用 [[…]] 追加`);
          const element = newTable();
          arr.push(element);
          return element;
        }
        if (!isTable(target)) this.fail(`"${key}" 已定义为非表值`);
        return target;
      }
      if (!isTable(target)) this.fail(`键 "${key}" 已是非表值，无法继续展开`);
      node = target;
    }
    return node;
  }

  parseEscape() {
    this.pos += 1;
    if (this.eof()) this.fail("转义序列不完整");
    const c = this.src[this.pos];
    this.pos += 1;
    switch (c) {
      case "b":
        return "\b";
      case "t":
        return "\t";
      case "n":
        return "\n";
      case "f":
        return "\f";
      case "r":
        return "\r";
      case '"':
        return '"';
      case "\\":
        return "\\";
      case "u":
      case "U": {
        const width = c === "u" ? 4 : 8;
        const hex = this.src.slice(this.pos, this.pos + width);
        if (hex.length !== width || !/^[0-9A-Fa-f]+$/.test(hex)) this.fail("Unicode 转义不合法");
        this.pos += width;
        const code = Number.parseInt(hex, 16);
        if (code > 0x10ffff) this.fail("Unicode 转义超出范围");
        return String.fromCodePoint(code);
      }
      default:
        this.fail(`未知转义序列 \\${c}`);
    }
  }

  parseBasicString() {
    this.pos += 1;
    let out = "";
    for (;;) {
      if (this.eof()) this.fail("字符串缺少右引号");
      const c = this.src[this.pos];
      if (c === '"') {
        this.pos += 1;
        return out;
      }
      if (c === "\\") {
        out += this.parseEscape();
        continue;
      }
      if (c === "\n") this.fail("单行字符串不能换行");
      out += c;
      this.pos += 1;
    }
  }

  parseLiteralString() {
    this.pos += 1;
    const end = this.src.indexOf("'", this.pos);
    if (end === -1) this.fail("字面量字符串缺少右引号");
    const out = this.src.slice(this.pos, end);
    if (out.includes("\n")) this.fail("单行字符串不能换行");
    this.pos = end + 1;
    return out;
  }

  trimFirstNewline() {
    if (this.at("\r\n")) this.pos += 2;
    else if (this.at("\n")) this.pos += 1;
  }

  parseMultilineBasicString() {
    this.pos += 3;
    this.trimFirstNewline();
    let out = "";
    for (;;) {
      if (this.eof()) this.fail('多行字符串缺少结束符 """');
      if (this.src[this.pos] === '"') {
        let quotes = 0;
        while (this.src[this.pos + quotes] === '"') quotes += 1;
        if (quotes >= 3) {
          out += '"'.repeat(quotes - 3);
          this.pos += quotes;
          return out;
        }
        out += '"'.repeat(quotes);
        this.pos += quotes;
        continue;
      }
      if (this.src[this.pos] === "\\") {
        // 行尾反斜杠：续行，吞掉其后所有空白与换行
        let look = this.pos + 1;
        while (this.src[look] === " " || this.src[look] === "\t") look += 1;
        if (this.src[look] === "\n" || this.src[look] === "\r") {
          // 只吞掉反斜杠之后的空白与换行；反斜杠之前的空白按规范保留
          this.pos = look;
          while (!this.eof() && /\s/.test(this.src[this.pos])) this.pos += 1;
          continue;
        }
        out += this.parseEscape();
        continue;
      }
      out += this.src[this.pos];
      this.pos += 1;
    }
  }

  parseMultilineLiteralString() {
    this.pos += 3;
    this.trimFirstNewline();
    let out = "";
    for (;;) {
      const end = this.src.indexOf("'", this.pos);
      if (end === -1) this.fail("多行字面量字符串缺少结束符 '''");
      out += this.src.slice(this.pos, end);
      let run = 0;
      while (this.src[end + run] === "'") run += 1;
      this.pos = end + run;
      // 连续 3 个及以上引号时，最后 3 个是结束符，其余属于内容
      if (run >= 3) return out + "'".repeat(run - 3);
      out += "'".repeat(run);
    }
  }
}

// ---------------------------------------------------------------------------
// config.toml
// ---------------------------------------------------------------------------

/**
 * 解析 Kimi 配置，返回：
 *   { configPath, defaultModel, defaultPermissionMode, thinking, thinkingEffort, models, providers,
 *     modelCount, localCount, cloudCount, warnings }
 * 每个 model：{ alias, displayName, provider, providerType, baseUrl, model, maxContextSize,
 *               supportEfforts, defaultEffort, capabilities, isLocal, kind: "cloud"|"local" }
 * thinking：config.toml 里 [thinking] 段的只读快照 { enabled, effort }（缺段时为 null）；
 * thinkingEffort：全局当前思考档位（未配置时为 null）。
 */
export function parseKimiConfig(opts = {}) {
  const configPath = opts.configPath || paths().config;
  if (!fs.existsSync(configPath)) {
    const err = new Error(`找不到 Kimi 配置文件：${configPath}`);
    err.code = "ENOENT";
    throw err;
  }
  const toml = parseToml(stripBom(fs.readFileSync(configPath, "utf8")));

  const providers = {};
  for (const [name, def] of Object.entries(isTable(toml.providers) ? toml.providers : {})) {
    if (!isTable(def)) continue;
    const baseUrl = str(pick(def, "base_url", "baseUrl"));
    providers[name] = { name, type: str(pick(def, "type")), baseUrl, isLocal: LOCAL_BASE_URL.test(baseUrl) };
  }

  const models = [];
  const warnings = [];
  for (const [alias, def] of Object.entries(isTable(toml.models) ? toml.models : {})) {
    if (!isTable(def)) continue;
    const slash = alias.indexOf("/");
    const provider = str(pick(def, "provider")) || (slash > -1 ? alias.slice(0, slash) : alias);
    const providerDef = providers[provider];
    const baseUrl = providerDef ? providerDef.baseUrl : "";
    const modelId = str(pick(def, "model")) || (slash > -1 ? alias.slice(slash + 1) : alias);
    const isLocal = LOCAL_BASE_URL.test(baseUrl);
    if (!providerDef) warnings.push(`模型 ${alias} 引用了未定义的 provider「${provider}」`);
    models.push({
      alias,
      displayName: str(pick(def, "display_name", "displayName")) || modelId,
      provider,
      providerType: providerDef ? providerDef.type : "",
      baseUrl,
      model: modelId,
      maxContextSize: toInt(pick(def, "max_context_size", "maxContextSize")),
      supportEfforts: toStringArray(pick(def, "support_efforts", "supportEfforts")),
      defaultEffort: str(pick(def, "default_effort", "defaultEffort")) || null,
      capabilities: toStringArray(def.capabilities),
      isLocal,
      kind: isLocal ? "local" : "cloud",
    });
  }

  const defaultModel = str(pick(toml, "default_model", "defaultModel")) || null;
  const defaultPermissionMode = str(pick(toml, "default_permission_mode", "defaultPermissionMode")) || null;
  if (defaultModel && !models.some((m) => m.alias === defaultModel)) {
    warnings.push(`default_model「${defaultModel}」不在 [models.*] 中`);
  }

  // 控制台与派活脚本只读 [thinking]，用来判断能否为任务单独指定档位。
  const thinkingTable = isTable(toml.thinking) ? toml.thinking : null;
  const thinking = thinkingTable
    ? { enabled: thinkingTable.enabled === true ? true : thinkingTable.enabled === false ? false : null, effort: str(pick(thinkingTable, "effort")) || null }
    : null;

  const localCount = models.filter((m) => m.isLocal).length;
  return {
    configPath,
    defaultModel,
    defaultPermissionMode,
    thinking,
    thinkingEffort: thinking?.effort || null,
    models,
    providers,
    modelCount: models.length,
    localCount,
    cloudCount: models.length - localCount,
    warnings,
  };
}

export function findModel(config, alias) {
  const wanted = str(alias).trim();
  if (!wanted) return null;
  return config.models.find((m) => m.alias === wanted) || config.models.find((m) => m.alias.toLowerCase() === wanted.toLowerCase()) || null;
}

/** 输入写错时的相近模型提示：按 provider 名与模型名片段（长度 ≥ 2）做包含匹配。 */
export function suggestModels(config, input) {
  const parts = str(input).toLowerCase().split(/[\s/]+/).filter((part) => part.length >= 2);
  if (!parts.length) return [];
  return config.models
    .filter((m) => parts.some((part) => m.alias.toLowerCase().includes(part)))
    .slice(0, 6)
    .map((m) => m.alias);
}

// ---------------------------------------------------------------------------
// 思考档位（[thinking].effort）
// ---------------------------------------------------------------------------

/** 档位取值只允许字母数字与 . _ -，避免传入引号、换行等无效值。 */
const EFFORT_VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** 规范化档位取值：非法（空、含特殊字符）一律返回空串。 */
export function normalizeEffort(value) {
  const text = str(value).trim();
  return EFFORT_VALUE_RE.test(text) ? text : "";
}

/** 在已知模型时校验档位是否可用；模型未知（无 config）时只做格式校验。 */
export function resolveEffort(value, model) {
  const effort = normalizeEffort(value);
  if (!effort) return null;
  if (!model) return effort;
  const supported = Array.isArray(model.supportEfforts) ? model.supportEfforts.map((item) => str(item).trim()).filter(Boolean) : [];
  return supported.includes(effort) ? effort : null;
}

// 仅生成子进程的私有副本。按解析器定位真值，保留注释、多行字符串及其它模型的配置。
export function taskConfigText(source, alias, effort) {
  if (!normalizeEffort(effort) || ["off", "default"].includes(effort)) throw new Error("无效的思考档位");
  const text = stripBom(source);
  const parser = new TomlParser(text);
  const spans = new Map();
  parser.onValue = (owner, key, start, end) => {
    if (!["effort", "thinking", "default_effort"].includes(key)) return;
    if (!spans.has(owner)) spans.set(owner, new Map());
    spans.get(owner).set(key, [start, end]);
  };
  const doc = parser.parseDocument();
  const model = doc.models?.[alias];
  if (!model || !toStringArray(pick(model, "support_efforts", "supportEfforts")).includes(effort)) throw new Error("模型档位已变更，请刷新后重试");
  if (doc.thinking?.enabled === false || doc.thinking?.effort === "off") throw new Error("配置已关闭思考");
  const edits = [];
  const value = JSON.stringify(effort);
  const entry = spans.get(doc.thinking)?.get("effort");
  const inline = spans.get(doc)?.get("thinking");
  if (entry) edits.push([...entry, value]);
  else if (parser.thinkingHeader) {
    const at = text.indexOf("\n", parser.thinkingHeader);
    const pos = at === -1 ? text.length : at + 1;
    edits.push([pos, pos, (at === -1 ? "\n" : "") + "effort = " + value + "\n"]);
  } else if (inline && text[inline[0]] === "{") {
    const pos = inline[0] + 1;
    edits.push([pos, pos, " effort = " + value + (Object.keys(doc.thinking).length ? "," : " ")]);
  } else if (!doc.thinking || isTable(doc.thinking)) edits.push([0, 0, "thinking.effort = " + value + "\n"]);
  else throw new Error("无法生成独立思考配置");
  const modelDefault = spans.get(model)?.get("default_effort");
  if (modelDefault) edits.push([...modelDefault, value]);
  let copy = text;
  for (const [start, end, replacement] of edits.sort((a, b) => b[0] - a[0])) copy = copy.slice(0, start) + replacement + copy.slice(end);
  if (parseToml(copy).thinking?.effort !== effort) throw new Error("独立思考配置校验失败");
  return copy;
}

/** 只读读取 config.toml 当前的全局思考档位（文件缺失或语法错误时返回 null）。 */
export function readConfigThinkingEffort(configPath = paths().config) {
  try {
    const toml = parseToml(stripBom(fs.readFileSync(configPath, "utf8")));
    return isTable(toml.thinking) ? str(pick(toml.thinking, "effort")) || null : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Kimi CLI 可执行文件
// ---------------------------------------------------------------------------

function searchPath(name) {
  for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // 继续找下一个目录
    }
  }
  return null;
}

/** GUI 进程的 PATH 里可能没有 ~/.local/bin 与 ~/.kimi-code/bin，这里显式兜底。 */
export function kimiBin() {
  const candidates = [
    process.env.KIMI_BIN,
    searchPath("kimi"),
    path.join(kimiHome(), "bin", "kimi"),
    "/usr/local/bin/kimi",
    "/opt/homebrew/bin/kimi",
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // 继续找下一个候选
    }
  }
  return "kimi";
}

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
  if (event.type === "system.version") {
    progress.cliVersion = event.version || progress.cliVersion;
  } else if (event.type === "session.resume_hint" && event.session_id) {
    progress.sessionId = event.session_id;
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
function recoverStderrError(file) {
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
  progress.completed = Boolean(progress.sessionId) && !progress.apiError;
  return progress;
}

// ---------------------------------------------------------------------------
// 状态文件（原子读写 + 互斥锁）
// ---------------------------------------------------------------------------

export function appendTaskReport(run) {
  if (!run.sessionId) return run;
  try {
    const dir = findSessionDir(run.sessionId);
    if (!dir) return run;
    const tasks = new Map();
    for (const e of scanWire(dir, { types: ["task.started", "task.terminated"] })) observeTask(tasks, e);
    const counts = taskSummary(tasks, run.startedAt, run.finishedAt);
    if (counts.done + counts.running + counts.failed) run.background = counts;
    const notice = taskNotice(counts);
    if (notice) {
      run.warnings = [...(run.warnings || []), notice];
      if (run.status === "done") run.step = "执行结束，后台命令待核查";
    }
  } catch { /* Missing or rotating wire records must not lose the primary result. */ }
  return run;
}

/** Continuing is only valid against the same binding and the latest interrupted task. */
export function continuationTarget(status, convId, workspace, runId) {
  const binding = getConversation(status, convId);
  if (!binding || !convId || !sameDir(binding.workspace, workspace)) return null;
  const matches = r => normalizeConvId(r.convId) === convId && sameDir(r.workspace, workspace);
  const run = latestFinishedRun(status, matches);
  if (!run || run.runId !== runId || !["stopped","timeout","orphaned","failed"].includes(run.status) ||
      !isValidSessionId(run.sessionId) || binding.sessionId !== run.sessionId || binding.model !== run.model ||
      binding.permissionMode !== run.permissionMode || binding.forceResumeApproval || run.intercepted ||
      (run.finishedRevision && run.finishedRevision !== binding.revision) ||
      (run.route && binding.route && run.route !== binding.route) ||
      activeRuns(status).some(matches)) return null;
  return run;
}

export function runDeadline(run) {
  const hard = run.deadlineAt || Infinity;
  const idle = run.idleMs ? (run.lastActivityAt || run.startedAt) + run.idleMs + (run.idleGraceMs || 0) : Infinity;
  return { at: Math.min(hard, idle), reason: idle < hard ? "idle" : "total" };
}

export function extendDeadline(status, convId, workspace, runId, expected, now = Date.now()) {
  const run = status.runs[runId];
  const binding = getConversation(status, convId);
  if (!convId || !run || run.status !== "running" || run.stopRequested || run.supervised === false ||
      normalizeConvId(run.convId) !== convId || !sameDir(run.workspace, workspace) ||
      (binding && !sameDir(binding.workspace, workspace)) || !isPidAlive(run.supervisorPid) ||
      !run.deadlineAt || expected !== run.deadlineAt || runDeadline(run).at <= now) {
    throw new Error("任务已变更或已到期，请刷新状态");
  }
  run.deadlineAt += 900000;
  run.idleGraceMs = (run.idleGraceMs || 0) + 900000;
  syncActiveRun(status);
  return run.deadlineAt;
}

export function emptyStatus() {
  return {
    schemaVersion: STATUS_SCHEMA_VERSION,
    updatedAt: 0,
    workspaceDefaults: {},
    conversations: {},
    runs: {},
    activeRun: null,
    lastRun: null,
    cliCapabilities: null,
  };
}

export function readStatus() {
  const raw = readJsonSafe(paths().status);
  if (!isTable(raw)) return emptyStatus();
  const status = emptyStatus();
  status.updatedAt = toInt(raw.updatedAt) || 0;
  status.workspaceDefaults = isTable(raw.workspaceDefaults) ? raw.workspaceDefaults : {};
  status.conversations = isTable(raw.conversations) ? raw.conversations : {};
  status.runs = isTable(raw.runs) ? raw.runs : {};
  status.activeRun = isTable(raw.activeRun) ? raw.activeRun : null;
  status.lastRun = isTable(raw.lastRun) ? raw.lastRun : null;
  status.cliCapabilities = isTable(raw.cliCapabilities) ? raw.cliCapabilities : null;
  return status;
}

export function writeStatusAtomic(status) {
  const p = paths();
  fs.mkdirSync(p.stateHome, { recursive: true });
  status.updatedAt = Date.now();
  const tmp = `${p.status}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  // 仅本人可读：状态文件里带有任务回复与日志片段
  fs.writeFileSync(tmp, `${JSON.stringify(status, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, p.status);
  return status;
}

/** 读取锁文件里的 `<pid>:<token>`；文件不存在或内容不可解析时返回 { pid: null, token: "" }。 */
function readLockInfo(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const match = /^\s*(\d+)\s*:\s*(\S*)/.exec(raw);
    return { pid: match ? Number(match[1]) : null, token: match ? match[2] : "", raw };
  } catch {
    return { pid: null, token: "", raw: "" };
  }
}

/**
 * 互斥锁：O_EXCL 创建锁文件并写入 `<pid>:<随机 token>`，超时后放弃。
 * 锁文件超过 staleMs 时先看持有者 PID：
 *   - PID 仍存活且未超过硬上限（max(staleMs * 6, 30000)）→ 视为“持有者只是慢”，不接管，继续等；
 *   - PID 已死、读不到 PID 且已过硬上限、或已超过硬上限 → 清理残留并接管。
 * 释放时先核对锁文件里的 token 仍是自己，再 unlink，避免误删已被别人接管的新锁。
 */
export function withFileLock(lockPath, fn, { timeoutMs = 3000, staleMs = 5000 } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const hardCapMs = Math.max(staleMs * 6, 30000);
  const token = `${process.pid.toString(36)}${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
  let fd = null;
  for (;;) {
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        const age = Date.now() - fs.statSync(lockPath).mtimeMs;
        if (age > staleMs) {
          const info = readLockInfo(lockPath);
          const overHardCap = age > hardCapMs;
          // 持有者活着且还没到硬上限：不接管；PID 已死、读不到 PID 但已过硬上限、已过硬上限：清理残留
          const canTakeOver = overHardCap || (info.pid !== null && !isPidAlive(info.pid));
          if (canTakeOver) {
            fs.unlinkSync(lockPath);
            continue;
          }
        }
      } catch {
        // 锁文件刚好被释放，直接重试
      }
      if (Date.now() >= deadline) {
        const err = new Error(`等待状态文件锁超时：${lockPath}`);
        err.code = "LOCK_TIMEOUT";
        throw err;
      }
      sleepSync(15);
    }
  }
  let wrote = false;
  try {
    fs.writeFileSync(fd, `${process.pid}:${token}\n`);
    wrote = true;
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // 文件描述符已关闭
    }
    try {
      // 只有锁文件仍是自己那把锁时才删：已被别的进程接管的新锁不能动。
      // 自己还没来得及写内容（写入失败）时锁文件是空的，那把锁同样属于自己。
      const info = readLockInfo(lockPath);
      if (info.token === token || (!wrote && !info.token && info.pid === null)) fs.unlinkSync(lockPath);
    } catch {
      // 锁文件已被接管或已被清理
    }
  }
}

/** 加锁读取 → 修改 → 原子写回。mutator(status) 的返回值原样透传。 */
export function updateStatus(mutator, opts = {}) {
  return withFileLock(
    paths().statusLock,
    () => {
      const status = readStatus();
      const result = mutator(status);
      writeStatusAtomic(status);
      return result;
    },
    { timeoutMs: opts.timeoutMs ?? 3000 },
  );
}

/** 仍处于 starting/running 的任务记录（不校验进程存活），按 runId 去重。 */
export function activeRuns(status) {
  const tracked = isTable(status.runs) ? status.runs : {};
  const isActive = (run) => isTable(run) && (run.status === "starting" || run.status === "running");
  const runs = Object.values(tracked).filter(isActive);
  // activeRun 是副本：仅当 runs 里没有同一 runId 的记录（旧版数据）时才采用，避免收口后又被旧副本捡回
  const copy = status.activeRun;
  if (isActive(copy) && !Object.hasOwn(tracked, copy.runId)) runs.push(copy);
  return runs;
}

/** 调用方已按工作区筛选；无对话 ID 的终端任务只在有工作区范围时共享。 */
export function belongsToConv(run, wanted, includeManual = true) {
  if (!wanted) return true;
  const id = normalizeConvId(run.convId);
  return id ? id === wanted : includeManual;
}

export function latestFinishedRun(status, matches) {
  let latest = null;
  for (const run of [...Object.values(status.runs), status.lastRun]) {
    if (!run || ["starting", "running"].includes(run.status) || !matches(run)) continue;
    if (!latest || (run.finishedAt || 0) > (latest.finishedAt || 0)) latest = run;
  }
  return latest;
}

/** 用 runs 里仍处于 starting/running 的任务刷新 activeRun（保留最近启动的一个）；不改动 lastRun。 */
export function syncActiveRun(status) {
  const live = activeRuns(status).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  status.activeRun = live[0] || null;
  return status;
}

/**
 * 收口“监督进程已不在”的遗留任务：Kimi 进程与监督进程都不在了，却没人写回退出码。
 * finalize(run) 返回收口后的记录；这里只改内存中的 status，由调用方负责落盘。
 */
export function reconcileStaleRuns(status, finalize) {
  const changed = [];
  for (const run of activeRuns(status)) {
    const kimiAlive = run.pid ? isPidAlive(run.pid) : false;
    const supervisorAlive = run.supervised !== false && isPidAlive(run.supervisorPid);
    if (kimiAlive || supervisorAlive) continue;
    const finished = finalize(run);
    status.runs[run.runId] = finished;
    changed.push(finished);
  }
  if (changed.length) syncActiveRun(status);
  return changed;
}

export const ORPHAN_INTERRUPTED_NOTE = "监督进程已退出，Kimi 也已结束但未能收集退出码；改动摘要为事后补采";

/**
 * 收口遗留任务：Kimi 与监督进程都不在了，却没人写回结果，只能按落盘的 stream 日志补采。
 * 日志里有 session.resume_hint（只在正常结束时输出）且没有错误事件，说明 Kimi 已在独立进程组里自行跑完，按完成处理；
 * 已记录明确错误时按失败处理。其余按实际送达的超时或手动停止信号归类，证据不足时记为 orphaned。
 */
export function finalizeOrphan(run, interruptedNote = ORPHAN_INTERRUPTED_NOTE) {
  const git = gitSnapshot(run.workspace);
  const recovered = readStreamLog(run.logFile);
  // 监督退出后子进程仍会写 stderr。仅在未正常结束、没有已送达的停止信号时用它补证。
  const cliErrorLine = run.cliErrorLine || (!recovered?.completed && !run.timeoutSignaledAt && !run.stopSignaledAt
    ? recoverStderrError(run.stderrFile) : null);
  const failed = Boolean(recovered?.apiError || run.apiError || cliErrorLine);
  const completed = !failed && Boolean(recovered?.completed);
  const timedOut = !completed && !failed && Boolean(run.timeoutSignaledAt);
  const stopped = !completed && !failed && !timedOut && Boolean(run.stopSignaledAt);
  // 日志最后一次写入的时间 ≈ Kimi 真正跑完的时间（监督进程只记录到它自己退出为止）
  const startedAt = run.startedAt || 0;
  let logMtime = 0;
  try {
    logMtime = fs.statSync(run.logFile).mtimeMs;
  } catch {
    // 日志文件不存在或已被清理
  }
  const signalTime = timedOut ? run.timeoutSignaledAt : stopped ? run.stopSignaledAt : 0;
  const finishedAt = signalTime ? Math.max(signalTime, logMtime) : completed && logMtime > startedAt ? logMtime : run.updatedAt || Date.now();
  const durationS = Math.max(0, Math.round((finishedAt - (startedAt || finishedAt)) / 1000));
  return {
    ...run,
    status: completed ? "done" : failed ? "failed" : timedOut ? "timeout" : stopped ? "stopped" : "orphaned",
    finishedAt,
    durationS,
    elapsedS: durationS,
    step: completed ? "已完成（后台跑完）" : failed ? "失败" : timedOut ? "超时中断" : stopped ? "已中断" : "已结束（未监督）",
    active: false,
    note: completed
      ? "监督进程已退出，Kimi 在独立进程组内自行跑完；退出码未能收集，结果与改动摘要为事后补采"
      : failed
        ? "监督进程已退出，Kimi 自行结束并报错；以下信息按日志补采"
        : signalTime ? "停止信号已送达，已确认进程退出，退出码未能收集" : interruptedNote,
    sessionId: run.sessionId || recovered?.sessionId || null,
    cliVersion: recovered?.cliVersion || run.cliVersion || null,
    finalMessage: recovered?.finalMessage || run.finalMessage || "",
    toolCalls: recovered?.toolCalls ?? run.toolCalls ?? 0,
    steps: recovered?.steps?.length ? recovered.steps : run.steps || [],
    logs: recovered?.logs?.length ? recovered.logs : run.logs || [],
    apiError: recovered?.apiError || run.apiError || null,
    cliErrorLine,
    intercepted: Boolean(recovered?.intercepted || run.intercepted),
    interceptions: recovered?.interceptions?.length ? recovered.interceptions : run.interceptions || [],
    exitCode: null,
    git: summarizeRunGit(run.workspace, run.git, git, run.gitFingerprint),
  };
}

/** 超长任务只要仍有执行或监督进程，就不能按遗留任务补采。 */
export function selectOrphanCandidates(status) {
  const candidates = [];
  for (const run of activeRuns(status)) {
    const kimiAlive = run.pid ? isPidAlive(run.pid) : false;
    const supervisorAlive = run.supervised !== false && isPidAlive(run.supervisorPid);
    if (kimiAlive || supervisorAlive) continue;
    candidates.push(run);
  }
  return candidates;
}

/**
 * 收口遗留任务并落盘（run / status / stop 与控制台状态接口共用），返回本次收口的记录。
 * 耗时的日志解析与 Git 快照放在锁外：先无锁读状态挑出候选并算好结果，再用短锁原子合并写回，
 * 写回前二次确认该任务仍处于 starting/running 且期间没被别的进程更新过。
 * lastRun 只在收口的任务确实更新时才替换，避免旧任务顶掉最近一次结果。
 */
export function reconcileRuns() {
  try {
    const snapshot = readStatus();
    const candidates = selectOrphanCandidates(snapshot);
    if (!candidates.length) return [];
    const computed = candidates.map((run) => ({ source: run, finished: appendTaskReport(finalizeOrphan(run)) }));
    return updateStatus((status) => {
      const changed = [];
      for (const { source, finished } of computed) {
        const saved = status.runs[source.runId];
        const tracked = isTable(saved)
          ? saved
          : isTable(status.activeRun) && status.activeRun.runId === source.runId
            ? status.activeRun
            : null;
        if (!tracked) continue;
        if (tracked.status !== "starting" && tracked.status !== "running") continue;
        // 期间被别的进程写过（监督进程还在收口、或已被 stop 收口）：不覆盖
        if ((tracked.updatedAt || 0) !== (source.updatedAt || 0)) continue;
        status.runs[source.runId] = finished;
        if (isValidSessionId(finished.sessionId)) syncRunBinding(status, finished);
        changed.push(finished);
      }
      if (changed.length) {
        syncActiveRun(status);
        const latest = changed.slice().sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0))[0];
        if (!status.lastRun || (status.lastRun.finishedAt || 0) <= (latest.finishedAt || 0)) status.lastRun = latest;
      }
      return changed;
    });
  } catch {
    return [];
  }
}

export function pruneRuns(status, max = MAX_TRACKED_RUNS) {
  const entries = Object.entries(status.runs).filter(([, run]) => run);
  if (entries.length <= max) return status;
  const rank = (run) => (run.status === "starting" || run.status === "running" ? Infinity : run.finishedAt || run.updatedAt || 0);
  entries.sort((a, b) => rank(b[1]) - rank(a[1]));
  status.runs = Object.fromEntries(entries.slice(0, max));
  return status;
}

/** 按工作区记住上次使用的模型、权限与思考档位；新项目回退 kimi-code/k3.1-pro + auto。 */
export function getWorkspaceDefault(status, workspace, config = null) {
  const remembered = status.workspaceDefaults?.[workspaceKey(workspace)];
  const model = remembered && config && !findModel(config, remembered.model) ? null : remembered?.model;
  const alias = model || DEFAULT_MODEL;
  return {
    model: alias,
    permissionMode: PERMISSION_MODES.includes(remembered?.permissionMode) ? remembered.permissionMode : DEFAULT_PERMISSION,
    effort: resolveEffort(remembered?.effort, config ? findModel(config, alias) : null),
    remembered: Boolean(remembered),
  };
}

/**
 * effort 缺省（undefined）时保留原值；显式传 null / "" / 非法值时清除该字段。
 */
export function setWorkspaceDefault(status, workspace, { model, permissionMode, effort } = {}) {
  const key = workspaceKey(workspace);
  const previous = isTable(status.workspaceDefaults[key]) ? status.workspaceDefaults[key] : {};
  const next = { ...previous };
  if (model) next.model = model;
  if (PERMISSION_MODES.includes(permissionMode)) next.permissionMode = permissionMode;
  if (effort !== undefined) {
    const value = normalizeEffort(effort);
    if (value) next.effort = value;
    else delete next.effort;
  }
  next.updatedAt = Date.now();
  status.workspaceDefaults[key] = next;
  return next;
}

export function getConversation(status, convId) {
  const key = normalizeConvId(convId);
  const record = key && status.conversations?.[key];
  return isTable(record) ? record : null;
}

/** 写入对话绑定：binding 里显式 undefined 的键不覆盖旧值；effort 缺省保留、null/"" 清除。 */
export function setConversation(status, convId, binding = {}) {
  const key = normalizeConvId(convId);
  if (!key) throw new Error("缺少对话 ID（convId）");
  const now = Date.now();
  const previous = getConversation(status, key);
  const patch = {};
  for (const [name, value] of Object.entries(binding || {})) {
    if (value !== undefined) patch[name] = value;
  }
  const next = { ...previous, ...patch };
  if (Object.hasOwn(patch, "effort")) {
    const value = normalizeEffort(patch.effort);
    if (value) next.effort = value;
    else delete next.effort;
  }
  next.convId = key;
  next.revision = randomUUID();
  next.boundAt = previous?.boundAt || now;
  next.updatedAt = now;
  status.conversations[key] = next;
  return next;
}

/** 正常收口和后台补采共用。只写回本轮登记的绑定，未绑定或缺少修订号的旧记录不推断归属。 */
export function syncRunBinding(status, run) {
  if (!run.bindingRevision) return;
  const saved = getConversation(status, run.convId);
  if (saved?.revision !== run.bindingRevision || !isValidSessionId(run.sessionId)) return;
  const synced = setConversation(status, run.convId, {
    route: run.route,
    workspace: run.workspace, projectName: run.projectName, model: run.model,
    permissionMode: run.permissionMode, effort: run.effort || null,
    sessionId: run.sessionId || null, sessionTitle: run.sessionId === saved.sessionId ? saved.sessionTitle : null,
  });
  run.finishedRevision = synced.revision;
}

export function clearConversation(status, convId) {
  const key = normalizeConvId(convId);
  if (key && status.conversations && Object.hasOwn(status.conversations, key)) delete status.conversations[key];
  return status;
}

/** 清理超过 200 个对话绑定，按 updatedAt 淘汰最久未用的。 */
export function pruneConversations(status, max = 200) {
  const entries = Object.entries(status.conversations).sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
  if (entries.length > max) status.conversations = Object.fromEntries(entries.slice(0, max));
  return status;
}

// ---------------------------------------------------------------------------
// 进程与锁文件（同工作区并发检测）
// ---------------------------------------------------------------------------

export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

const psArgs = ["-axo", "pid=,ppid=,pgid=,command="];
const psOptions = { encoding: "utf8", timeout: 8000, maxBuffer: 32 * 1024 * 1024 };

function parseProcesses(stdout) {
  const out = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (!match) continue;
    out.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), command: match[4] });
  }
  return out;
}

export function listProcesses() {
  const result = spawnSync("ps", psArgs, psOptions);
  return result.status === 0 && !result.error ? parseProcesses(result.stdout) : [];
}

export function listProcessesAsync(timeout = psOptions.timeout) {
  return new Promise((resolve) => {
    execFile("ps", psArgs, { ...psOptions, timeout }, (error, stdout) => resolve(error ? [] : parseProcesses(stdout)));
  });
}

/**
 * 是否为 Kimi CLI 进程。
 * Bun 打包的 kimi 启动后会把 ps 里的命令行改写成纯标题 kimi-code（看不到路径与参数）；
 * 按路径调用时则保留完整路径，此时要求它与解析到的 kimi 可执行文件是同一个文件。
 * 注意不能按小写后的 basename 宽松匹配：桌面版 "/Applications/Kimi Code.app/…" 按空格切分后
 * 首段是 "/Applications/Kimi"，会被误判。
 */
export function isKimiCliCommand(command) {
  const first = String(command || "").trim().split(/\s+/)[0] || "";
  const extra = path.basename(str(process.env.KIMI_BIN));
  const names = extra ? ["kimi", "kimi-code", extra] : ["kimi", "kimi-code"];
  if (!first.includes("/")) return names.includes(first);
  if (!names.includes(path.basename(first))) return false;
  try {
    return fs.realpathSync(first) === fs.realpathSync(kimiBin());
  } catch {
    return false;
  }
}

export function hasLsof() {
  const res = spawnSync("lsof", ["-v"], { encoding: "utf8", timeout: 4000 });
  return !res.error && /lsof version/i.test(res.stdout || res.stderr || "");
}

/** 批量取进程 cwd：lsof -Fpn 输出 p<pid> 与 n<path> 交替行。 */
export function cwdOfPids(pids) {
  const map = new Map();
  if (!pids.length) return map;
  const res = spawnSync("lsof", ["-a", "-d", "cwd", "-Fpn", "-p", pids.join(",")], { encoding: "utf8", timeout: 8000, maxBuffer: 16 * 1024 * 1024 });
  // lsof 在任一 pid 查不到 cwd 时返回 1，但其余结果仍会输出，所以不看退出码
  let current = null;
  for (const line of (res.stdout || "").split("\n")) {
    if (line.startsWith("p")) current = Number(line.slice(1));
    else if (line.startsWith("n") && current !== null) map.set(current, line.slice(1));
  }
  return map;
}

/** ~/.kimi-code/locks/sessions/<sessionId>.lock：{"pid":<主进程PID>,...}。锁会残留，必须校验 PID 存活。 */
export function readSessionLocks() {
  const dir = paths().sessionLocksDir;
  let entries = [];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const locks = [];
  for (const name of entries) {
    if (!name.endsWith(".lock")) continue;
    const raw = readJsonSafe(path.join(dir, name));
    const pid = toInt(raw?.pid);
    if (!pid) continue;
    locks.push({
      sessionId: name.slice(0, -".lock".length),
      pid,
      startedAt: toInt(raw.startedAt),
      clientIdentity: str(raw.clientIdentity),
    });
  }
  return locks;
}

/**
 * 同工作区并发检测（三路信号，任一命中即拦截）：
 *   1. 状态文件里仍存活的派活（含上一个 run-kimi.mjs 启动的 Kimi）；
 *   2. 系统进程扫描：Kimi CLI 主进程 + lsof 取 cwd（锁文件会闪烁，单靠锁不可靠）；
 *   3. 会话锁文件：按记录的 PID 找到会话所属工作目录（覆盖桌面端等其他宿主打开的会话）。
 */
export function detectWorkspaceConflicts(workspace, opts = {}) {
  const { ignorePids = [], status = null, checkProcesses = true, checkLocks = true } = opts;
  const ignore = new Set(ignorePids.map(Number));
  const conflicts = [];
  const notes = [];
  const matchedPids = new Set();

  const add = (conflict) => {
    conflicts.push(conflict);
    if (conflict.pid) matchedPids.add(conflict.pid);
  };

  for (const run of activeRuns(status || readStatus())) {
    const pid = Number(run.pid);
    if (!pid || ignore.has(pid) || matchedPids.has(pid) || !isPidAlive(pid)) continue;
    if (isSameWorkspace(workspace, run.workspace)) {
      add({ kind: "activeRun", pid, pgid: Number(run.pgid) || pid, workspace: run.workspace, runId: run.runId, sessionId: run.sessionId || null, startedAt: run.startedAt || null });
    }
  }

  if (checkProcesses) {
    const procs = listProcesses().filter((proc) => isKimiCliCommand(proc.command));
    const kimiPids = new Set(procs.map((proc) => proc.pid));
    // 排除 Kimi 自己拉起的同名子进程（MCP server 等，cwd 在插件目录）
    const mains = procs.filter((proc) => !kimiPids.has(proc.ppid) && !ignore.has(proc.pid) && !matchedPids.has(proc.pid));
    const lsofReady = mains.length > 0 && hasLsof();
    if (mains.length && !lsofReady) notes.push("未找到 lsof，已跳过进程 cwd 扫描（仅状态文件与锁文件检测）");
    const cwds = lsofReady ? cwdOfPids(mains.map((proc) => proc.pid)) : new Map();
    for (const proc of mains) {
      const cwd = cwds.get(proc.pid);
      if (!cwd || !isSameWorkspace(workspace, cwd)) continue;
      add({ kind: "process", pid: proc.pid, pgid: proc.pgid, workspace: cwd });
    }
  }

  if (checkLocks) {
    for (const lock of readSessionLocks()) {
      if (ignore.has(lock.pid) || matchedPids.has(lock.pid) || !isPidAlive(lock.pid)) continue;
      const sessionDir = findSessionDir(lock.sessionId);
      const workDir = sessionDir ? str(readJsonSafe(path.join(sessionDir, "state.json"))?.workDir) : "";
      if (!workDir || !isSameWorkspace(workspace, workDir)) continue;
      add({ kind: "lock", pid: lock.pid, workspace: workDir, sessionId: lock.sessionId, startedAt: lock.startedAt || null });
    }
  }

  return { ok: conflicts.length === 0, workspace: normalizeWorkspace(workspace), conflicts, notes };
}

// ---------------------------------------------------------------------------
// Kimi CLI 能力探测
// ---------------------------------------------------------------------------

export const PROBE_MODEL = "__kimi_collaborator_probe__";

export function cliMetadataDir() {
  const home = kimiHome();
  return fs.existsSync(home) ? home : os.homedir();
}

/**
 * 实测 `-p` 非交互模式是否接受 --yolo / --auto。
 * CLI 2.9.0 在参数校验阶段就以 "Cannot combine --prompt with --yolo." 退出（退出码 1，不会创建会话）；
 * 探测用一个不存在的模型名，即使未来版本放开了限制也只会在模型解析处失败，不会真正调用模型。
 */
export function probeCliCapabilities(opts = {}) {
  const bin = kimiBin();
  const cwd = cliMetadataDir();
  const version = str(spawnSync(bin, ["--version"], { cwd, encoding: "utf8", timeout: 10000 }).stdout).trim();
  const help = str(spawnSync(bin, ["--help"], { cwd, encoding: "utf8", timeout: opts.timeoutMs ?? 5000 }).stdout);
  let effortFlag = null;
  for (const flag of ["--thinking-effort", "--reasoning-effort", "--effort"]) {
    if (!new RegExp("(?:^|\\s)" + flag + "\\s+[<\\[]", "m").test(help)) continue;
    const trial = spawnSync(bin, ["-p", "capability probe", "-m", PROBE_MODEL, flag, "high", "--output-format", "stream-json"], {
      cwd, encoding: "utf8", timeout: opts.timeoutMs ?? 5000,
    });
    // 只有实际通过非交互参数校验、进入模型解析才采用该选项。
    if (!trial.error && trial.status !== 0 && str(trial.stderr).includes(PROBE_MODEL) &&
        !/unknown option|unrecognized|cannot combine|invalid argument/i.test(trial.stderr)) { effortFlag = flag; break; }
  }
  const res = spawnSync(bin, ["-p", "kimi-collaborator capability probe", "--yolo", "-m", PROBE_MODEL, "--output-format", "stream-json"], {
    cwd,
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 20000,
  });
  const stderr = str(res.stderr);
  let promptAcceptsPermissionFlags = false;
  let note;
  if (res.error) {
    note = `探测命令执行失败：${res.error.message}`;
  } else if (/Cannot combine --prompt with --(yolo|auto)/.test(stderr)) {
    note = "kimi -p 非交互模式不接受 --yolo/--auto，且会把权限强制切到 auto（Never Ask）";
  } else if (res.status !== 0 && stderr.includes(PROBE_MODEL)) {
    promptAcceptsPermissionFlags = true;
    note = "kimi -p 非交互模式接受 --yolo/--auto";
  } else {
    note = "探测结果不明确，按不支持处理";
  }
  const canProbeEffort = help.includes("--output-format") && help.includes("--prompt");
  return { kimiVersion: version || null, kimiBin: bin, effortFlag, canProbeEffort, promptAcceptsPermissionFlags, note, probedAt: Date.now() };
}

/** kimi 可执行文件的“路径 + 大小 + 修改时间”签名：CLI 升级后签名变化，能力缓存自动失效。 */
export function kimiBinSignature() {
  const bin = kimiBin();
  try {
    const stat = fs.statSync(bin);
    return `${bin}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return bin;
  }
}

/** 读取缓存的能力探测结果；缓存缺失或 kimi 可执行文件签名变化时重新探测。save=true 时把结果写回状态文件。 */
export function getCliCapabilities(opts = {}) {
  const status = opts.status || readStatus();
  const signature = kimiBinSignature();
  const cached = status.cliCapabilities;
  if (!opts.force && cached && cached.binSignature === signature && typeof cached.promptAcceptsPermissionFlags === "boolean") return cached;
  const result = { ...probeCliCapabilities(opts), binSignature: signature };
  if (opts.save) {
    updateStatus((current) => {
      current.cliCapabilities = result;
      return result;
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Git
// ---------------------------------------------------------------------------

export function gitCapture(cwd, args, timeoutMs = 15000) {
  // 输出会被解析或作为补丁交给面板。保留合法文件名，不靠事后删除 ANSI 字符修正路径。
  const res = spawnSync("git", [
    "--no-optional-locks", "-c", "core.quotepath=false", "-c", "color.status=never", "-c", "color.diff=never", ...args,
  ], { cwd, encoding: "utf8", timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 });
  if (res.error || res.status !== 0) return null;
  return (res.stdout || "").replace(/\n$/, "");
}

/**
 * 工作区的 Git 快照：isRepo / branch / head / status(--short) / diffStat(--stat)。
 * status 与 diffStat 用 `-- .` 限定在工作区目录内：工作区是大仓库的子目录时，不把仓库其它部分的文件列进来。
 * diffStat 以 HEAD 为基准，已暂存与未暂存的改动都算在内；仓库还没有任何提交（没有 HEAD）时只统计已暂存改动。
 */
export function gitSnapshot(workspace, { withDiffStat = true } = {}) {
  const dir = normalizeWorkspace(workspace);
  const isRepo = gitCapture(dir, ["rev-parse", "--is-inside-work-tree"]) === "true";
  if (!isRepo) return { isRepo: false, branch: null, head: null, status: "", diffStat: "" };
  const head = gitCapture(dir, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  return {
    isRepo: true,
    branch: gitCapture(dir, ["rev-parse", "--abbrev-ref", "HEAD"]),
    head,
    status: gitCapture(dir, ["-c", "status.relativePaths=true", "status", "--short", "--no-branch", "--no-show-stash", "--untracked-files=all", "--", "."]) || "",
    diffStat: withDiffStat ? gitCapture(dir, ["diff", "--relative", "--stat", ...(head ? ["HEAD"] : ["--cached"]), "--", "."]) || "" : "",
  };
}

// core.quotepath=false 仍会给含空格或控制字符的路径加引号并使用 C 风格转义。
function gitPath(raw) {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const escapes = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" };
  return raw.slice(1, -1).replace(/\\([0-7]{3}|.)/g, (_, ch) =>
    ch.length === 3 ? String.fromCharCode(parseInt(ch, 8)) : escapes[ch] ?? ch);
}

/** 只对 R/C 状态拆分新旧路径，普通文件名也可能包含箭头。 */
export function parseGitStatus(statusText) {
  const out = [];
  for (const line of String(statusText || "").split("\n")) {
    if (!line.trim()) continue;
    const code = line.slice(0, 2);
    const raw = line.slice(3);
    const renamed = /[RC]/.test(code) && /^("(?:\\.|[^"\\])*"|[^"]+?) -> (.+)$/.exec(raw);
    out.push(renamed ? { code, path: gitPath(renamed[2]), oldPath: gitPath(renamed[1]) } : { code, path: gitPath(raw) });
  }
  return out;
}

/** 记录基线里已处于改动状态文件的 mtime/size，便于事后识别“本来就脏、这次又被改过”的文件。 */
export function fingerprintDirtyFiles(workspace, statusText) {
  const dir = normalizeWorkspace(workspace);
  const map = {};
  for (const { path: filePath } of parseGitStatus(statusText)) {
    map[filePath] = fileFingerprint(dir, filePath);
  }
  return map;
}

/**
 * 计算本次派活改动的文件：状态行相对基线新增/变化的文件，加上基线已脏但指纹变化的文件。
 * 返回 [{ path, change: "added"|"modified"|"deleted"|"dirty-before"|"reverted" }]。
 */
export function diffChangedFiles(workspace, beforeStatus, afterStatus, fingerprint) {
  const dir = normalizeWorkspace(workspace);
  const before = new Map(parseGitStatus(beforeStatus).map((entry) => [entry.path, entry.code]));
  const after = new Map(parseGitStatus(afterStatus).map((entry) => [entry.path, entry.code]));
  const changed = [];
  for (const [filePath, code] of after) {
    if (!before.has(filePath)) {
      const kind = code.includes("D") ? "deleted" : code.includes("?") ? "added" : "modified";
      changed.push({ path: filePath, change: kind });
    } else if (before.get(filePath) !== code) {
      changed.push({ path: filePath, change: "modified" });
    } else if (fingerprint && fingerprint[filePath] && fingerprint[filePath] !== "missing" && fingerprint[filePath] !== fileFingerprint(dir, filePath)) {
      changed.push({ path: filePath, change: "dirty-before" });
    }
  }
  for (const filePath of before.keys()) {
    if (!after.has(filePath)) changed.push({ path: filePath, change: "reverted" });
  }
  return changed;
}

/**
 * 保留工作区状态，同时把任务期间 HEAD 的净改动合并进文件清单；
 * 当前工作区的未提交 diff 仍由快照字段表示。
 */
export function summarizeRunGit(workspace, baseline, after, fingerprint) {
  const statusBefore = baseline?.statusBefore ?? baseline?.status ?? "";
  const headBefore = baseline?.headBefore !== undefined ? baseline.headBefore : baseline?.head;
  const changed = new Set(diffChangedFiles(workspace, statusBefore, after.status, fingerprint).map(({ path }) => path));
  const isCommit = (value) => typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
  if (after.isRepo && isCommit(after.head) && after.head !== headBefore) {
    const dir = normalizeWorkspace(workspace);
    const args = headBefore === null
      ? ["ls-tree", "-r", "--name-only", "-z", after.head, "--", "."]
      : isCommit(headBefore)
        ? ["diff", "--relative", "--no-renames", "--name-only", "-z", headBefore, after.head, "--", "."]
        : null;
    // 老记录可能没有起始 HEAD；无法比较时保留原有的工作区统计。
    if (args) {
      const names = gitCapture(dir, args, 3000) || "";
      for (const name of names.split("\0")) if (name) changed.add(name);
    }
  }
  return { ...after, headBefore, statusBefore, changedFiles: [...changed] };
}

function fileFingerprint(dir, filePath) {
  try {
    const stat = fs.statSync(path.join(dir, filePath));
    return [stat.mtimeMs, stat.ctimeMs, stat.size, stat.ino].join(":");
  } catch {
    return "missing";
  }
}

export function hashKey(text) {
  return createHash("sha1").update(String(text)).digest("hex").slice(0, 16);
}

// ---------------------------------------------------------------------------
// 只读诊断 CLI
// ---------------------------------------------------------------------------

function usage() {
  process.stderr.write(
    [
      "用法：node kimi-lib.mjs <子命令> [参数]",
      "  models                                   列出 config.toml 中的模型（云端/本地）",
      "  sessions [--limit N] [--cwd DIR] [--archived]   列出历史会话（按更新时间倒序）",
      "  status                                   打印状态文件（JSON）",
      "  capabilities [--force] [--save]          探测 kimi -p 是否接受 --yolo/--auto（JSON）",
      "  check <workspace>                        检测同工作区并发 Kimi 进程",
      "  session-model <sessionId>                查看会话历史上使用的模型（JSON）",
      "  turns <sessionId> [--turns N]            查看会话最近几轮问答（JSON）",
      "  models / sessions / check 加 --json 输出 JSON",
      "",
    ].join("\n"),
  );
}

function parseArgs(argv, valueFlags = []) {
  const options = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (valueFlags.includes(arg)) {
      options[arg] = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--")) options[arg] = true;
    else positionals.push(arg);
  }
  return { options, positionals };
}

function printJson(data) {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

function needSession(positional) {
  if (!positional) {
    usage();
    return null;
  }
  const sessionDir = findSessionDir(positional);
  if (!sessionDir) {
    process.stderr.write(`错误：找不到会话 ${positional}\n`);
  }
  return sessionDir;
}

function main(argv) {
  const [command, ...rest] = argv;
  const { options, positionals } = parseArgs(rest, ["--limit", "--cwd", "--turns"]);

  switch (command) {
    case "models": {
      const config = parseKimiConfig();
      if (options["--json"]) printJson(config);
      else {
        for (const m of config.models) {
          process.stdout.write(`${m.alias} (${m.displayName}) [${m.kind === "local" ? "本地" : "云端"}]${m.maxContextSize ? ` ctx=${formatContextSize(m.maxContextSize)}` : ""}\n`);
        }
        process.stdout.write(`共 ${config.modelCount} 个模型（云端 ${config.cloudCount} / 本地 ${config.localCount}）；config 默认模型：${config.defaultModel || "未设置"}\n`);
        for (const warning of config.warnings) process.stderr.write(`警告：${warning}\n`);
      }
      return 0;
    }
    case "sessions": {
      const result = listKimiSessions({
        limit: toInt(options["--limit"]) ?? 20,
        cwd: options["--cwd"] || null,
        includeArchived: Boolean(options["--archived"]),
      });
      if (options["--json"]) printJson(result);
      else {
        for (const s of result.sessions) {
          const time = s.updatedAt ? new Date(s.updatedAt).toISOString().slice(5, 16).replace("T", " ") : "-";
          process.stdout.write(`${s.id} | ${time} | ${s.workDir || "-"} | ${oneLine(s.title || s.lastPrompt, 60)}\n`);
        }
        process.stdout.write(`来源：${result.source}${result.cliError ? `（CLI 不可用：${result.cliError}）` : ""}\n`);
      }
      return 0;
    }
    case "status":
      printJson(readStatus());
      return 0;
    case "capabilities":
      printJson(getCliCapabilities({ force: Boolean(options["--force"]), save: Boolean(options["--save"]) }));
      return 0;
    case "check": {
      if (!positionals[0]) {
        usage();
        return 2;
      }
      const result = detectWorkspaceConflicts(positionals[0], { ignorePids: [process.pid] });
      if (options["--json"]) printJson(result);
      else if (result.ok) process.stdout.write(`无并发：${result.workspace}\n`);
      else {
        process.stdout.write(`发现 ${result.conflicts.length} 个同工作区 Kimi 进程：\n`);
        for (const c of result.conflicts) process.stdout.write(`  - [${c.kind}] pid=${c.pid} ${c.workspace}\n`);
      }
      for (const note of result.notes) process.stderr.write(`提示：${note}\n`);
      return result.ok ? 0 : 3;
    }
    case "session-model": {
      const sessionDir = needSession(positionals[0]);
      if (!sessionDir) return 2;
      printJson(resolveSessionModel(sessionDir, parseKimiConfig()));
      return 0;
    }
    case "turns": {
      const sessionDir = needSession(positionals[0]);
      if (!sessionDir) return 2;
      printJson(readWireTurns(sessionDir, { maxTurns: toInt(options["--turns"]) ?? 4 }));
      return 0;
    }
    default:
      usage();
      return command ? 2 : 0;
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`错误：${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
