#!/usr/bin/env node
/**
 * kimi-collaborator 就地一键升级（零 npm 依赖）。
 *
 * 既导出可测试函数，也能作为独立 CLI 进程运行——server.mjs 用 detached + stdio:ignore 拉起它，
 * 侧车重启不会打断正在进行的升级。
 *
 *   runUpdate({ targetVersion, downloadUrl, sha256Url })   执行一次完整升级，返回最终状态
 *   readUpdateStatus / patchUpdateStatus / collapseStaleStatus   状态文件读写与异常收口
 *   isAllowedUpdateUrl(url)                                下载地址白名单校验
 *
 * 状态文件（状态目录 antigravity-kimi-update-status.json，原子写入）：
 *   status: idle|running|done|failed   stage: preparing|downloading|verifying|installing|done|failed
 *   另有 message / fromVersion / targetVersion / pid / startedAt / updatedAt / finishedAt / error / logFile
 *
 * 安全校验与回滚：
 *   1. 防并发：已有存活升级进程时拒绝重复启动
 *   2. 目标版本必须严格高于当前 plugin.json 版本
 *   3. 下载及跳转仅允许 GitHub 和相应资产域名，
 *      或显式配置的 KIMI_UPDATE_ARCHIVE_BASE / KIMI_UPDATE_API_BASE 同源地址（离线测试用）
 *   4. 有 sha256Url 时强制校验，不匹配立即中止
 *   5. 解压后校验 plugin.json 的 name === kimi-collaborator 且 version 与目标版本一致
 *   6. agy plugin validate --strict 通过后，在派活锁内复核任务并登记安装；安装失败自动回滚旧插件
 *
 * 环境变量：KIMI_PLUGIN_INSTALL_DIR（已安装目录）、KIMI_UPDATE_AGY_BIN（agy 可执行文件）、
 *          KIMI_COLLABORATOR_STATE_HOME（状态与日志目录）
 *
 * 直接执行：node update-plugin.mjs --target 0.2.0 --url <tar.gz> [--sha256 <校验文件>]
 *          不带参数时自己查一次最新版本再升级
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { prepareInstall, verifyInstalled } from "../../../scripts/prepare-install.mjs";
import { fileURLToPath } from "node:url";
import { activeRuns, activeOperations, isPidAlive, isTable, paths, readJsonSafe, readStatus, str, withFileLock } from "./kimi-lib.mjs";
import { checkForUpdate, clearUpdateCache, isVersionNewer, parseSemver, pluginRoot, readPluginManifest, updateConfig } from "./update-check.mjs";

export const PLUGIN_NAME = "kimi-collaborator";
export const STATUS_FILE_NAME = "antigravity-kimi-update-status.json";
export const LOG_DIR_NAME = "antigravity-kimi-update-logs";
export const DEFAULT_INSTALL_DIR = path.join(os.homedir(), ".gemini", "config", "plugins", PLUGIN_NAME);
const ALLOWED_HOSTS = new Set(["github.com", "codeload.github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"]);
const DOWNLOAD_TIMEOUT_MS = 120 * 1000;
const COMMAND_TIMEOUT_MS = 120 * 1000;

// ---------------------------------------------------------------------------
// 状态文件
// ---------------------------------------------------------------------------

export function updateStatusFile(stateHome = paths().stateHome) {
  return path.join(stateHome, STATUS_FILE_NAME);
}

export function emptyUpdateState() {
  return {
    status: "idle",
    stage: "idle",
    message: "",
    fromVersion: "",
    targetVersion: "",
    pid: null,
    startedAt: null,
    updatedAt: null,
    finishedAt: null,
    error: "",
    logFile: "",
  };
}

export function readUpdateStatus(stateHome = paths().stateHome) {
  const raw = readJsonSafe(updateStatusFile(stateHome));
  const state = emptyUpdateState();
  if (!isTable(raw)) return state;
  for (const key of Object.keys(state)) {
    if (raw[key] === undefined || raw[key] === null) continue;
    state[key] = raw[key];
  }
  state.status = str(state.status).trim() || "idle";
  state.stage = str(state.stage).trim() || "idle";
  state.pid = Number.isInteger(Number(raw.pid)) && Number(raw.pid) > 0 ? Number(raw.pid) : null;
  return state;
}

/** 原子写入完整状态（tmp + rename，仅本人可读写）。 */
export function writeUpdateStatus(state, stateHome = paths().stateHome) {
  const file = updateStatusFile(stateHome);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const next = { ...emptyUpdateState(), ...state, updatedAt: Date.now() };
  const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, file);
  return next;
}

