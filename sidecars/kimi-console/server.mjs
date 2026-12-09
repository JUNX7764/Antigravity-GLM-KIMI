import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as lib from '../../skills/kimi/scripts/kimi-lib.mjs';
import * as updateCheck from '../../skills/kimi/scripts/update-check.mjs';
import * as updatePlugin from '../../skills/kimi/scripts/update-plugin.mjs';
import { summarizeSession, buildHandoff, normalizeMessage } from './handoff.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const runner = path.resolve(here, '../../skills/kimi/scripts/run-kimi.mjs');
const updater = path.resolve(here, '../../skills/kimi/scripts/update-plugin.mjs');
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
  const signature = lib.kimiBinSignature();
  if (status.cliCapabilities?.binSignature === signature) return status.cliCapabilities;
  if (!capabilityCache || capabilityCache.binSignature !== signature) capabilityCache = lib.getCliCapabilities({ status, timeoutMs: 5000 });
  return capabilityCache;
}
function options() {
  const c = config();
  const groups = Object.values(c.models.reduce((out, model) => {
    (out[model.provider] ||= { provider: model.provider, models: [] }).models.push(model);
    return out;
  }, {}));
  return { ok: true, groups, models: c.models, defaultModel: lib.DEFAULT_MODEL, defaultPermission: lib.DEFAULT_PERMISSION, permissions: lib.PERMISSION_MODES, thinkingEffort: c.thinkingEffort || null, warnings: c.warnings };
}
function sessions(p) {
  const c = config(), dir = workspace(p), query = String(p.q || '').toLowerCase();
  const result = lib.listKimiSessions({ all: true, limit: 0, timeoutMs: 4000 });
  // 先按目录范围过滤，再补摘要：只有可能被展示的会话才去读 wire.jsonl
  const items = result.sessions.filter((s) => {
    const w = s.workDir || s.projectWorkDir;
    if (w && /(?:^|[\\/])scratch\.tmp(?:[\\/]|$)/.test(w) && !fs.existsSync(w)) return false;
    return yes(p.all) || (!!w && lib.sameDir(w, dir));
  }).map((s) => {
    const w = s.workDir || s.projectWorkDir;
    const sessionDir = s.sessionDir || lib.findSessionDir(s.id);
    // 标题与上次提问都为空时才去读 wire.jsonl 头部取首句摘要，避免列表里只剩一串 session ID；
    // 有标题的会话一律不读，读不到也不编造，前端会退回显示会话 ID。
    const summary = !s.title && !s.lastPrompt ? lib.readFirstUserPrompt(sessionDir) : '';
    return { ...s, ...(summary ? { lastPrompt: summary, summaryFromWire: true } : {}), isCurrentProject: !!w && lib.sameDir(w, dir), workDirExists: directoryExists(w), lastModel: lib.resolveSessionModel(sessionDir, c) };
  }).filter((s) => {
    const w = s.workDir || s.projectWorkDir;
    return !query || [s.title, s.lastPrompt, s.id, w].some((x) => String(x || '').toLowerCase().includes(query));
  });
  items.sort((a, b) => Number(b.isCurrentProject) - Number(a.isCurrentProject) || (b.updatedAt || 0) - (a.updatedAt || 0));
  return { ok: true, sessions: items, source: result.source };
}
function requestedConvId(p) { return lib.normalizeConvId(p.convId || p.conversationId || p.conv); }
// 多对话隔离：带 convId 时只看本对话的任务，以及没有 convId 的终端手动同工作区任务；绝不回退到别的对话
function belongsToConv(run, wanted) {
  if (!wanted) return true;
  const runConv = lib.normalizeConvId(run?.convId);
  return !runConv || runConv === wanted;
}
function status(p) {
  const dir = workspace(p);
  let state = lib.readStatus();
  // 监督进程已退出的任务在这里主动收口，避免控制台长期挂着“运行中”
  if (lib.activeRuns(state).some((r) => { const pid = r.supervisorPid || r.pid; return !pid || !lib.isPidAlive(pid); })) {
    lib.reconcileRuns();
    state = lib.readStatus();
  }
  const wanted = requestedConvId(p);
  const binding = lib.getConversation(state, wanted);
  const runs = lib.activeRuns(state).filter((r) => lib.sameDir(r.workspace, dir) && belongsToConv(r, wanted)).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  const activeRun = runs[0] || null;
  const lastRun = Object.values(state.runs).filter((r) => lib.sameDir(r.workspace, dir) && !['starting','running'].includes(r.status) && belongsToConv(r, wanted)).sort((a,b) => (b.finishedAt || 0) - (a.finishedAt || 0))[0] || (state.lastRun && lib.sameDir(state.lastRun.workspace, dir) && belongsToConv(state.lastRun, wanted) ? state.lastRun : null);
  const run = activeRun || lastRun;
  const elapsedSeconds = activeRun ? Math.max(0, Math.floor((Date.now() - (activeRun.startedAt || Date.now())) / 1000)) : (run?.durationS || 0);
  let cfg = null;
  try { cfg = config(); } catch { cfg = null; }
  return { ok: true, workspace: dir, binding, defaults: lib.getWorkspaceDefault(state, dir, cfg), activeRun, lastRun, elapsedSeconds, cliCapabilities: capabilities(state), health: healthCache };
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
  if (p.effort) args.push('--effort', String(p.effort));
  if (p.sessionId) { validateSessionDirectory(currentSession(p.sessionId)); args.push('--session', String(p.sessionId)); }
  if (yes(p.forceResume)) args.push('--force-resume');
  const result = runCommand(args), session = currentSession(result.binding.sessionId), summary = summarizeSession(session, config());
  const b = result.binding;
  // 思考档位只在模型支持且确实有生效值时才输出，避免多出空行
  const effortLine = result.effort ? `思考档位：${result.effort}` : '';
  const message = normalizeMessage(['/kimi [表单已选] [控制台已同步]', `项目：${b.projectName}`, `路径：${b.workspace}`, `模型：${b.model}（${result.model.kind}）`, `权限：${b.permissionMode}`, effortLine, `会话ID：${b.sessionId || '新开独立会话'}`, '模式：kimi', yes(p.forceResume) && b.sessionId ? '强制续聊：是' : '', ...result.notices, ...result.warnings, '[最近历史对话上下文]', summary.text].filter(Boolean).join('\n'));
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
  const dir = workspace(p), id = String(p.runId || ''), wanted = requestedConvId(p);
  const candidates = lib.activeRuns(lib.readStatus()).filter((r) => lib.sameDir(r.workspace, dir)).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  if (id) {
    const exact = candidates.find((r) => r.runId === id);
    if (exact && !belongsToConv(exact, wanted)) throw new Error('该任务属于其他对话，无法在当前对话停止；请到发起它的那条对话里停止，或改用终端 stop 命令。');
    if (!exact) return { ok: true, stopped: [], message: '没有正在运行的 Kimi 任务' };
    return runCommand(['stop', '--run-id', exact.runId]);
  }
  const target = candidates.find((r) => belongsToConv(r, wanted));
  if (!target) return { ok: true, stopped: [], message: '没有正在运行的 Kimi 任务' };
  return runCommand(['stop', '--run-id', target.runId]);
}
// ---------------------------------------------------------------------------
// 改动详情：/api/diff 在原有快照字段之上补充文件级增删行与 unified diff 预览
// ---------------------------------------------------------------------------

