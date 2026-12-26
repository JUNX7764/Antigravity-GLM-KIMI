// All synchronous CLI and wire history reads live off the HTTP event loop.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parentPort } from 'node:worker_threads';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { summarizeSession, buildHandoff, normalizeMessage } from './handoff.mjs';
import { inspectBase, isTowerCopy } from '../../skills/kimi/scripts/tower-workspace.mjs';
import { readDiff } from './diff.mjs';
import { readActivity } from './activity.mjs';
import * as lib from '../../skills/kimi/scripts/kimi-lib.mjs';

const metadata = new Map();
const MAX_METADATA = 512;
let snapshot = null;
function signature(file) {
  try { const s = fs.statSync(file, { bigint: true }); return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`; } catch { return '-'; }
}
function cachedMetadata(session, config, configSig, needModel = true) {
  const dir = session.sessionDir || lib.findSessionDir(session.id);
  const wire = dir && path.join(dir, 'agents', 'main', 'wire.jsonl');
  const key = `${dir || ''}\0${signature(wire)}\0${configSig}\0${!!session.title}\0${!!session.lastPrompt}`;
  const hit = metadata.get(session.id);
  const value = hit?.key === key ? hit.value : { summary: !session.title && !session.lastPrompt ? lib.readFirstUserPrompt(dir) : '' };
  if (needModel && !Object.hasOwn(value, 'lastModel')) {
    value.lastModel = lib.resolveSessionModel(dir, config);
    value.sessionEffort = lib.readSessionThinkingEffort(dir);
  }
  metadata.delete(session.id); metadata.set(session.id, { key, value });
  while (metadata.size > MAX_METADATA) metadata.delete(metadata.keys().next().value);
  return value;
}
function exists(dir) { try { return !!dir && fs.statSync(dir).isDirectory(); } catch { return false; } }
function list(p) {
  const dir = lib.normalizeWorkspace(p.workspace || process.cwd());
  if (!exists(dir)) throw new Error('工作区目录不存在');
  const config = lib.parseKimiConfig(), configSig = signature(config.configPath);
  const paths = lib.paths();
  const listSig = `${signature(paths.sessionIndex)}:${signature(paths.sessionsDir)}`;
  // A bounded snapshot lets subsequent pages reuse the same CLI listing. The index
  // invalidates immediately; CLI-only changes appear when the snapshot expires.
  if (!snapshot || snapshot.sig !== listSig || Date.now() - snapshot.at > 30000 || p.refresh === '1') {
    snapshot = { ...lib.listKimiSessions({ all: true, limit: 0, timeoutMs: 4000 }), sig: listSig, at: Date.now() };
  }
  const query = String(p.q || '').trim().toLowerCase();
  const all = p.all === true || p.all === 'true' || p.all === '1';
  let items = snapshot.sessions.filter((s) => {
    const w = s.workDir || s.projectWorkDir;
    if (w && isTowerCopy(w)) return false;
    if (w && /(?:^|[\\/])scratch\.tmp(?:[\\/]|$)/.test(w) && !exists(w)) return false;
    return all || (!!w && lib.sameDir(w, dir));
  });
  if (query) items = items.filter((s) => {
    const w = s.workDir || s.projectWorkDir;
    if ([s.title, s.lastPrompt, s.id, w].some((x) => String(x || '').toLowerCase().includes(query))) return true;
    return !s.title && !s.lastPrompt && cachedMetadata(s, config, configSig, false).summary.toLowerCase().includes(query);
  });
  items.sort((a, b) => Number(lib.sameDir(b.workDir || b.projectWorkDir || '', dir)) - Number(lib.sameDir(a.workDir || a.projectWorkDir || '', dir)) || (b.updatedAt || 0) - (a.updatedAt || 0));
  const total = items.length;
  const paged = p.limit !== undefined;
  const limit = Math.min(100, Math.max(1, Number.parseInt(p.limit, 10) || 30));
  const offset = Math.max(0, Number.parseInt(p.offset, 10) || 0);
  const page = paged ? items.slice(offset, offset + limit) : items;
  const included = !query && p.include ? items.find((s) => s.id === p.include) : null;
  if (included && !page.some((s) => s.id === included.id)) page.unshift(included);
  const sessions = page.map((s) => {
    const w = s.workDir || s.projectWorkDir;
    const { summary, lastModel, sessionEffort } = cachedMetadata(s, config, configSig, true);
    return { ...s, ...(summary ? { lastPrompt: summary, summaryFromWire: true } : {}), isCurrentProject: !!w && lib.sameDir(w, dir), workDirExists: exists(w), lastModel, sessionEffort };
  });
  return { ok: true, sessions, source: snapshot.source, ...(paged ? { total, offset, hasMore: offset + limit < total } : {}) };
}
function preview(p) {
  const id = String(p.id || '').trim();
  if (!lib.isValidSessionId(id)) throw new Error('会话 ID 不合法');
  if (p.view === 'activity') {
    const state = lib.readStatus(), wanted = convId(p);
    const binding = lib.getConversation(state, wanted);
    const workspace = binding?.workspace || p.workspace;
    const matches = (r) => lib.sameDir(r.workspace, workspace) && lib.belongsToConv(r, wanted);
    const current = lib.activeRuns(state).filter(matches).sort((a, b) => b.startedAt - a.startedAt)[0];
    const expected = current?.sessionId || state.runs[binding?.towerRunId]?.sessionId || binding?.sessionId || (!binding && lib.latestFinishedRun(state, matches)?.sessionId);
    if (id !== expected) throw new Error('当前会话已变更，请刷新后重试');
    const runs = [...Object.values(state.runs), state.activeRun, state.lastRun]
      .filter((r) => r?.sessionId === id && matches(r));
    // A new session can already have a wire file before it appears in the CLI list.
    const dir = lib.findSessionDir(id) || snapshot?.sessions.find((s) => s.id === id)?.sessionDir;
    if (!dir) throw new Error('尚未找到该会话的本地记录');
    return { ok: true, id, ...readActivity(dir, p.turnId, runs, p.version) };
  }
  const session = lib.findSession(id, { timeoutMs: 3000 });
  if (!session) throw new Error('找不到所选历史会话');
  const dir = session.sessionDir || lib.findSessionDir(id);
  const requested = Number.parseInt(String(p.turns ?? ''), 10);
  const maxTurns = Math.min(12, Math.max(1, Number.isFinite(requested) ? requested : 6));
  return { ok: true, id, title: session.title || '', workDir: session.workDir || session.projectWorkDir || '', updatedAt: session.updatedAt || null, lastModel: lib.resolveSessionModel(dir, lib.parseKimiConfig()), turns: lib.readWireTurns(dir, { maxTurns, maxChars: 1200 }) };
}

const runner = fileURLToPath(new URL('../../skills/kimi/scripts/run-kimi.mjs', import.meta.url));
const config = () => lib.parseKimiConfig();
const yes = (v) => v === true || v === 'true' || v === '1';
function workspace(p) { const dir = lib.normalizeWorkspace(p.workspace || process.cwd()); if (!exists(dir)) throw new Error('工作区目录不存在'); return dir; }
function convId(p) { const id = lib.normalizeConvId(p.convId || p.conversationId || p.conv); if (!id) throw new Error('缺少当前对话 ID'); return id; }
function currentSession(id) { if (!id) return null; const session = lib.findSession(id, { timeoutMs: 3000 }); if (!session) throw new Error('找不到所选历史会话'); return session; }
function validateSessionDirectory(session) { if (session && !exists(session.workDir || session.projectWorkDir)) throw new Error('所选会话的工作目录不存在或不是文件夹，请选择其他会话'); }
function runCommand(args) {
  const result = spawnSync(process.execPath, [runner, ...args], { encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
  let data; try { data = JSON.parse(result.stdout); } catch { throw new Error(result.error?.message || result.stderr || '派活脚本未返回有效结果'); }
  if (!data.ok) {
    const details = data.blocked || (typeof data.error === 'object' && data.error);
    const error = new Error([details?.message, details?.hint].filter((s) => typeof s === 'string' && s.trim()).join('；') || (typeof data.message === 'string' && data.message) || (typeof data.error === 'string' && data.error) || '操作失败');
    error.data = data; throw error;
  }
  return data;
}
// Suggestions are names only. Never run Git in a neighbouring project until it is chosen.
function nearbyRepos(dir) {
  const parent = path.dirname(dir);
  const results = [];
  if (parent === path.parse(parent).root || !exists(dir)) return results;
  try {
    const entries = fs.opendirSync(parent);
    try {
      for (let i = 0; i < 256; i++) {
        const item = entries.readSync();
        if (!item) break;
        if (!item.isDirectory() || item.name.startsWith('.') || /[\r\n]/.test(item.name)) continue;
        const candidate = path.join(parent, item.name);
        if (candidate !== dir && fs.existsSync(path.join(candidate, '.git')) && !isTowerCopy(candidate))
          results.push(candidate);
      }
    } finally { entries.closeSync(); }
  } catch { /* Manual path selection still works without directory listing permission. */ }
  return results.sort();
}
function checkTower(p) {
  const raw = typeof p.workspace === 'string' ? p.workspace : '';
  const input = raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
  if (!path.isAbsolute(input) || /[\x00-\x1f]/.test(input))
    throw Error('请填写源码仓库的绝对路径，支持 ~/ 开头。');
  const dir = lib.normalizeWorkspace(input);
  if (/[\x00-\x1f]/.test(dir)) throw Error('目录路径中不能包含控制字符。');
  const result = { ok: true, workspace: dir, candidates: yes(p.suggest) ? nearbyRepos(dir) : [] };
  try {
    const { ref, head } = inspectBase(dir);
    const permissionMode = lib.getWorkspaceDefault(lib.readStatus(), dir).permissionMode;
    return { ...result, ready: true, ref, head, permissionMode };
  } catch (e) {
    if (e.repoRoot && !/[\x00-\x1f]/.test(e.repoRoot) && !isTowerCopy(e.repoRoot))
      result.candidates.unshift(e.repoRoot);
    return { ...result, ready: false, reason: e.message };
  }
}
function bind(p) {
  const dir = workspace(p), id = convId(p), args = ['bind', '--conv-id', id, '--workspace', dir, '--model', String(p.model || lib.DEFAULT_MODEL)];
  if (p.execution === 'tower' && p.towerBase) {
    try {
      const base = inspectBase(dir);
      if (base.head !== p.towerBase.head || base.ref !== p.towerBase.ref)
        throw Error('预检查后分支或提交已变化，请核对新基线再应用。');
    } catch (error) {
      error.data = { blocked: { code: 'TOWER_WORKSPACE', message: error.message } };
      throw error;
    }
  }
  // 未显式选权限时由运行器沿用绑定或项目记忆，不能代用户把 yolo 改成 auto。
  if (p.permissionMode || p.permission) args.push('--permission', String(p.permissionMode || p.permission));
  for (const [key, flag] of [['bindingRevision', '--binding-revision'], ['modelRoute', '--model-route'], ['resumeApprovalId', '--resume-approval-id']]) {
    if (!Object.hasOwn(p, key)) continue;
    if (typeof p[key] !== 'string' || !p[key] || p[key].startsWith('-')) throw new Error('绑定信息无效，请刷新后再试');
    args.push(flag, p[key]);
  }
  for (const [field,flag] of [['execution','--execution'],['budget','--budget'],['budgetBasis','--budget-basis'],['workerModel','--worker-model'],['concurrency','--concurrency']]) {
    if (p[field]!==undefined) args.push(flag,String(p[field]));
  }
  if (yes(p.freshTower)) args.push('--new-session');
  if (p.effort) args.push('--effort', String(p.effort));
  if (p.sessionId) { validateSessionDirectory(currentSession(p.sessionId)); args.push('--session', String(p.sessionId)); }
  if (yes(p.forceResume)) args.push('--force-resume');
  const result = runCommand(args), session = currentSession(result.binding.sessionId), summary = summarizeSession(session, config());
  const b = result.binding;
  // 思考档位只在模型支持且确实有生效值时才输出，避免多出空行
  const effortLine = result.effort ? `思考档位：${result.effort}` : '';
  const message = normalizeMessage(['/kimi [表单已选] [控制台已同步]', `项目：${b.projectName}`, `路径：${b.workspace}`, `模型：${b.model}（${result.model.kind}）`, `权限：${b.permissionMode}`, effortLine, `会话ID：${b.sessionId || '新开独立会话'}`, '模式：kimi', b.execution!=='normal' && '执行模式：'+b.execution+'，'+(b.execution==='tower'?'建议并发':'最大并发')+b.concurrency+(b.budget?'，预算提醒并中止 '+b.budget+' tokens（'+(b.budgetBasis==='total'?'含缓存读取':'不含缓存读取')+'）':'')+(b.workerModel?'，首选子模型 '+b.workerModel:''), yes(p.forceResume) && b.sessionId ? '强制续聊：是' : '', ...result.notices, ...result.warnings, '[最近历史对话上下文]', summary.text].filter(Boolean).join('\n'));
  return { ...result, summary, message };
}
function handoff(p) {
  const id = convId(p), state = lib.readStatus(), binding = lib.getConversation(state, id);
  if (Object.hasOwn(p, 'bindingRevision') && p.bindingRevision !== (binding ? binding.revision : 'none')) {
    const error = new Error('当前绑定已变更，请刷新后重新交接');
    error.status = 409;
    throw error;
  }
  const requested = Object.hasOwn(p, 'sessionId') ? p.sessionId : binding?.sessionId;
  const boundRecovery = !!binding && requested === (binding.sessionId || '') && lib.sameDir(p.workspace || binding.workspace, binding.workspace) && !exists(binding.workspace);
  const dir = boundRecovery ? lib.normalizeWorkspace(binding.workspace) : workspace({ workspace: p.workspace || binding?.workspace });
  let session;
  try { session = currentSession(requested); } catch (error) { if (!boundRecovery) throw error; session = null; }
  if (!boundRecovery) validateSessionDirectory(session);
  if (session && !lib.sameDir(session.workDir || session.projectWorkDir, dir)) throw new Error('会话与工作区不一致');
  const matches = r => r.convId === id && lib.sameDir(r.workspace, dir);
  // A handoff clears the entire conversation, including a binding in another project.
  const busy = s => lib.projectBusy(s, { convId: id, workspace: dir }) ||
    lib.activeRuns(s).some(r => lib.normalizeConvId(r.convId) === id);
  if (busy(state)) throw new Error('任务仍在执行，请先停止或等待它结束再交接。');
  const tower = !session && binding?.towerRunId && lib.sameDir(dir, binding.workspace)
    ? state.runs[binding.towerRunId] : null;
  const run = session ? lib.latestFinishedRun(state, r => matches(r) && r.sessionId === session.id)
    : tower?.execution === 'tower' && tower.runId === binding.towerRunId && matches(tower) ? tower : null;
  const packet = buildHandoff(session, p.sessionId === '' ? null : binding, dir, config(), run);
  lib.updateStatus((s) => {
    if (busy(s)) throw new Error('任务已启动，请先停止或等待结束再交接。');
    const now = lib.getConversation(s, id);
    const unchanged = binding?.revision && now?.revision ? binding.revision === now.revision : JSON.stringify(binding) === JSON.stringify(now);
    if (!unchanged) { const error = new Error('交接期间绑定已变更，请刷新后重新交接'); error.status = 409; throw error; }
    lib.clearConversation(s, id);
  });
  return { ok: true, packet, message: packet.text };
}

const handlers = { list, preview, bind, handoff, checkTower, diff: readDiff,
  capabilities: () => lib.getCliCapabilities({ timeoutMs: 5000 }) };
parentPort.on('message', ({ id, type, params }) => {
  try {
    if (!Object.hasOwn(handlers, type)) throw new Error('未知的历史会话操作');
    parentPort.postMessage({ id, result: handlers[type](params) });
  }
  catch (error) { parentPort.postMessage({ id, error: error.message, data: error.data, status: error.status }); }
});