/** 读 → 合并 → 原子写回。 */
export function patchUpdateStatus(patch, stateHome = paths().stateHome) {
  return writeUpdateStatus({ ...readUpdateStatus(stateHome), ...patch }, stateHome);
}

export function isUpdateRunning(state = readUpdateStatus()) {
  return state.status === "running" && Number.isInteger(state.pid) && state.pid > 0 && isPidAlive(state.pid);
}

/**
 * 记录的升级进程已经不在了却还挂着 running：收口成 failed 并落盘。
 * 状态不是 running、或进程仍存活时原样返回。
 */
export function collapseStaleStatus(stateHome = paths().stateHome) {
  const state = readUpdateStatus(stateHome);
  if (state.status !== "running" || isUpdateRunning(state)) return state;
  // 观察到旧进程退出后，可能已经有另一个面板启动新进程。复核后再写，避免撤掉新安装的互斥标记。
  return withFileLock(updateStatusFile(stateHome) + ".lock", () => {
    const current = readUpdateStatus(stateHome);
    if (current.status !== "running" || isUpdateRunning(current)) return current;
    return writeUpdateStatus({
      ...current,
      status: "failed",
      stage: "failed",
      message: "升级进程已异常退出",
      error: current.error || "升级进程已异常退出，未能完成升级",
      finishedAt: Date.now(),
    }, stateHome);
  });
}

// ---------------------------------------------------------------------------
// 校验
// ---------------------------------------------------------------------------

function originOf(value) {
  try {
    return new URL(str(value).trim()).origin;
  } catch {
    return "";
  }
}

/**
 * 下载地址白名单：默认只放行 GitHub 官方下载域名（https），
 * 另外放行显式配置的 API / 归档基址同源地址（本地 mock 测试用，可能是 http）。
 */
export function isAllowedUpdateUrl(url, env = process.env) {
  let parsed;
  try {
    parsed = new URL(str(url).trim());
  } catch {
    return false;
  }
  if (!parsed.hostname || parsed.username || parsed.password || !['http:', 'https:'].includes(parsed.protocol)) return false;
  const cfg = updateConfig(env);
  const configured = new Set([originOf(cfg.apiBase), originOf(cfg.archiveBase)].filter(Boolean));
  if (configured.has(parsed.origin)) return true;
  if (parsed.protocol !== "https:" || parsed.port) return false;
  return ALLOWED_HOSTS.has(parsed.hostname.toLowerCase());
}

function parseChecksum(text) {
  const match = /([0-9a-fA-F]{64})/.exec(str(text));
  return match ? match[1].toLowerCase() : "";
}

function sha256File(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** 解压目录里找到含 plugin.json 的那一层（GitHub 归档会多包一层 仓库名-tag/）。 */
export function findPluginDir(dir, depth = 0) {
  if (depth > 4 || !fs.existsSync(dir)) return null;
  if (fs.existsSync(path.join(dir, "plugin.json"))) return dir;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const found = findPluginDir(path.join(dir, entry.name), depth + 1);
    if (found) return found;
  }
  return null;
}

function normalizeVersion(value) {
  return parseSemver(value)?.version || "";
}

// ---------------------------------------------------------------------------
// 升级主流程
// ---------------------------------------------------------------------------

function createLogger(logFile) {
  const write = (text) => {
    const line = `[${new Date().toISOString()}] ${text}`;
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.appendFileSync(logFile, `${line}\n`);
    } catch {
      // 日志写不进去不影响升级本身
    }
  };
  return { write };
}