/** 所有文件补丁的总预算，超过就标记 truncated 并停止继续附加，避免大改动把面板拖卡。 */
const DIFF_PATCH_BUDGET = 128 * 1024;
/** 单个未跟踪文件最多读这么多字节做 + 行预览。 */
const UNTRACKED_READ_BUDGET = 32 * 1024;
/** 最多为多少个文件单独取补丁；超出的文件仍然统计行数，只是不带正文。 */
const DIFF_MAX_PATCH_FILES = 80;

/** git 在路径含特殊字符时会加引号并转义，这里还原成真实路径。 */
function unquoteGitPath(text) {
  const value = String(text || '');
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1).replace(/\\(.)/g, '$1');
  return value;
}

/** `--numstat` 的路径列可能是纯路径、`old => new` 或 `pre{old => new}post`，全部展开成候选路径。 */
function numstatPaths(raw) {
  const brace = /^(.*?)\{(.*?) => (.*?)\}(.*)$/.exec(raw);
  if (brace) {
    const [, head, from, to, tail] = brace;
    return from ? [`${head}${from}${tail}`, `${head}${to}${tail}`] : [`${head}${to}${tail}`];
  }
  const arrow = raw.indexOf(' => ');
  if (arrow > -1) return [raw.slice(0, arrow), raw.slice(arrow + 4)];
  return [raw];
}

