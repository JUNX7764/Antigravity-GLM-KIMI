import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFile, fork, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import * as lib from '../../skills/kimi/scripts/kimi-lib.mjs';
import { detectEffortSupport, effortMode, reapTaskHomes } from '../../skills/kimi/scripts/effort.mjs';
import { control, historyFor, teamData, startTeam } from './team-api.mjs';
import { renderConsole } from './page.mjs';
import { poolModels } from '../../skills/kimi/scripts/collaboration.mjs';
import { fenceProgram, reapRunTemps } from '../../skills/kimi/scripts/write-fence.mjs';
import * as updateCheck from '../../skills/kimi/scripts/update-check.mjs';
import * as updatePlugin from '../../skills/kimi/scripts/update-plugin.mjs';

const desktop = Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN && process.env.ANTIGRAVITY_SIDECAR_WEB_PORT);
const here = path.dirname(fileURLToPath(import.meta.url));
const workerUrl = new URL('./history-worker.mjs', import.meta.url);
const runner = path.resolve(here, '../../skills/kimi/scripts/run-kimi.mjs');
const updater = path.resolve(here, '../../skills/kimi/scripts/update-plugin.mjs');
let healthCache = null;
let capabilityCache = null;
let healthPending, capabilityPending;
const config = () => lib.parseKimiConfig();
const yes = (v) => v === true || v === 'true' || v === '1';
function params(req) {
  const url = typeof req?.url === 'string' ? Object.fromEntries(new URL(req.url, 'http://localhost').searchParams) : {};
  return { ...url, ...(req?.query || {}), ...(req?.body || {}), ...Object.fromEntries(Object.entries(req || {}).filter(([, v]) => typeof v !== 'object')) };
}
function workspace(p) {
  const dir = lib.normalizeWorkspace(p.workspace || process.cwd());
  if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error('工作区目录不存在');
  return dir;
}
function convId(p) {
  const id = lib.normalizeConvId(p.convId || p.conversationId || p.conv);
  if (!id) throw new Error('缺少当前对话 ID');
  return id;
}
const execFileAsync = promisify(execFile);
async function runCommand(args) {
  // Nonzero exits also carry structured results, including partial stop failures.
  let result;
  try {
    result = await execFileAsync(process.execPath, [runner, ...args], { encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
  } catch (error) {
    if (error.killed || !error.stdout) throw new Error('未能确认停止结果，请刷新任务状态后重试。');
    result = error;
  }
  let data;
  try { data = JSON.parse(result.stdout); } catch { throw new Error(result.stderr || '派活脚本未返回有效结果'); }
  if (!data.ok) {
    const details = data.blocked || (typeof data.error === 'object' && data.error);
    const message = [details?.message, details?.hint].filter((s) => typeof s === 'string' && s.trim()).join('；') || (typeof data.message === 'string' && data.message) || (typeof data.error === 'string' && data.error) || '操作失败';
    const error = new Error(message);
    error.data = data;
    throw error;
  }
  return data;
}
function directoryExists(dir) {
  if (!dir || !String(dir).trim()) return false;
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}
function cachedCapabilities(status) {
  const signature = lib.kimiBinSignature();
  return [status.cliCapabilities, capabilityCache].find(item =>
    item?.binSignature === signature && typeof item.promptAcceptsPermissionFlags === 'boolean');
}
function probeCapabilities() {
  // A CLI replacement invalidates both the cache and any still-running older probe.
  const signature = lib.kimiBinSignature();
  if (capabilityPending?.signature === signature) return capabilityPending.request;
  // A cold probe must not queue behind a slow history scan or a Tower diff.
  const worker = new Worker(workerUrl);
  const request = new Promise((resolve, reject) => {
    worker.once('error', reject);
    worker.once('exit', () => reject(Error('CLI 能力检查提前退出')));
    worker.once('message', ({ result, error }) => error ? reject(Error(error)) : resolve(result));
    worker.postMessage({ type: 'capabilities' });
  }).then(result => {
    if (signature !== result.binSignature || signature !== lib.kimiBinSignature())
      throw Error('检查期间 Kimi CLI 已变化，请刷新后重试。');
    capabilityCache = result;
    return result;
  }).finally(() => {
    worker.terminate().catch(() => {});
    if (capabilityPending?.request === request) capabilityPending = null;
  });
  capabilityPending = { signature, request };
  return request;
}
function displayOrigin(value) {
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol)) return url.origin;
  } catch {}
  return '';
}
async function options() {
  const basic = cachedCapabilities(lib.readStatus()) || await probeCapabilities();
  const c = config();
  const caps = await detectEffortSupport(basic, c.models);
  const models = c.models.map(model => ({
    ...model, baseUrl: displayOrigin(model.baseUrl), route: lib.modelRoute(model),
    effortMode: effortMode(model, caps), resumeEffortMode: effortMode(model, caps, true),
    effortUnavailableReason: lib.effortIsolationReason({ config: c, version: caps.kimiVersion, effortFlag: caps.effortFlag }),
  }));
  const groups = Object.values(models.reduce((out, model) => {
    (out[model.provider] ||= { provider: model.provider, models: [] }).models.push(model);
    return out;
  }, Object.create(null)));
  const doctorPath = path.resolve(here, '../../scripts/doctor.sh');
  const doctorCommand = `bash '${doctorPath.replace(/'/g, "'\\''")}'`;
  return { ok: true, binSignature: caps.binSignature, workerModels: poolModels(c), kapRuntime:typeof WebSocket!=="undefined", doctorCommand, groups, models, defaultModel: lib.DEFAULT_MODEL, defaultPermission: lib.DEFAULT_PERMISSION, permissions: lib.PERMISSION_MODES, thinkingEffort: c.thinkingEffort || null, warnings: c.warnings };
}
// One reusable worker retains bounded metadata and a short-lived listing snapshot.
let historyWorker, historySequence = 0;
const historyPending = new Map();
function getHistoryWorker() {
  if (historyWorker) return historyWorker;
  const worker = new Worker(workerUrl);
  historyWorker = worker;
  worker.on('message', ({ id, result, error, data, status }) => {
    const pending = historyPending.get(id); if (!pending) return;
    historyPending.delete(id); if (error) { const e = new Error(error); e.data = data; e.status = status; pending.reject(e); } else pending.resolve(result);
  });
  const failed = (error) => {
    if (historyWorker === worker) historyWorker = null;
    for (const pending of historyPending.values()) pending.reject(error);
    historyPending.clear();
  };
  worker.on('error', failed);
  worker.on('exit', (code) => { if (historyWorker === worker) failed(new Error(`历史读取线程已退出（${code}）`)); });
  return worker;
}
function history(type, params) {
  const id = ++historySequence;
  return new Promise((resolve, reject) => {
    historyPending.set(id, { resolve, reject });
    try { getHistoryWorker().postMessage({ id, type, params }); }
    catch (error) { historyPending.delete(id); reject(error); }
  });
}
function sessions(p) { return history('list', { ...p, workspace: effectiveWorkspace(p) }); }