function runCommand(bin, args, { cwd, log, env }) {
  // 显式传入的环境变量优先，其余沿用当前进程（PATH 等不能丢）
  const childEnv = { ...process.env, ...(env || {}) };
  const result = spawnSync(bin, args, { encoding: "utf8", timeout: COMMAND_TIMEOUT_MS, cwd, env: childEnv, maxBuffer: 16 * 1024 * 1024 });
  const output = [result.stdout, result.stderr].map((text) => str(text).trim()).filter(Boolean).join("\n");
  log.write(`$ ${bin} ${args.join(" ")} → ${result.error ? `执行失败：${result.error.message}` : `退出码 ${result.status}`}`);
  if (output) log.write(output);
  if (result.error) throw new Error(`${args.join(" ")} 执行失败：${result.error.message}`);
  if (result.status !== 0) throw new Error(`${args.join(" ")} 退出码 ${result.status}${output ? `：${output.split("\n").slice(-1)[0]}` : ""}`);
  return output;
}

async function download(url, file, { fetchImpl, env, timeoutMs = DOWNLOAD_TIMEOUT_MS }) {
  if (typeof fetchImpl !== "function") throw new Error("当前运行环境不支持 fetch");
  const signal = AbortSignal.timeout(timeoutMs);
  for (let redirects = 0; redirects <= 5; redirects++) {
    const response = await fetchImpl(url, { signal, redirect: 'manual' });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location) throw Error('下载跳转缺少目标地址');
      url = new URL(location, url).href;
      if (!isAllowedUpdateUrl(url, env)) throw Error('下载跳转地址不在允许的域名白名单内');
      continue;
    }
    if (!response.ok) throw new Error(`下载失败：HTTP ${response.status}`);
    fs.writeFileSync(file, Buffer.from(await response.arrayBuffer()));
    return;
  }
  throw Error('下载跳转次数过多');
}

function installIdentity(dir) {
  const stat = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!stat) return '';
  const manifest = path.join(dir, 'plugin.json');
  if (!stat.isDirectory() || !fs.lstatSync(manifest, { throwIfNoEntry: false })?.isFile() ||
      readJsonSafe(manifest)?.name !== PLUGIN_NAME)
    throw Error('无法确认目标安装目录属于当前插件，已保留原文件');
  return [stat.dev, stat.ino, stat.ctimeNs, sha256File(manifest)].join(':');
}

function assertTasksIdle(file) {
  let status;
  try {
    status = readStatus(file);
  } catch {
    throw new Error(`无法确认当前 Kimi 任务状态，请检查 ${file} 后重试`);
  }
  if (activeRuns(status).length || activeOperations(status).length)
    throw new Error("当前有 Kimi 任务正在运行或协作成果正在处理，请等待完成后再升级");
}

/**
 * 执行一次完整升级。
 * options: { targetVersion, downloadUrl, sha256Url, env, stateHome, fetchImpl, pluginRoot }
 * 返回最终写入的状态对象；已有存活升级进程时返回 { ...state, refused: true }（不覆盖别人的状态文件）。
 */