function numstatMap(dir, base) {
  const map = new Map();
  const text = lib.gitCapture(dir, ['diff', '--numstat', ...base, '--', '.']);
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    const [addedRaw, deletedRaw, ...rest] = line.split('\t');
    const raw = rest.join('\t');
    if (!raw) continue;
    const binary = addedRaw === '-' || deletedRaw === '-';
    const entry = { added: binary ? 0 : Number(addedRaw) || 0, deleted: binary ? 0 : Number(deletedRaw) || 0, binary };
    for (const candidate of numstatPaths(raw)) {
      const key = unquoteGitPath(candidate);
      if (key && !map.has(key)) map.set(key, entry);
    }
  }
  return map;
}

/** 未跟踪文件没有 diff 可取：直接读内容生成 + 行预览；二进制（带 NUL 字节）跳过正文。 */
function untrackedPreview(dir, filePath) {
  let handle;
  try {
    const full = path.join(dir, filePath);
    const stat = fs.statSync(full);
    if (!stat.isFile()) return { binary: false, added: 0, deleted: 0, patch: '' };
    handle = fs.openSync(full, 'r');
    const length = Math.min(stat.size, UNTRACKED_READ_BUDGET);
    const buffer = Buffer.allocUnsafe(length);
    const read = length > 0 ? fs.readSync(handle, buffer, 0, length, 0) : 0;
    const head = buffer.subarray(0, read);
    if (head.includes(0)) return { binary: true, added: 0, deleted: 0, patch: '' };
    const lines = head.toString('utf8').split('\n');
    if (lines.at(-1) === '') lines.pop();
    const clipped = stat.size > UNTRACKED_READ_BUDGET;
    const patch = [
      '--- /dev/null',
      `+++ b/${filePath}`,
      `@@ -0,0 +1,${lines.length} @@`,
      ...lines.map((line) => `+${line}`),
      ...(clipped ? ['… 文件过大，仅预览前 32KB'] : []),
    ].join('\n');
    return { binary: false, added: lines.length, deleted: 0, patch };
  } catch {
    return { binary: false, added: 0, deleted: 0, patch: '' };
  } finally {
    if (handle !== undefined) { try { fs.closeSync(handle); } catch {} }
  }
}

/** `git status --short` 的两列状态压成单个字母：优先展示索引列（新增/删除/重命名），否则用工作区列。 */
function statusLetter(code) {
  const x = code[0] || ' ';
  const y = code[1] || ' ';
  if (x !== ' ' && x !== '?') return x.toUpperCase();
  if (y !== ' ') return y.toUpperCase();
  return '?';
}

