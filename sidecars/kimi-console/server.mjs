import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as lib from '../../skills/kimi/scripts/kimi-lib.mjs';
import { summarizeSession, buildHandoff, normalizeMessage } from './handoff.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const runner = path.resolve(here, '../../skills/kimi/scripts/run-kimi.mjs');
let healthCache = null;
let capabilityCache = null;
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
function runCommand(args) {
  const result = spawnSync(process.execPath, [runner, ...args], { encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
  let data;
  try { data = JSON.parse(result.stdout); } catch { throw new Error(result.error?.message || result.stderr || '派活脚本未返回有效结果'); }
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
function validateSessionDirectory(session) {
  if (session && !directoryExists(session.workDir || session.projectWorkDir)) throw new Error('所选会话的工作目录不存在或不是文件夹，请选择其他会话');
}
function currentSession(id) {
  if (!id) return null;
  const session = lib.findSession(id, { timeoutMs: 3000 });
  if (!session) throw new Error('找不到所选历史会话');
  return session;
}
function capabilities(status) {
  if (status.cliCapabilities) return status.cliCapabilities;
  if (!capabilityCache) capabilityCache = lib.getCliCapabilities({ status, timeoutMs: 5000 });
  return capabilityCache;
}
function options() {
  const c = config();
  const groups = Object.values(c.models.reduce((out, model) => {
    (out[model.provider] ||= { provider: model.provider, models: [] }).models.push(model);
    return out;
  }, {}));
  return { ok: true, groups, models: c.models, defaultModel: lib.DEFAULT_MODEL, defaultPermission: lib.DEFAULT_PERMISSION, permissions: lib.PERMISSION_MODES, warnings: c.warnings };
}
function sessions(p) {
  const c = config(), dir = workspace(p), query = String(p.q || '').toLowerCase();
  const result = lib.listKimiSessions({ all: true, limit: 0, timeoutMs: 4000 });
  const items = result.sessions.filter((s) => {
    const w = s.workDir || s.projectWorkDir;
    if (w && /(?:^|[\\/])scratch\.tmp(?:[\\/]|$)/.test(w) && !fs.existsSync(w)) return false;
    return (!query || [s.title, s.lastPrompt, s.id, w].some((x) => String(x || '').toLowerCase().includes(query))) && (yes(p.all) || (!!w && lib.sameDir(w, dir)));
  }).map((s) => ({ ...s, isCurrentProject: !!(s.workDir || s.projectWorkDir) && lib.sameDir(s.workDir || s.projectWorkDir, dir), workDirExists: directoryExists(s.workDir || s.projectWorkDir), lastModel: lib.resolveSessionModel(s.sessionDir || lib.findSessionDir(s.id), c) }));
  items.sort((a, b) => Number(b.isCurrentProject) - Number(a.isCurrentProject) || (b.updatedAt || 0) - (a.updatedAt || 0));
  return { ok: true, sessions: items, source: result.source };
}
function status(p) {
  const dir = workspace(p), state = lib.readStatus();
  const binding = lib.getConversation(state, p.convId || p.conversationId || p.conv);
  const runs = lib.activeRuns(state).filter((r) => lib.sameDir(r.workspace, dir));
  const activeRun = runs.find((r) => !binding || lib.normalizeConvId(r.convId) === lib.normalizeConvId(binding.convId)) || runs[0] || null;
  const lastRun = Object.values(state.runs).filter((r) => lib.sameDir(r.workspace, dir) && !['starting','running'].includes(r.status)).sort((a,b) => (b.finishedAt || 0) - (a.finishedAt || 0))[0] || (state.lastRun && lib.sameDir(state.lastRun.workspace, dir) ? state.lastRun : null);
  const run = activeRun || lastRun;
  const elapsedSeconds = activeRun ? Math.max(0, Math.floor((Date.now() - (activeRun.startedAt || Date.now())) / 1000)) : (run?.durationS || 0);
  return { ok: true, workspace: dir, binding, defaults: lib.getWorkspaceDefault(state, dir), activeRun, lastRun, elapsedSeconds, cliCapabilities: capabilities(state), health: healthCache };
}
async function health() {
  let c, configError = '';
  try { c = config(); } catch (e) { configError = e.message; }
  const check = spawnSync(lib.kimiBin(), ['doctor', 'config'], { encoding: 'utf8', timeout: 5000 });
  const cli = !check.error && check.status === 0;
  let local = false;
  try { const response = await fetch('http://127.0.0.1:8001/v1/models', { signal: AbortSignal.timeout(2000) }); local = response.ok; } catch {}
  healthCache = { checkedAt: Date.now(), cli, config: !!c && cli, configError, login: 'unknown', loginNote: 'CLI 未提供只读登录态检查；配置有效不代表登录成功。', local };
  return { ok: true, ...healthCache };
}
function bind(p) {
  const dir = workspace(p), id = convId(p), args = ['bind', '--conv-id', id, '--workspace', dir, '--model', String(p.model || lib.DEFAULT_MODEL), '--permission', String(p.permissionMode || p.permission || lib.DEFAULT_PERMISSION)];
  if (p.sessionId) { validateSessionDirectory(currentSession(p.sessionId)); args.push('--session', String(p.sessionId)); }
  if (yes(p.forceResume)) args.push('--force-resume');
  const result = runCommand(args), session = currentSession(result.binding.sessionId), summary = summarizeSession(session, config());
  const b = result.binding;
  const message = normalizeMessage(['/kimi [表单已选] [控制台已同步]', `项目：${b.projectName}`, `路径：${b.workspace}`, `模型：${b.model}（${result.model.kind}）`, `权限：${b.permissionMode}`, `会话ID：${b.sessionId || '新开独立会话'}`, '模式：kimi', yes(p.forceResume) && b.sessionId ? '强制续聊：是' : '', ...result.notices, ...result.warnings, '[最近历史对话上下文]', summary.text].filter(Boolean).join('\n'));
  return { ...result, summary, message };
}
function handoff(p) {
  const id = convId(p), state = lib.readStatus(), binding = lib.getConversation(state, id), dir = workspace({ workspace: p.workspace || binding?.workspace });
  const session = currentSession(Object.hasOwn(p, 'sessionId') ? p.sessionId : binding?.sessionId);
  validateSessionDirectory(session);
  if (session && !lib.sameDir(session.workDir || session.projectWorkDir, dir)) throw new Error('会话与工作区不一致');
  const packet = buildHandoff(session, p.sessionId === '' ? null : binding, dir, config());
  lib.updateStatus((s) => lib.clearConversation(s, id));
  return { ok: true, packet, message: packet.text };
}
function stop(p) {
  const dir = workspace(p), id = String(p.runId || '');
  const target = lib.activeRuns(lib.readStatus()).find((r) => lib.sameDir(r.workspace, dir) && (!id || r.runId === id));
  if (!target) return { ok: true, stopped: [], message: '没有正在运行的 Kimi 任务' };
  return runCommand(['stop', '--run-id', target.runId]);
}
const routes = { '/api/status': ['GET', status], '/api/options': ['GET', options], '/api/sessions': ['GET', sessions], '/api/diff': ['GET', (p) => ({ ok: true, ...lib.gitSnapshot(workspace(p)) })], '/api/health': ['GET', health], '/api/bind': ['POST', bind], '/api/handoff': ['POST', handoff], '/api/stop': ['POST', stop], '/healthz': ['GET', () => ({ ok: true })] };
const html = () => fs.readFileSync(path.join(here, 'index.html'), 'utf8');
async function safe(handler, p) { try { return await handler(p); } catch (e) { return { ...e.data, ok: false, error: e.message, ...(e.data ? { data: e.data } : {}) }; } }
async function start() {
  if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN && process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) {
    const { SidecarApp } = await import('sidecar_sdk');
    const app = new SidecarApp();
    app.page('/', html);
    for (const [route, [method, handler]] of Object.entries(routes)) app.api(route, (req) => safe(handler, params(req)), method);
    await app.run(); return;
  }
  if (process.env.KIMI_CONSOLE_STANDALONE !== '1') throw new Error('未检测到宿主环境；仅允许显式设置 KIMI_CONSOLE_STANDALONE=1 进行本地调试');
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/' && req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html()); return; }
    const route = routes[url.pathname];
    if (!route || route[0] !== req.method) { res.writeHead(404); res.end(); return; }
    try {
      let raw = ''; for await (const chunk of req) { raw += chunk; if (raw.length > 65536) throw new Error('请求过大'); }
      const p = { ...Object.fromEntries(url.searchParams), ...(raw ? JSON.parse(raw) : {}) };
      const result = await safe(route[1], p);
      res.writeHead(result.ok === false ? 400 : 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(result));
    } catch (e) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: e.message })); }
  });
  server.listen(Number(process.env.PORT || 18766), '127.0.0.1', () => console.error('[kimi-console] 本地调试服务已启动'));
}
start().catch((e) => { console.error(`[kimi-console] ${e.message}`); process.exitCode = 1; });
