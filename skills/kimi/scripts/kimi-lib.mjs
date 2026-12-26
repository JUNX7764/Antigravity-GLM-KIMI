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
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { observeTask, taskNotice, taskSummary } from "./task-events.mjs";
import {
  DEFAULT_MODEL, DEFAULT_PERMISSION, PERMISSION_MODES, STATUS_SCHEMA_VERSION, MAX_TRACKED_RUNS,
  paths, normalizeWorkspace, sameDir, isSameWorkspace, workspaceKey, normalizeConvId, isTable,
  str, toInt, readJsonSafe, stripBom, oneLine, sleepSync, formatContextSize, kimiBin,
  cliMetadataDir,
} from "./runtime.mjs";
import { parseKimiConfig, findModel, normalizeEffort, resolveEffort } from "./model-config.mjs";
import {
  isValidSessionId, findSessionDir, listKimiSessions, scanWire, readWireTurns,
  resolveSessionModel,
} from "./sessions.mjs";
import { readStreamLog, recoverStderrError } from "./run-progress.mjs";
import { gitSnapshot, summarizeRunGit } from "./workspace-git.mjs";

// Keep the public API stable for the CLI, sidecar, hooks and existing consumers.
export {
  DEFAULT_MODEL, DEFAULT_PERMISSION, PERMISSION_MODES, STATUS_SCHEMA_VERSION, MAX_TRACKED_RUNS,
  kimiHome, paths, normalizeWorkspace, sameDir, isSameWorkspace, workspaceKey, normalizeConvId,
  isTable, str, trashOrRemove, toInt, readJsonSafe, stripBom, truncate, oneLine, sleepSync,
  formatContextSize, formatDuration, kimiBin, cliMetadataDir,
} from "./runtime.mjs";
export * from "./model-config.mjs";
export * from "./sessions.mjs";
export {
  isDeniedToolResult, createRunProgress, appendRunLog, toolDetail, toolResultText,
  applyStreamEvent, applyStderrLine, readStreamLog,
} from "./run-progress.mjs";
export * from "./workspace-git.mjs";

// ---------------------------------------------------------------------------
// 状态文件（原子读写 + 互斥锁）
// ---------------------------------------------------------------------------

// The supervisor and orphan recovery must use the same on-disk team and checkout.
export function teamStorage(id, create = false) {
  if (!/^run-[a-z0-9-]+$/i.test(id)) throw Error('任务编号无效');
  const root = normalizeWorkspace(paths().stateHome);
  const dir = path.join(root, 'antigravity-teams', id);
  if (normalizeWorkspace(dir) !== dir) throw Error('协作状态路径异常');
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
export function readTeamSnapshot(id, expected) {
  if (expected?.detailsCleanedAt) return null;
  try {
    const f = path.join(teamStorage(id), 'team.json');
    if (!fs.lstatSync(f).isFile()) return null;
    const team = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (team?.runId !== id || !['swarm', 'tower'].includes(team.execution)) return null;
    // A run can still be waiting for its session ID. Compare identities as soon as both exist.
    if (expected && (expected.execution !== team.execution ||
        (team.convId != null && team.convId !== expected.convId) ||
        (team.workspace != null && !sameDir(team.workspace, expected.workspace)) ||
        (team.towerKey != null && team.towerKey !== expected.towerKey) ||
        (team.startedAt != null && expected.startedAt != null && team.startedAt !== expected.startedAt) ||
        (team.sessionId && expected.sessionId && team.sessionId !== expected.sessionId))) return null;
    const records = values => Array.isArray(values) && values.every(isTable);
    if (!records(team.tasks) || !records(team.missions) || !records(team.interactions) ||
        team.missions.some(m => m.reviews != null && !records(m.reviews))) return null;
    return team;
  } catch {
    return null;
  }
}

export function towerRepoPath(key) {
  if (!/^run-[a-z0-9-]+$/i.test(key)) throw Error('工作区编号无效');
  const root = path.resolve(paths().stateHome, 'antigravity-tower', key);
  if (normalizeWorkspace(root) !== path.join(normalizeWorkspace(paths().stateHome), 'antigravity-tower', key))
    throw Error('副本路径已变化');
  return root;
}

export function attachTowerDelivery(run, report) {
  if (run.execution !== 'tower' || !run.towerKey || !run.sessionId) return run;
  const team = report === undefined ? readTeamSnapshot(run.runId, run) : report;
  if (!team?.delivery || team.execution !== 'tower' || team.sessionId !== run.sessionId ||
      team.startedAt !== run.startedAt || !(team.finishedAt >= run.startedAt)) return run;
  try {
    run.delivery = { ...team.delivery, workspace: towerRepoPath(run.towerKey) };
    if (run.status === 'done') run.step = run.delivery.blocked ? '仅供预览' : '等待验收';
  } catch {
    run.warnings = [...(run.warnings || []), '副本路径已变化，无法确认成果。'];
  }
  return run;
}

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
      !isValidSessionId(run.sessionId) || (run.towerKey ? binding.towerRunId !== run.runId : binding.sessionId !== run.sessionId) || binding.model !== run.model ||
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
    workspaceOperations: {},
    conversations: {},
    runs: {},
    activeRun: null,
    lastRun: null,
    cliCapabilities: null,
  };
}