function diff(p) {
  const dir = workspace(p);
  const snapshot = lib.gitSnapshot(dir);
  const empty = { ok: true, ...snapshot, summary: { files: 0, added: 0, deleted: 0 }, files: [], truncated: false };
  if (!snapshot.isRepo) return empty;
  const base = snapshot.head ? ['HEAD'] : ['--cached'];
  const stats = numstatMap(dir, base);
  const files = [];
  let remaining = DIFF_PATCH_BUDGET;
  let truncated = false;
  let patched = 0;
  for (const entry of lib.parseGitStatus(snapshot.status)) {
    const code = String(entry.code || '');
    if (code === '!!') continue;
    const filePath = entry.path;
    const untracked = code.includes('?');
    const stat = stats.get(filePath);
    const file = { status: statusLetter(code), path: filePath, added: stat?.added || 0, deleted: stat?.deleted || 0, binary: stat?.binary === true, patch: '' };
    if (!truncated && patched < DIFF_MAX_PATCH_FILES) {
      let patch = '';
      if (untracked) {
        const preview = untrackedPreview(dir, filePath);
        file.binary = preview.binary;
        file.added = preview.added;
        file.deleted = 0;
        patch = preview.patch;
      } else {
        patch = lib.gitCapture(dir, ['diff', ...base, '--', filePath]) || '';
        if (patch.startsWith('Binary files') || patch.startsWith('GIT binary patch')) file.binary = true;
      }
      patched += 1;
      if (patch.length <= remaining) { file.patch = patch; remaining -= patch.length; }
      else if (patch.length) truncated = true;
    } else {
      truncated = true;
    }
    files.push(file);
  }
  const summary = files.reduce((acc, file) => ({ files: acc.files + 1, added: acc.added + file.added, deleted: acc.deleted + file.deleted }), { files: 0, added: 0, deleted: 0 });
  return { ok: true, ...snapshot, summary, files, truncated };
}

/** 历史会话预览：只读最近几轮问答与工具调用，供控制台「预览」与当前对话记录使用。 */
function sessionPreview(p) {
  const id = String(p.id || '').trim();
  // 严格校验会话 ID：findSessionDir 会把 ID 拼进路径，非法值一律拒绝，防目录穿越
  if (!lib.isValidSessionId(id)) throw new Error('会话 ID 不合法');
  const session = lib.findSession(id, { timeoutMs: 3000 });
  if (!session) throw new Error('找不到所选历史会话');
  const sessionDir = session.sessionDir || lib.findSessionDir(id);
  const requested = Number.parseInt(String(p.turns ?? ''), 10);
  const maxTurns = Math.min(12, Math.max(1, Number.isFinite(requested) ? requested : 6));
  return {
    ok: true,
    id,
    title: session.title || '',
    workDir: session.workDir || session.projectWorkDir || '',
    updatedAt: session.updatedAt || null,
    lastModel: lib.resolveSessionModel(sessionDir, config()),
    turns: lib.readWireTurns(sessionDir, { maxTurns, maxChars: 1200 }),
  };
}

// ---------------------------------------------------------------------------
// 版本更新：静默检查（24 小时缓存）+ 手动强刷 + 脱离进程组的一键升级
// ---------------------------------------------------------------------------

function currentPluginVersion() {
  return updateCheck.readPluginManifest()?.version || '';
}

/** 仍在运行中的 Kimi 任务（先收口「监督进程已退出」的遗留任务，避免误判成忙）。 */
function busyKimiRuns() {
  let state = lib.readStatus();
  if (lib.activeRuns(state).some((r) => { const pid = r.supervisorPid || r.pid; return !pid || !lib.isPidAlive(pid); })) {
    lib.reconcileRuns();
    state = lib.readStatus();
  }
  return lib.activeRuns(state).filter((r) => { const pid = r.supervisorPid || r.pid; return !pid || lib.isPidAlive(pid); });
}

// 后台自动检查走缓存、失败静默；用户点版本号时带 force=1 强刷
async function update(p) {
  const result = await updateCheck.checkForUpdate({ force: yes(p.force) });
  return { ok: true, ...result, updateState: updatePlugin.collapseStaleStatus() };
}