let maintenanceCount = 0;
async function maintenance(type, params) {
  if (maintenanceCount >= 6) throw Error('正在处理多个协作操作，请稍后再试');
  maintenanceCount++;
  try {
    return await new Promise((resolve, reject) => {
      const env = { ...process.env };
      for (const key of Object.keys(env)) if (key.startsWith('ANTIGRAVITY_')) delete env[key];
      const child = fork(new URL('./maintenance.mjs', import.meta.url), [], {
        env, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      child.once('error', reject);
      child.once('message', resolve);
      child.once('close', () => reject(Error('协作操作异常退出，请刷新核对结果')));
      child.send({ type, params });
    });
  } finally { maintenanceCount--; }
}
function requestedConvId(p) { return lib.normalizeConvId(p.convId || p.conversationId || p.conv); }
function effectiveWorkspace(p) {
  const id = requestedConvId(p);
  const binding = id && lib.getConversation(lib.readStatus(), id);
  return lib.normalizeWorkspace(binding?.workspace || p.workspace || process.cwd());
}
function reconciledStatus() {
  let state = lib.readStatus();
  if (lib.selectOrphanCandidates(state).length) {
    lib.reconcileRuns();
    reapTaskHomes();
    reapRunTemps();
    state = lib.readStatus();
  }
  return state;
}
async function status(p) {
  const hostWorkspace = lib.normalizeWorkspace(p.workspace || process.cwd());
  let state = reconciledStatus();
  let caps = cachedCapabilities(state);
  if (!caps) {
    caps = await probeCapabilities();
    // The task may have ended or been stopped while the CLI was responding.
    state = reconciledStatus();
  }
  const wanted = requestedConvId(p);
  const binding = lib.getConversation(state, wanted);
  const dir = binding?.workspace ? lib.normalizeWorkspace(binding.workspace) : hostWorkspace;
  const matches = (r) => lib.sameDir(r.workspace, dir) && lib.belongsToConv(r, wanted);
  const runs = lib.activeRuns(state).filter(matches).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  const activeRun = runs[0] || null;
  const operation = lib.activeOperations(state).find(op =>
    lib.overlapsProject(op, { convId: wanted, workspace: dir }));
  const lastRun = lib.latestFinishedRun(state, matches);
  const run = activeRun || lastRun;
  const elapsedSeconds = activeRun ? Math.max(0, Math.floor((Date.now() - (activeRun.startedAt || Date.now())) / 1000)) : (run?.durationS || 0);
  let cfg = null;
  try { cfg = config(); } catch { cfg = null; }
  return { ok: true, workspace: dir, hostWorkspace, workspaceExists: directoryExists(dir), binding, defaults: lib.getWorkspaceDefault(state, dir, cfg), activeRun, lastRun, elapsedSeconds,
    teams: historyFor(state,wanted,dir), canStartTeam: desktop, canCheckTower: true, canManageStorage: true,
    projectOperation: operation?.action || null,
    mayContinue: !operation && !activeRun && !!lastRun && !!lib.continuationTarget(state, wanted, dir, lastRun.runId),
    cliCapabilities: caps, health: healthCache };
}
function health() {
  return healthPending ??= checkHealth().finally(() => { healthPending = null; });
}
async function checkHealth() {
  let c, configError = '', fenceError = '';
  try { c = config(); } catch (e) { configError = e.message; }
  try { fenceProgram(); } catch (e) { fenceError = e.message; }
  const [cli, local] = await Promise.all([
    execFileAsync(lib.kimiBin(), ['doctor', 'config'], { cwd: lib.cliMetadataDir(), timeout: 5000, killSignal: 'SIGKILL' })
      .then(() => true, () => false),
    fetch('http://127.0.0.1:8001/v1/models', { signal: AbortSignal.timeout(2000), redirect: 'error' })
      .then(response => { response.body?.cancel().catch(() => {}); return response.ok; }, () => false),
  ]);
  healthCache = { checkedAt: Date.now(), cli, config: !!c && cli, configError, fenceError, login: 'unknown', loginNote: 'CLI 未提供只读登录态检查；配置有效不代表登录成功。', local };
  return { ok: true, ...healthCache };
}
function extend(p) {
  const id = convId(p);
  const deadlineAt = lib.updateStatus(state => lib.extendDeadline(state, id, workspace(p), p.runId, p.deadlineAt));
  return { ok: true, deadlineAt };
}
function resume(p) {
  const id = convId(p), dir = workspace(p);
  const run = lib.continuationTarget(lib.readStatus(), id, dir, p.runId);
  if (!run || !/^run-[\w-]+$/.test(run.runId)) throw new Error('该任务已变更或无法安全续跑，请刷新状态');
  // Let the host pass through its normal review / command permissions, like binding.
  return { ok: true, message: '请继续上次 Kimi 任务 [继续任务 ' + run.runId + ']。沿用本对话原绑定，仅补剩余工作，完成后复核。' };
}
function bind(p) { return history('bind', p); }
function handoff(p) { return history('handoff', p); }
async function stop(p) {
  const dir = effectiveWorkspace(p), id = String(p.runId || ''), wanted = requestedConvId(p);
  const candidates = lib.activeRuns(lib.readStatus()).filter((r) => lib.sameDir(r.workspace, dir)).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  if (id) {
    const exact = candidates.find((r) => r.runId === id);
    if (exact && !lib.belongsToConv(exact, wanted)) throw new Error('该任务属于其他对话，无法在当前对话停止；请到发起它的那条对话里停止，或改用终端 stop 命令。');
    if (!exact) return { ok: true, stopped: [], message: '没有正在运行的 Kimi 任务' };
    return runCommand(['stop', '--run-id', exact.runId]);
  }
  const target = candidates.find((r) => lib.belongsToConv(r, wanted));
  if (!target) return { ok: true, stopped: [], message: '没有正在运行的 Kimi 任务' };
  return runCommand(['stop', '--run-id', target.runId]);
}
// ---------------------------------------------------------------------------
// Only a workspace and a task identifier cross the worker boundary, never caller-supplied git arguments.
function diff(p) {
  return history('diff', { dir: workspace({ workspace: effectiveWorkspace(p) }),
    convId: requestedConvId(p), runId: p.runId, lazy: p.lazy === '1', file: p.file });
}

/** 历史会话预览：只读最近几轮问答与工具调用，供控制台「预览」与当前对话记录使用。 */
function sessionPreview(p) { return history('preview', p); }

// ---------------------------------------------------------------------------
// 版本更新：静默检查（24 小时缓存）+ 手动强刷 + 脱离进程组的一键升级
// ---------------------------------------------------------------------------

function currentPluginVersion() {
  return updateCheck.readPluginManifest()?.version || '';
}

// 后台自动检查走缓存、失败静默；用户点版本号时带 force=1 强刷
async function update(p) {
  const result = await updateCheck.checkForUpdate({ force: yes(p.force) });
  return { ok: true, ...result, updateState: updatePlugin.collapseStaleStatus() };
}

function assertNoRunningTasks() {
  // 即便监督进程已退出，独立运行的 Kimi 仍需等待。
  const state = reconciledStatus();
  const operations = lib.activeOperations(state);
  const busy = [...lib.activeRuns(state), ...operations];
  if (busy.length) {
    const error = new Error(operations.length ? '协作成果正在应用或清理，请等待完成后再升级'
      : '当前有 Kimi 任务正在运行，请等待完成或停止后再升级');
    error.status = 409;
    error.data = { busy: busy.map((r) => ({ runId: r.runId, workspace: r.workspace })) };
    throw error;
  }
}

async function updateStart(p) {
  assertNoRunningTasks();
  const running = updatePlugin.collapseStaleStatus();
  if (updatePlugin.isUpdateRunning(running)) return { ok: true, alreadyRunning: true, state: running };

  const check = await updateCheck.checkForUpdate({ force: true });
  if (check.error) throw new Error(`无法获取最新版本信息：${check.error}`);
  const wanted = String(p.targetVersion || '').trim().replace(/^v/i, '');
  const target = wanted || check.latestVersion;
  if (!check.latestVersion) throw new Error('没有可升级的版本');
  if (!updateCheck.isVersionNewer(target, check.currentVersion)) throw new Error(`目标版本 v${target} 不高于当前版本 v${check.currentVersion || '未知'}`);
  if (target !== check.latestVersion) throw new Error('目标版本与最新版本不一致，请重新检查后再升级');
  // Both URLs belong to the same fresh release lookup. The UI only selects a version.
  const downloadUrl = String(check.downloadUrl || '').trim();
  const sha256Url = String(check.sha256Url || '').trim();
  if ((p.downloadUrl !== undefined && p.downloadUrl !== downloadUrl) ||
      (p.sha256Url !== undefined && p.sha256Url !== sha256Url))
    throw new Error('下载或校验地址与最新版本资产不一致，请重新检查更新');
  if (!downloadUrl) throw new Error('缺少下载地址');
  if (!updatePlugin.isAllowedUpdateUrl(downloadUrl) || (sha256Url && !updatePlugin.isAllowedUpdateUrl(sha256Url))) throw new Error('下载地址不在允许的域名白名单内');

  // 脱离当前进程组：侧车重启或面板关闭都不会打断升级；升级脚本自己写状态文件
  const args = [updater, '--target', target, '--url', downloadUrl];
  if (sha256Url) args.push('--sha256', sha256Url);
  // 在线检查期间可能又开始了任务或升级。多个面板共用同一把短锁，只启动一次。
  assertNoRunningTasks();
  return lib.withFileLock(updatePlugin.updateStatusFile() + '.lock', () => {
    const latest = updatePlugin.readUpdateStatus();
    if (updatePlugin.isUpdateRunning(latest)) return { ok: true, alreadyRunning: true, state: latest };
    const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore', env: process.env });
    child.once('error', (error) => console.error('[kimi-console] 升级进程启动失败', error.message));
    if (!child.pid) throw new Error('升级进程启动失败，请稍后重试');
    child.unref();
    const state = updatePlugin.writeUpdateStatus({
      status: 'running', stage: 'preparing', message: '正在启动升级进程…', fromVersion: check.currentVersion,
      targetVersion: target, pid: child.pid, startedAt: Date.now(),
    });
    return { ok: true, state };
  });
}

function updateStatus() {
  return { ok: true, state: updatePlugin.collapseStaleStatus(), currentVersion: currentPluginVersion() };
}

const routes = {
  '/api/team': ['GET', teamData],
  '/api/team/control':['POST',control],
  '/api/team/manage':['POST',p=>maintenance('manage', p)],
  '/api/storage':['POST', p=>maintenance('storageSummary', p)],
  '/api/storage/clean':['POST', p=>maintenance('cleanDetails', p)],
  '/api/tower/check': ['POST', p => history('checkTower', p)],
  '/api/status': ['GET', status], '/api/options': ['GET', options], '/api/sessions': ['GET', sessions], '/api/diff': ['GET', diff], '/api/session-preview': ['GET', sessionPreview], '/api/health': ['GET', health], '/api/update': ['GET', update], '/api/update/start': ['POST', updateStart], '/api/update/status': ['GET', updateStatus], '/api/bind': ['POST', bind], '/api/handoff': ['POST', handoff], '/api/stop': ['POST', stop], '/api/extend': ['POST', extend], '/api/continue': ['POST', resume], '/healthz': ['GET', () => ({ ok: true })] };

function html() { return renderConsole(currentPluginVersion()); }
// handler 抛出时把 HTTP 状态码一并带出去（例如升级被运行中任务拦截的 409）。
// 用 httpStatus 而不是 status：正常结果里 status 是 git status 文本，不能拿来当状态码。
async function safe(handler, p) { try { return await handler(p); } catch (e) { return { ...e.data, ok: false, error: e.message, ...(e.status ? { httpStatus: e.status } : {}), ...(e.data ? { data: e.data } : {}) }; } }
function validStandaloneRequest(req) {
  try {
    const base = new URL(`http://${req.headers.host}`);
    if (base.href !== `${base.origin}/` || !['127.0.0.1', 'localhost'].includes(base.hostname)) return false;
    if (req.headers.origin && new URL(req.headers.origin).origin !== base.origin) return false;
    return req.method !== 'POST' || req.headers['x-kimi-console-request'] === '1';
  } catch {
    return false;
  }
}

async function start() {
  if (desktop) {
    const { SidecarApp } = await import('sidecar_sdk');
    const app = new SidecarApp();
    app.page('/', html);
    app.api('/api/team/start',req => safe(startTeam,params(req)), 'POST');
    for (const [route, [method, handler]] of Object.entries(routes)) app.api(route, (req) => safe(handler, params(req)), method);
    await app.run(); return;
  }
  if (process.env.KIMI_CONSOLE_STANDALONE !== '1') throw new Error('未检测到宿主环境；仅允许显式设置 KIMI_CONSOLE_STANDALONE=1 进行本地调试');
  const server = http.createServer(async (req, res) => {
    if (!validStandaloneRequest(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: '拒绝非本机或未经确认的控制台请求' }));
      return;
    }
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/' && req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html()); return; }
    const route = routes[url.pathname];
    if (!route || route[0] !== req.method) { res.writeHead(404); res.end(); return; }
    try {
      let raw = ''; for await (const chunk of req) { raw += chunk; if (raw.length > 65536) throw new Error('请求过大'); }
      const p = { ...Object.fromEntries(url.searchParams), ...(raw ? JSON.parse(raw) : {}) };
      const result = await safe(route[1], p);
      res.writeHead(result.httpStatus || (result.ok === false ? 400 : 200), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(result));
    } catch (e) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: e.message })); }
  });
  server.listen(Number(process.env.PORT || 18766), '127.0.0.1', () => console.error('[kimi-console] 本地调试服务已启动'));
}
start().catch((e) => { console.error(`[kimi-console] ${e.message}`); process.exitCode = 1; });