export function readStatus(file = paths().status) {
  // A damaged or unreadable ledger must never become an empty write baseline.
  let raw;
  try {
    raw = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')));
    for (const key of ['runs', 'conversations', 'workspaceDefaults', 'workspaceOperations']) {
      if (raw?.[key] != null && (!isTable(raw[key]) || !Object.values(raw[key]).every(isTable)))
        throw Error('invalid records');
    }
    if (!isTable(raw) || ['activeRun', 'lastRun'].some(key => raw[key] != null && !isTable(raw[key])))
      throw Error('invalid state');
  } catch (error) {
    if (error.code === 'ENOENT') return emptyStatus();
    throw new Error('无法读取任务状态文件，已保留原文件。请检查权限或从备份恢复：' + file);
  }
  if (raw.schemaVersion != null && raw.schemaVersion !== STATUS_SCHEMA_VERSION)
    throw new Error('当前插件不支持此任务状态文件版本，已保留原文件。请核对插件版本：' + file);
  const status = emptyStatus();
  status.updatedAt = toInt(raw.updatedAt) || 0;
  status.workspaceDefaults = isTable(raw.workspaceDefaults) ? raw.workspaceDefaults : {};
  status.workspaceOperations = raw.workspaceOperations ?? {};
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
 *   - PID 仍存活时绝不接管。大型项目的验收可能超过 30 秒。
 *   - PID 已死，或无法读出 PID 且已过硬上限时，才允许回收残留锁。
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
          const canTakeOver = info.pid === null ? overHardCap : !isPidAlive(info.pid);
          if (canTakeOver && readLockInfo(lockPath).raw === info.raw) {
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
      // A crashed maintenance process cannot hold a project indefinitely.
      for (const [id, op] of Object.entries(status.workspaceOperations))
        if (!isPidAlive(op.pid)) delete status.workspaceOperations[id];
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

// A reservation belongs to the short-lived process actually writing the files.
// Keep slow Git and trash commands out of the shared status lock.
export function activeOperations(status) {
  return Object.values(status.workspaceOperations || {}).filter(op => isPidAlive(op.pid));
}

export function overlapsProject(a, b) {
  return Boolean((a.convId && normalizeConvId(a.convId) === normalizeConvId(b.convId)) ||
    (a.towerKey && a.towerKey === b.towerKey) ||
    (a.base?.common && a.base.common === b.base?.common) ||
    (a.workspace && b.workspace && isSameWorkspace(a.workspace, b.workspace)));
}

export function projectBusy(status, scope) {
  return activeOperations(status).some(op => overlapsProject(op, scope));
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
  const intercepted = Boolean(recovered?.intercepted || run.intercepted);
  const completed = !failed && !intercepted && Boolean(recovered?.completed);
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
  return attachTowerDelivery({
    ...run,
    status: completed ? "done" : failed ? "failed" : timedOut ? "timeout" : stopped ? "stopped" : intercepted ? "failed" : "orphaned",
    finishedAt,
    durationS,
    elapsedS: durationS,
    step: intercepted && !timedOut && !stopped ? "待复核" : completed ? "已完成（后台跑完）" : failed ? "失败" : timedOut ? "超时中断" : stopped ? "已中断" : "已结束（未监督）",
    active: false,
    note: completed
      ? "监督进程已退出，Kimi 在独立进程组内自行跑完；退出码未能收集，结果与改动摘要为事后补采"
      : failed
        ? "监督进程已退出，Kimi 自行结束并报错；以下信息按日志补采"
        : signalTime ? "停止信号已送达，已确认进程退出，退出码未能收集" : interruptedNote,
    team: recovered?.team || run.team,
    sessionId: run.sessionId || recovered?.sessionId || null,
    cliVersion: recovered?.cliVersion || run.cliVersion || null,
    finalMessage: recovered?.finalMessage || run.finalMessage || "",
    toolCalls: recovered?.toolCalls ?? run.toolCalls ?? 0,
    steps: recovered?.steps?.length ? recovered.steps : run.steps || [],
    logs: recovered?.logs?.length ? recovered.logs : run.logs || [],
    apiError: recovered?.apiError || run.apiError || null,
    cliErrorLine,
    intercepted,
    interceptions: recovered?.interceptions?.length ? recovered.interceptions : run.interceptions || [],
    exitCode: null,
    git: summarizeRunGit(run.workspace, run.git, git, run.gitFingerprint),
  });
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
  // Keep the latest entry for each unretired Tower clone reachable for cleanup.
  const protectedKeys=new Set();
  const reserved = new Set(activeOperations(status).map(op => op.runId));
  status.runs = Object.fromEntries(entries.filter(([,r],i)=>{
    if (r.towerKey && !r.cleanedAt && !protectedKeys.has(r.towerKey)) { protectedKeys.add(r.towerKey);return true; }
    return i<max || rank(r)===Infinity || reserved.has(r.runId);
  }));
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
  if (run.towerKey) {
    if (saved.execution==='tower') run.finishedRevision=setConversation(status,run.convId,{towerRunId:run.runId}).revision;
    return;
  }
  if (saved.execution === 'tower') return;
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
  if (entries.length > max) {
    const reserved = new Set([...activeOperations(status), ...activeRuns(status)].map(r => r.convId));
    status.conversations = Object.fromEntries(entries.filter(([id], i) => i < max || reserved.has(id)));
  }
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