export async function runUpdate(options = {}) {
  const env = options.env || process.env;
  const stateHome = options.stateHome || str(env.KIMI_COLLABORATOR_STATE_HOME).trim() || paths().stateHome;
  const taskStatus = path.join(stateHome, path.basename(paths().status));
  const taskLock = path.join(stateHome, path.basename(paths().statusLock));
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const root = options.pluginRoot || pluginRoot();
  const installDir = str(env.KIMI_PLUGIN_INSTALL_DIR) || DEFAULT_INSTALL_DIR;
  const agyBin = str(env.KIMI_UPDATE_AGY_BIN).trim() || "agy";
  const fromVersion = readPluginManifest(root)?.version || "";

  const logFile = path.join(stateHome, LOG_DIR_NAME, `update-${Date.now()}.log`);
  const log = createLogger(logFile);
  const startedAt = Date.now();
  const targetVersion = normalizeVersion(options.targetVersion);
  const base = { status: "running", stage: "preparing", message: "准备升级环境…", fromVersion, targetVersion, pid: process.pid, startedAt, finishedAt: null, error: "", logFile };
  // 与侧车发布子进程 PID 共用启动锁，避免父进程较晚写入 preparing 覆盖下载进度。
  let state = withFileLock(updateStatusFile(stateHome) + ".lock", () => {
    const existing = readUpdateStatus(stateHome);
    if (isUpdateRunning(existing) && (existing.pid !== process.pid || existing.logFile)) {
      return { ...existing, refused: true, error: "已有升级进程正在运行" };
    }
    return writeUpdateStatus(base, stateHome);
  });
  if (state.refused) return state;
  const setStage = (stage, message, patch = {}) => {
    state = writeUpdateStatus({ ...base, ...state, status: "running", stage, message, ...patch }, stateHome);
    log.write(`[${stage}] ${message}`);
    return state;
  };

  let tmpRoot = "";
  let backupDir = "";
  // 升级前安装目录是否存在：只在真正动过安装目录之后才允许清理/回滚，早期校验失败一律不碰它
  let originalInstall = '';
  let installTouched = false;

  const cleanup = () => {
    if (!tmpRoot) return;
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch (error) {
      log.write(`临时目录清理失败：${error.message}`);
    }
  };

  const fail = (error) => {
    let message = error instanceof Error ? error.message : String(error ?? "未知错误");
    log.write(`[failed] ${message}`);
    // 备份中断时原目录尚未动过。回滚失败时保留完整备份，供手动恢复。
    let keepBackup = false;
    if (installTouched && backupDir) {
      try {
        fs.rmSync(installDir, { recursive: true, force: true });
        fs.cpSync(backupDir, installDir, { recursive: true, verbatimSymlinks: true });
        log.write(`已回滚旧插件到 ${installDir}`);
      } catch (rollbackError) {
        keepBackup = true;
        const detail = `回滚失败：${rollbackError.message}。旧插件备份保留在 ${backupDir}`;
        message += `。 ${detail}`;
        log.write(detail);
      }
    } else if (installTouched && !originalInstall) {
      try {
        fs.rmSync(installDir, { recursive: true, force: true });
      } catch {
        // 升级前本来就没有安装目录，删不掉也无妨
      }
    }
    if (!keepBackup) cleanup();
    return writeUpdateStatus({ ...base, ...state, status: "failed", stage: "failed", message: "升级失败", error: message, finishedAt: Date.now() }, stateHome);
  };

  try {
    if (!targetVersion) throw new Error("缺少合法的目标版本号");
    if (!isVersionNewer(targetVersion, fromVersion)) throw new Error(`目标版本 v${targetVersion} 必须高于当前版本 v${fromVersion || "未知"}`);
    const downloadUrl = str(options.downloadUrl).trim();
    if (!downloadUrl) throw new Error("缺少下载地址");
    const sha256Url = str(options.sha256Url).trim();
    if (!isAllowedUpdateUrl(downloadUrl, env)) throw new Error(`下载地址不在允许的域名白名单内：${downloadUrl}`);
    if (sha256Url && !isAllowedUpdateUrl(sha256Url, env)) throw new Error(`校验文件地址不在允许的域名白名单内：${sha256Url}`);

    assertTasksIdle(taskStatus);
    originalInstall = installIdentity(installDir);
    if (originalInstall && !isVersionNewer(targetVersion, readPluginManifest(installDir)?.version))
      throw Error('目标版本不高于已安装插件，请重新检查更新');
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "kimi-collaborator-update-"));
    const archivePath = path.join(tmpRoot, "plugin.tar.gz");
    const extractDir = path.join(tmpRoot, "extract");
    fs.mkdirSync(extractDir, { recursive: true });

    setStage("downloading", "正在下载新版本…");
    await download(downloadUrl, archivePath, { fetchImpl, env });
    log.write(`已下载 ${downloadUrl}（${fs.statSync(archivePath).size} 字节）`);

    setStage("verifying", "正在校验安装包…");
    if (sha256Url) {
      const sumPath = path.join(tmpRoot, "plugin.sha256");
      await download(sha256Url, sumPath, { fetchImpl, env });
      const expected = parseChecksum(fs.readFileSync(sumPath, "utf8"));
      if (!expected) throw new Error("校验文件里没有可用的 SHA256 值");
      const actual = sha256File(archivePath);
      if (actual !== expected) throw new Error(`SHA256 校验失败：期望 ${expected}，实际 ${actual}`);
      log.write(`SHA256 校验通过：${actual}`);
    } else {
      log.write("发布包没有提供 SHA256 校验文件，跳过校验");
    }

    runCommand("tar", ["-xzf", archivePath, "-C", extractDir], { log, env });
    const pluginDir = findPluginDir(extractDir);
    if (!pluginDir) throw new Error("安装包里找不到 plugin.json");
    const manifest = readJsonSafe(path.join(pluginDir, "plugin.json"));
    if (!isTable(manifest)) throw new Error("安装包里的 plugin.json 不是合法 JSON");
    if (str(manifest.name) !== PLUGIN_NAME) throw new Error(`安装包里的插件名不是 ${PLUGIN_NAME}：${str(manifest.name) || "缺失"}`);
    if (normalizeVersion(manifest.version) !== targetVersion) throw new Error(`安装包里的版本 v${str(manifest.version)} 与目标版本 v${targetVersion} 不一致`);
    const preparedDir = path.join(tmpRoot, "prepared");
    prepareInstall(pluginDir, preparedDir, installDir);
    runCommand(agyBin, ["plugin", "validate", "--strict", preparedDir], { log, env });

    // 下载和校验期间允许派活。与 run 的 starting 登记共用短锁，先登记的一方优先。
    // 备份、安装和回滚在锁外运行，存活进程的 installing 状态一直保留到成功或失败收口。
    withFileLock(taskLock, () => {
      assertTasksIdle(taskStatus);
      setStage("installing", "正在安装并启用插件…");
    });
    if (installIdentity(installDir) !== originalInstall)
      throw Error('下载期间安装目录已变化，已停止安装，请重新检查版本');
    if (originalInstall) {
      const dest = path.join(tmpRoot, "backup");
      fs.cpSync(installDir, dest, { recursive: true, verbatimSymlinks: true });
      backupDir = dest;
      log.write(`已备份旧插件到 ${backupDir}`);
      if (installIdentity(installDir) !== originalInstall)
        throw Error('备份期间安装目录已变化，已停止安装，请重新检查版本');
    }
    installTouched = true;
    runCommand(agyBin, ["plugin", "install", preparedDir], { log, env });
    verifyInstalled(preparedDir, installDir);
    runCommand(agyBin, ["plugin", "validate", "--strict", installDir], { log, env });
    runCommand(agyBin, ["plugin", "enable", PLUGIN_NAME], { log, env });

    // 安装和启用均成功后，清理临时文件失败不应触发回滚。
    installTouched = false;
    cleanup();
    // 旧缓存里的「有更新」结论已经过期，升级完必须清掉
    clearUpdateCache(stateHome);
    log.write(`升级完成：v${fromVersion} → v${targetVersion}`);
    return writeUpdateStatus(
      { ...base, ...state, status: "done", stage: "done", message: `已升级到 v${targetVersion}`, error: "", finishedAt: Date.now() },
      stateHome,
    );
  } catch (error) {
    return fail(error);
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) options[arg.slice(2)] = true;
    else {
      options[arg.slice(2)] = next;
      i += 1;
    }
  }
  return options;
}

