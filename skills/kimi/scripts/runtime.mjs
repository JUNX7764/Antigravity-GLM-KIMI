import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";

export const DEFAULT_MODEL = "kimi-code/k3.1-pro";
export const DEFAULT_PERMISSION = "auto";
export const PERMISSION_MODES = Object.freeze(["yolo", "auto"]);
export const STATUS_SCHEMA_VERSION = 1;
export const MAX_TRACKED_RUNS = 30;
export const KIMI_HOME_LINKS = Object.freeze([
  "sessions", "locks", "logs", "session_index.jsonl",
  "skills", "agents", "plugins", "credentials",
  "mcp.json", "hooks", "device_id", "region", "AGENTS.md", "rules",
]);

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

// User records must remain recoverable if the system trash command is missing or fails.
export function moveToTrash(targets, timeout = 4000) {
  const list = (Array.isArray(targets) ? targets : [targets]).filter(target => typeof target === "string" && target);
  if (!list.length) return true;
  const result = spawnSync("trash", list, { stdio: "ignore", timeout });
  return result.status === 0 && list.every(file => !fs.existsSync(file));
}

// Kept for the disposable, private CLI probe and session configuration only.
export function trashOrRemove(targets, timeout = 4000) {
  const list = (Array.isArray(targets) ? targets : [targets]).filter(target => typeof target === "string" && target);
  if (moveToTrash(list, timeout)) return true;
  try {
    for (const target of list) fs.rmSync(target, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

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

export function toInt(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = typeof value === "number" ? value : Number(String(value).replace(/_/g, ""));
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

export function toStringArray(value) {
  if (Array.isArray(value)) return value.map((v) => String(v));
  if (typeof value === "string" && value.trim()) return value.split(",").map((v) => v.trim()).filter(Boolean);
  return [];
}

/** 依次取第一个存在且非空的键（兼容 snake_case 与 camelCase 两种写法）。 */
export function pick(obj, ...keys) {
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

export function cliMetadataDir() {
  const home = kimiHome();
  return fs.existsSync(home) ? home : os.homedir();
}