async function updateStart(p) {
  const busy = busyKimiRuns();
  if (busy.length) {
    const error = new Error('当前有 Kimi 任务正在运行，请等待完成或停止后再升级');
    error.status = 409;
    error.data = { busy: busy.map((r) => ({ runId: r.runId, workspace: r.workspace })) };
    throw error;
  }
  const running = updatePlugin.collapseStaleStatus();
  if (updatePlugin.isUpdateRunning(running)) return { ok: true, alreadyRunning: true, state: running };

  const check = await updateCheck.checkForUpdate({ force: true });
  if (check.error) throw new Error(`无法获取最新版本信息：${check.error}`);
  const wanted = String(p.targetVersion || '').trim().replace(/^v/i, '');
  const target = wanted || check.latestVersion;
  if (!target) throw new Error('没有可升级的版本');
  if (!updateCheck.isVersionNewer(target, check.currentVersion)) throw new Error(`目标版本 v${target} 不高于当前版本 v${check.currentVersion || '未知'}`);
  if (check.latestVersion && target !== check.latestVersion) throw new Error('目标版本与最新版本不一致，请重新检查后再升级');
  const downloadUrl = String(p.downloadUrl || check.downloadUrl || '').trim();
  const sha256Url = String(p.sha256Url || check.sha256Url || '').trim();
  if (!downloadUrl) throw new Error('缺少下载地址');
  if (!updatePlugin.isAllowedUpdateUrl(downloadUrl) || (sha256Url && !updatePlugin.isAllowedUpdateUrl(sha256Url))) throw new Error('下载地址不在允许的域名白名单内');

  // 脱离当前进程组：侧车重启或面板关闭都不会打断升级；升级脚本自己写状态文件
  const args = [updater, '--target', target, '--url', downloadUrl];
  if (sha256Url) args.push('--sha256', sha256Url);
  const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore', env: process.env });
  child.unref();
  const state = updatePlugin.patchUpdateStatus({
    status: 'running', stage: 'preparing', message: '正在启动升级进程…', fromVersion: check.currentVersion,
    targetVersion: target, pid: child.pid, startedAt: Date.now(), finishedAt: null, error: '',
  });
  return { ok: true, state };
}

function updateStatus() {
  return { ok: true, state: updatePlugin.collapseStaleStatus(), currentVersion: currentPluginVersion() };
}

const routes = { '/api/status': ['GET', status], '/api/options': ['GET', options], '/api/sessions': ['GET', sessions], '/api/diff': ['GET', diff], '/api/session-preview': ['GET', sessionPreview], '/api/health': ['GET', health], '/api/update': ['GET', update], '/api/update/start': ['POST', updateStart], '/api/update/status': ['GET', updateStatus], '/api/bind': ['POST', bind], '/api/handoff': ['POST', handoff], '/api/stop': ['POST', stop], '/healthz': ['GET', () => ({ ok: true })] };

// 前端拆成 index.html / console.css / console.js 三个文件，这里读模板并内联成单文件，
// 宿主只注册 app.page('/', html)，独立调试也只需要一次 GET / 就能渲染。
const readAsset = (name) => fs.readFileSync(path.join(here, name), 'utf8');
const CSS_PLACEHOLDER = '/*__CONSOLE_CSS__*/';
const JS_PLACEHOLDER = '/*__CONSOLE_JS__*/';
const VERSION_PLACEHOLDER = '__PLUGIN_VERSION__';
function html() {
  const template = readAsset('index.html');
  if (!template.includes(CSS_PLACEHOLDER) || !template.includes(JS_PLACEHOLDER)) throw new Error('前端模板缺少内联占位符');
  // 用回调返回替换内容：直接传字符串会把 CSS/JS 里的 $&、$$ 当成替换模式转义掉
  return template
    .replace(CSS_PLACEHOLDER, () => readAsset('console.css'))
    .replace(JS_PLACEHOLDER, () => readAsset('console.js'))
    .replace(VERSION_PLACEHOLDER, () => currentPluginVersion() || '—');
}
// handler 抛出时把 HTTP 状态码一并带出去（例如升级被运行中任务拦截的 409）。
// 用 httpStatus 而不是 status：正常结果里 status 是 git status 文本，不能拿来当状态码。
async function safe(handler, p) { try { return await handler(p); } catch (e) { return { ...e.data, ok: false, error: e.message, ...(e.status ? { httpStatus: e.status } : {}), ...(e.data ? { data: e.data } : {}) }; } }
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
      res.writeHead(result.httpStatus || (result.ok === false ? 400 : 200), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(result));
    } catch (e) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: e.message })); }
  });
  server.listen(Number(process.env.PORT || 18766), '127.0.0.1', () => console.error('[kimi-console] 本地调试服务已启动'));
}
start().catch((e) => { console.error(`[kimi-console] ${e.message}`); process.exitCode = 1; });