async function main(argv) {
  const options = parseArgs(argv);
  const stateHome = paths().stateHome;
  let targetVersion = str(options.target).trim();
  let downloadUrl = str(options.url).trim();
  let sha256Url = str(options.sha256).trim();
  if (!targetVersion || !downloadUrl) {
    // 没带参数：自己查一次最新版本（强制刷新），查不到就按失败写状态
    const check = await checkForUpdate({ force: true, env: process.env, stateHome });
    if (check.error) throw new Error(`无法获取最新版本信息：${check.error}`);
    if (!check.hasUpdate) throw new Error(`当前已是最新版本（v${check.currentVersion}），无需升级`);
    targetVersion = targetVersion || check.latestVersion;
    downloadUrl = downloadUrl || check.downloadUrl;
    sha256Url = sha256Url || check.sha256Url;
  }
  const state = await runUpdate({ targetVersion, downloadUrl, sha256Url, env: process.env, stateHome });
  if (state.refused) {
    process.stderr.write(`${state.error}\n`);
    return 3;
  }
  if (state.status !== "done") {
    process.stderr.write(`${state.error || "升级失败"}\n`);
    return 1;
  }
  process.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
  return 0;
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`${message}\n`);
      try {
        // 无参数 CLI 在获取版本时就可能失败，不能覆盖另一个进程的安装状态。
        withFileLock(updateStatusFile() + ".lock", () => {
          const current = readUpdateStatus();
          if (current.pid !== process.pid && isUpdateRunning(current)) return;
          patchUpdateStatus({ status: "failed", stage: "failed", message: "升级失败", error: message, finishedAt: Date.now() });
        });
      } catch {
        // 状态都写不进去时只留 stderr
      }
      process.exitCode = 1;
    });
}
