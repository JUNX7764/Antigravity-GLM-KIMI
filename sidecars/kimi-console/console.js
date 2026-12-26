(() => {
'use strict';

const $ = (id) => document.getElementById(id);
const RICH_SELECT = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('appearance', 'base-select');
const DOCTOR_COMMAND = 'bash "$HOME/.gemini/config/plugins/kimi-collaborator/scripts/doctor.sh"';
const MAIN_CLOUD_MODEL = 'kimi-code/k3.1-pro';
const RUN_STATUS_TEXT = { done: '已完成', failed: '执行失败', stopped: '已停止', timeout: '已超时', starting: '启动中', running: '运行中', orphaned: '已结束（未监督）' };
const TAB_ORDER = ['config', 'task', 'diff'];
// 思考档位按钮的展示缩写：只改按钮文字，radio.value 始终保持原始档位值，
// 所以提交给 /api/bind 的值和未应用更改的判断都不受影响。
const EFFORT_LABELS = { medium: 'med' };
const TAB_IDS = { config: 'tab-config', task: 'tab-task', diff: 'tab-diff' };
const PANEL_IDS = { config: 'panel-config', task: 'panel-task', diff: 'panel-diff' };

const state = {
  workspace: '',
  convId: window.sidecar?.conversationId ? 'conv-' + String(window.sidecar.conversationId).replace(/^conv-/, '') : (window.sidecar ? '' : 'conv-standalone-debug'),
  models: [],
  binSignature: '',
  sessions: [],
  sessionOffset: 0,
  sessionHasMore: false,
  doctorCommand: DOCTOR_COMMAND,
  effortAvailabilityKey: '',
  effortDrafts: new Map(),
  knownSessions: new Map(),
  selected: '',
  submitting: false,
  initialized: false,
  status: null,
  statusRequest: 0,
  diffRequest: 0,
  diffScope: 'task',
  modelScope: 'all',
  logScope: 'all',
  diff: null,
  diffExpanded: false,
  health: null,
  conversationRequest: 0,
  previewRequest: 0,
  update: { info: null, baselineVersion: '', lastState: null, upgradeFrom: '', pollTimer: 0, request: 0 },
};

/* --------------------------------------------------------------- 小工具 */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function clear(node) {
  node.replaceChildren();
  return node;
}

function formatContext(size) {
  const n = Number(size) || 0;
  if (n <= 0) return '';
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(n % (1024 * 1024) ? 1 : 0)}M`;
  if (n >= 1024) return `${Math.round(n / 1024)}K`;
  return String(n);
}

function formatDuration(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  return `${Math.floor(m / 60)} 时 ${m % 60} 分`;
}

const relativeFormat = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' });
function relative(time) {
  if (!time) return '时间未知';
  const delta = time - Date.now();
  const minutes = Math.round(delta / 60000);
  if (Math.abs(minutes) < 60) return relativeFormat.format(minutes, 'minute');
  const hours = Math.round(delta / 3600000);
  if (Math.abs(hours) < 24) return relativeFormat.format(hours, 'hour');
  return relativeFormat.format(Math.round(delta / 86400000), 'day');
}

/* ----------------------------------------------------------------- 反馈 */

let noticeTimer = 0;
function notice(text, tone = 'info') {
  const box = $('notice');
  clearTimeout(noticeTimer);
  box.textContent = text || '';
  box.dataset.tone = tone;
  $('noticeClose').hidden = !(text && tone === 'error');
  // 成功提示 3.5 秒后自动淡出清空；错误提示常驻，等用户手动关掉
  if (text && tone === 'success') noticeTimer = setTimeout(() => notice(''), 3500);
}

async function copy(text, message) {
  if (!text) { notice('没有可复制的内容', 'error'); return; }
  try {
    if (!navigator.clipboard?.writeText) throw new Error('当前环境不支持剪贴板');
    await navigator.clipboard.writeText(text);
    notice(message || '已复制', 'success');
  } catch {
    notice('复制失败，请手动选中文字复制', 'error');
  }
}

/* ----------------------------------------------------------------- 请求 */

const LEGACY_SIDECAR_HINT = '控制台后台尚未重启加载新版接口，请重启 Antigravity 或重载插件后再试';

/**
 * 读取响应体里的 JSON；不是 JSON（空响应、旧版侧车的纯文本 404 等）时返回 null，绝不抛解析错误。
 * 宿主的 sidecar.fetch 万一只提供 json()，就退回它并把解析失败同样吞成 null。
 */
async function readJson(response) {
  try {
    if (typeof response.text === 'function') {
      const text = await response.text();
      if (!text || !text.trim()) return null;
      return JSON.parse(text);
    }
    return await response.json();
  } catch {
    return null;
  }
}

async function api(route, options = {}) {
  const fetcher = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : window.fetch.bind(window);
  let response;
  try {
    response = await fetcher(route, options);
  } catch {
    throw new Error('无法连接控制台后台，请确认侧车正在运行后重试');
  }
  const data = await readJson(response);
  // 旧版侧车对未知路由返回纯文本（如 404 Not found）：把 JSON 解析报错换成易懂的中文提示
  if (data === null || typeof data !== 'object') {
    const status = Number(response.status) || 0;
    if (status === 404) throw new Error(LEGACY_SIDECAR_HINT);
    throw new Error(`控制台后台返回了无法解析的响应${status ? `（HTTP ${status}）` : ''}，请重启 Antigravity 或重载插件后再试`);
  }
  if (!response.ok || !data.ok) {
    const error = new Error(data.error || '请求失败');
    error.code = data.blocked?.code;
    throw error;
  }
  return data;
}

function query(extra = {}) {
  return new URLSearchParams({ workspace: state.status?.workspace || state.workspace, convId: state.convId, ...extra }).toString();
}

async function post(route, data) {
  return api(route, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Kimi-Console-Request': '1' }, body: JSON.stringify({ workspace: state.status?.workspace || state.workspace, convId: state.convId, ...data }) });
}

/* ----------------------------------------------------------------- 标签页 */

/*__TEAM__*/
// A pre-collaboration server may hot-read this HTML and JS without inserting team.js.
if (typeof syncTeamForm !== 'function' || typeof renderModels !== 'function' || typeof paintRun !== 'function') {
  const message = el('main', 'main', LEGACY_SIDECAR_HINT + '。');
  message.setAttribute('role', 'alert');
  document.querySelector('.app').replaceChildren(el('h1', 'topbar', 'Kimi 控制台'), message);
  return;
}

/*__STORAGE__*/

function selectTab(name, focus = false) {
  // 键盘方向键按 state.tab 定位，必须和实际选中项保持一致
  state.tab = name;
  for (const key of TAB_ORDER) {
    const tab = $(TAB_IDS[key]);
    const panel = $(PANEL_IDS[key]);
    const selected = key === name;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    panel.hidden = !selected;
    if (selected && focus) tab.focus();
  }
  if (name === 'task') { refreshTeam(true); updateLatest(); loadConversation(); }
  if (name === 'diff' && !state.diff) loadDiff().catch((e) => notice(e.message, 'error'));
}

/*__CONFIGURATION__*/

/*__RUN_PANEL__*/

/*__CONVERSATION__*/

/* ------------------------------------------------------------------ 预览 */

function openDialog(dialog) {
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
}

function bindDialogDismiss(dialog) {
  // closedby="any" 由浏览器处理；老浏览器用指针事件补一个点击外部关闭
  if ('closedBy' in dialog) return;
  let armed = false;
  dialog.addEventListener('pointerdown', (event) => { armed = event.target === dialog; });
  dialog.addEventListener('pointerup', (event) => {
    if (armed && event.target === dialog) dialog.close('');
    armed = false;
  });
}

async function openPreview(id, title) {
  const dialog = $('previewDialog');
  const body = $('previewBody');
  $('previewTitle').textContent = title || '会话预览';
  clear(body).append(el('p', 'hint', '正在加载…'));
  openDialog(dialog);
  const request = ++state.previewRequest;
  try {
    const data = await api('/api/session-preview?' + new URLSearchParams({ id, turns: '6' }));
    if (request !== state.previewRequest) return;
    renderTurns(body, data);
  } catch (e) {
    if (request !== state.previewRequest) return;
    clear(body).append(el('p', 'hint hint-warning', e.message));
  }
}

/*__UPDATES__*/

/*__CHANGES__*/

/* ------------------------------------------------------------------ 状态 */

function paintStatus(data, refreshAll) {
  // 非 Git 任务的空数组只是占位，展示层用 null 区分未统计与确实为零。
  for (const run of [data.activeRun, data.lastRun]) {
    if (run?.git?.isRepo === false || run?.git?.statusUnavailable) run.git.changedFiles = null;
  }
  const previous = state.status;
  const finished = !!previous && ((!data.activeRun && !!previous.activeRun)
    || (!!data.lastRun && data.lastRun.runId !== previous.lastRun?.runId));
  const bindingChanged = !!previous?.binding !== !!data.binding
    || (previous?.binding?.sessionId || '') !== (data.binding?.sessionId || '')
    || previous?.binding?.workspace !== data.binding?.workspace;
  const directoryChanged = !!previous && previous.workspace !== data.workspace;
  const revisionChanged = previous?.binding?.revision !== data.binding?.revision;
  if (previous?.binding && !data.binding) { state.initialized = false; state.effortDrafts.clear(); }
  if ((directoryChanged || revisionChanged) && $('teamDialog').open) $('teamDialog').close();
  if (directoryChanged) {
    ++sessionRequest; ++state.diffRequest;
    state.sessions = []; state.knownSessions.clear(); state.diff = null;
    state.sessionOffset = 0; state.sessionHasMore = false; $('sessionsMore').hidden = true;
    renderDiff(); renderSessions();
  }
  // 背景同步只跟随尚未编辑的选择，权限和跨模型确认不能越过一次重新绑定。
  const before = effectiveConfig();
  const followBinding = bindingChanged && state.selected === before.sessionId;
  const followModel = $('model').value === before.model;
  state.status = data;
  setStorageVisibility();
  const base = effectiveConfig();
  const permissionChanged = before.permission !== base.permission ||
    previous?.cliCapabilities?.promptAcceptsPermissionFlags !== data.cliCapabilities?.promptAcceptsPermissionFlags;
  if (bindingChanged || revisionChanged || permissionChanged ||
      previous?.binding?.forceResumeApproval?.id !== data.binding?.forceResumeApproval?.id) clearConfirmations();
  $('workspace').textContent = '当前工作目录：' + data.workspace;
  $('workspace').title = data.workspace + '（点击复制）';
  if (data.workspaceExists === false) notice('当前绑定的工作目录不存在，请选择有效会话或解除绑定。', 'error');
  const operation = data.projectOperation;
  $('lock').textContent = operation ? (operation === 'apply' ? '应用中' : '清理中')
    : data.activeRun ? '运行中' : data.binding ? '已锁定' : '未锁定';
  $('lock').dataset.tone = data.activeRun || operation ? 'running' : data.binding ? 'locked' : 'idle';
  if (!state.initialized || permissionChanged || revisionChanged || bindingChanged) {
    const radio = document.querySelector(`input[name="permission"][value="${base.permission}"]`);
    if (radio) radio.checked = true;
  }
  if (!state.initialized && state.models.length) {
    renderModels(base.model);
    selectSession(data.binding?.sessionId);
    state.initialized = true;
    modelChanged();
  } else {
    if (followBinding) selectSession(base.sessionId);
    if (followModel && before.model !== base.model) {
      renderModels(base.model);
      modelChanged();
    }
  }
  if (!previous || revisionChanged || bindingChanged || directoryChanged || refreshAll && !teamDirty()) syncTeamForm();
  refreshTeam();
  checkMismatch();
  paintRun(data);
  if (data.health) paintHealth(data.health);
  const sessionId = data.activeRun?.sessionId || data.teams?.find(t=>t.runId===data.binding?.towerRunId)?.sessionId || data.binding?.sessionId || (!data.binding && data.lastRun?.sessionId) || '';
  const run = data.activeRun || ((!data.binding || (sessionId && data.lastRun?.sessionId === sessionId)) ? data.lastRun : null);
  const runId = run?.runId || '';
  const changed = directoryChanged || activity.session !== sessionId || activity.runId !== runId || !previous;
  if (changed) resetActivity(sessionId, runId);
  paintUsage();
  renderLogs(run);
  if (changed || finished || refreshAll) loadConversation(true);
  else if (data.activeRun && state.tab === 'task' && !activity.turnId) loadConversation();
  renderContext();
  return { finished, bindingChanged, directoryChanged };
}

async function poll(refreshAll = false) {
  if (window.sidecar && (!state.workspace || !state.convId)) return;
  clearTimeout(pollTimer);
  const request = ++state.statusRequest;
  try {
    const data = await api('/api/status?' + query({ workspace: state.workspace }));
    if (request !== state.statusRequest) return;
    const signature = data.cliCapabilities?.binSignature;
    if (signature && state.binSignature && signature !== state.binSignature) {
      await loadOptions();
      if (request !== state.statusRequest) return;
    }
    const hadStatus = !!state.status;
    const previousRun = state.status?.activeRun;
    const latestApply = status => status?.teams?.reduce((time, t) => Math.max(time, t.appliedAt || 0), 0) || 0;
    const applied = state.status?.workspace === data.workspace && latestApply(data) > latestApply(state.status);
    if (state.status?.workspace !== data.workspace || applied) {
      state.diffScope = applied ? 'all' : 'task';
      document.querySelector('input[name="diffScope"][value="' + state.diffScope + '"]').checked = true;
    }
    // 后台任务只更新标签上的状态，不替用户切页。
    const { finished, bindingChanged, directoryChanged } = paintStatus(data, refreshAll);
    if (refreshAll || !hadStatus || finished || applied || bindingChanged || directoryChanged || (!!previousRun !== !!data.activeRun)) loadDiff().catch((e) => notice(e.message, 'error'));
    if (refreshAll || !hadStatus || finished || bindingChanged) loadSessions(false, true).catch((e) => notice(e.message, 'error'));
  } catch (e) {
    if (request === state.statusRequest) notice(e.message, 'error');
  } finally {
    if (request === state.statusRequest) schedulePoll(state.status?.activeRun ? 1000 : 5000);
  }
}

async function refresh() {
  try {
    if (window.sidecar && !state.workspace) {
      setWorkspace(await window.sidecar.getWorkspaceUris?.());
      return;
    }
    if (!state.convId) throw new Error('无法获取当前对话，请在 Antigravity 对话中重新打开控制台');
    await loadOptions();
    api('/api/health').then(paintHealth).catch((e) => notice(e.message, 'error'));
    await poll(true);
  } catch (e) {
    notice(e.message, 'error');
  }
}

let optionsRequest = 0;
async function loadOptions() {
  const request = ++optionsRequest;
  const data = await api('/api/options');
  if (request !== optionsRequest) return;
  const previous = state.initialized ? $('model').value : '';
  const previousEffort = effort();
  const previousRoute = currentModel()?.route;
  state.binSignature = data.binSignature || '';
  state.doctorCommand = typeof data.doctorCommand === 'string' && data.doctorCommand ? data.doctorCommand : DOCTOR_COMMAND;
  state.models = data.models;
  teamOptions(data);
  if (!state.models.length) throw new Error('没有可用模型，请在 config.toml 中配置模型后刷新');
  const local = data.models.filter((m) => m.isLocal).length;
  $('modelStats').textContent = `云端 ${data.models.length - local} 个 · 本地 ${local} 个`;
  renderModels(previous || data.defaultModel);
  if (currentModel()?.route !== previousRoute) clearConfirmations();
  if (previous && previous === $('model').value) {
    renderEfforts(previousEffort);
    renderQuickPicks();
    renderLocalNote();
    checkMismatch();
  } else modelChanged();
}

async function deliver(message, completed) {
  try {
    if (window.sidecar) {
      await window.sidecar.agent.sendMessage(message);
      notice('已发送到当前对话', 'success');
    } else {
      await navigator.clipboard.writeText(message);
      notice('独立调试：消息已复制到剪贴板', 'success');
    }
  } catch {
    const reason = window.sidecar ? '消息未能发送到对话' : '无法自动复制到剪贴板';
    notice(`${completed}，${reason}`, 'error');
    $('deliveryReason').textContent = `${completed}，${reason}。请复制以下内容，粘贴到 Antigravity 对话中。`;
    $('deliveryText').value = message;
    $('copyDelivery').textContent = '复制全文';
    openDialog($('deliveryDialog'));
    $('deliveryText').select();
  }
}

async function action(button, task) {
  const submitting = [ $('apply'), $('handoff'), $('continueRun') ].includes(button);
  if (submitting) {
    if (state.submitting) return;
    state.submitting = true;
    checkMismatch();
  }
  button.disabled = true;
  const inTeamDialog = $('teamDialog').contains(button);
  if (inTeamDialog) teamError();
  else notice('处理中…');
  try {
    await task();
  } catch (e) {
    if (button === $('apply') && execution() === 'tower' && ['TOWER_WORKSPACE', 'WORKSPACE_NOT_FOUND'].includes(e.code)) checkTowerRepo();
    if (button === $('apply') && ['MODEL_ROUTE_CHANGED', 'BINDING_CHANGED', 'RESUME_APPROVAL_CHANGED', 'SESSION_MODEL_MISMATCH'].includes(e.code)) {
      clearConfirmations();
      await refresh();
    }
    if (inTeamDialog && $('teamDialog').open && button.isConnected) teamError(e.message);
    else notice(e.message, 'error');
  } finally {
    if (submitting) state.submitting = false;
    button.disabled = false;
    checkMismatch();
  }
}

function modelChanged() {
  clearConfirmations();
  renderEfforts();
  renderQuickPicks();
  renderLocalNote();
  renderSessions();
  checkMismatch();
}

function setWorkspace(uris) {
  const uri = Array.isArray(uris) ? uris[0] : '';
  try {
    state.workspace = uri?.startsWith('file:') ? decodeURIComponent(new URL(uri).pathname) : (uri || '');
  } catch {
    state.workspace = '';
  }
  clearTimeout(searchTimer);
  clearTimeout(pollTimer);
  notice('');
  ++sessionRequest;
  ++state.statusRequest;
  ++state.diffRequest;
  ++state.previewRequest;
  if ($('previewDialog').open) $('previewDialog').close();
  if ($('teamDialog').open) $('teamDialog').close();
  if ($('stopConfirmDialog').open) $('stopConfirmDialog').close('');
  state.initialized = false;
  selectSession('');
  state.sessions = [];
  state.sessionOffset = 0; state.sessionHasMore = false; $('sessionsMore').hidden = true;
  $('showAll').checked = false;
  $('search').value = '';
  $('searchClear').hidden = true;
  $('searchCount').textContent = '';
  $('workspace').textContent = '正在获取工作区…';
  $('workspace').title = '';
  $('lock').textContent = '读取中';
  $('lock').dataset.tone = 'idle';
  state.status = null;
  setStorageVisibility();
  resetTowerRepo();
  refreshTeam();
  state.diff = null;
  state.diffExpanded = false;
  state.knownSessions.clear();
  state.effortDrafts.clear();
  resetActivity('', '');
  renderLogs(null);
  paintRun({});
  renderDiff();
  renderSessions();
  checkMismatch();
  if (window.sidecar && !state.workspace) {
    notice('未获取到工作区，请先在 Antigravity 中打开项目', 'error');
    return;
  }
  refresh();
}

/* ------------------------------------------------------------------ 事件 */

function bindEvents() {
  for (const key of TAB_ORDER) $(TAB_IDS[key]).addEventListener('click', () => selectTab(key));
  document.querySelector('.tablist').addEventListener('keydown', (event) => {
    const index = TAB_ORDER.indexOf(state.tab);
    let next = -1;
    if (event.key === 'ArrowRight') next = (index + 1) % TAB_ORDER.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + TAB_ORDER.length) % TAB_ORDER.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = TAB_ORDER.length - 1;
    else return;
    event.preventDefault();
    selectTab(TAB_ORDER[next], true);
  });

  $('model').addEventListener('change', modelChanged);
  // 思考档位不在 modelChanged 里重绘，但它会改变草稿脏态，必须自己刷新摘要条
  $('effort').addEventListener('change', () => { state.effortDrafts.set(currentModel()?.alias, effort()); checkMismatch(); });
  $('keepEffort').addEventListener('click', () => {
    const original = $('effort').querySelector('input[value="default"]');
    original?.click();
    original?.focus();
  });
  for (const id of ['newEffortSession', 'newModelSession']) $(id).addEventListener('click', () => {
    selectSession('');
    checkMismatch();
    $('apply').focus();
  });
  for (const input of document.querySelectorAll('input[name="modelScope"]')) {
    input.addEventListener('change', () => {
      state.modelScope = input.value;
      renderModels();
      renderQuickPicks();
    });
  }
  for (const input of document.querySelectorAll('input[name="permission"]')) input.addEventListener('change', renderContext);
  for (const input of document.querySelectorAll('input[name="logScope"]')) {
    input.addEventListener('change', () => {
      state.logScope = input.value;
      renderLogs(state.status?.activeRun || state.status?.lastRun || null);
    });
  }
  $('force').addEventListener('change', checkMismatch);
  $('confirmAuto').addEventListener('change', checkMismatch);

  $('useSessionModel').addEventListener('click', () => {
    const wanted = state.selected;
    const alias = state.knownSessions.get(wanted)?.lastModel?.alias;
    if (!alias) return;
    renderModels(alias);
    selectSession(wanted);
    modelChanged();
    notice(`已切回 ${alias}，并恢复选中该会话`, 'success');
  });

  $('revertDraft').addEventListener('click', () => {
    state.effortDrafts.clear();
    const base = effectiveConfig();
    syncTeamForm();
    if (base.model) renderModels(base.model);
    const radio = document.querySelector(`input[name="permission"][value="${base.permission}"]`);
    if (radio) radio.checked = true;
    selectSession(base.sessionId);
    if (base.sessionId && !state.sessions.some((s) => s.id === base.sessionId)) {
      $('search').value = '';
      $('searchClear').hidden = true;
      $('showAll').checked = !state.knownSessions.get(base.sessionId)?.isCurrentProject;
      loadSessions().catch((e) => notice(e.message, 'error'));
    }
    modelChanged();
    notice('已还原到当前生效配置', 'success');
  });

  $('sessionsMore').addEventListener('click', () => loadSessions(true).catch((e) => notice(e.message, 'error')));
  $('search').addEventListener('input', () => {
    $('searchClear').hidden = !$('search').value;
    clearTimeout(searchTimer);
    ++sessionRequest;
    searchTimer = setTimeout(() => loadSessions().catch((e) => notice(e.message, 'error')), 180);
  });
  $('searchClear').addEventListener('click', () => {
    clearTimeout(searchTimer);
    $('search').value = '';
    $('searchClear').hidden = true;
    $('search').focus();
    loadSessions().catch((e) => notice(e.message, 'error'));
  });

  $('showAll').addEventListener('change', () => {
    if (!$('showAll').checked) {
      if (state.selected && !state.knownSessions.get(state.selected)?.isCurrentProject) selectSession(effectiveConfig().sessionId);
      state.sessions = state.sessions.filter((session) => session.isCurrentProject);
      renderSessions();
      checkMismatch();
    }
    loadSessions().catch((e) => notice(e.message, 'error'));
  });

  $('refresh').addEventListener('click', refresh);
  $('healthRecheck').addEventListener('click', recheckHealth);
  $('localRecheck').addEventListener('click', recheckHealth);
  $('copyDoctor').addEventListener('click', () => copy(state.doctorCommand, '已复制体检命令'));
  $('copyDelivery').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('deliveryText').value);
      $('copyDelivery').textContent = '已复制';
    } catch {
      $('deliveryText').select();
      $('copyDelivery').textContent = '已全选，请手动复制';
    }
  });
  $('noticeClose').addEventListener('click', () => notice(''));
  $('workspace').addEventListener('click', () => copy(state.status?.workspace || state.workspace, '已复制工作目录路径'));
  $('goConfig').addEventListener('click', () => selectTab('config'));
  $('reloadConversation').addEventListener('click', () => loadConversation(true));
  for (const input of document.querySelectorAll('input[name="activityScope"]')) {
    input.addEventListener('change', () => {
      activity.scope = input.value;
      renderActivity();
    });
  }
  $('activityRound').addEventListener('change', (event) => {
    activity.turnId = event.target.value;
    activity.data = null;
    $('taskLogs').open = false;
    renderLogs(activity.runId ? state.status?.activeRun || state.status?.lastRun : null);
    clear($('conversation')).append(el('p', 'hint', '正在读取这一轮…'));
    updateLatest();
    loadConversation(true);
  });
  $('activityLatest').addEventListener('click', () => {
    $('main').scrollTop = $('taskLogs').open
      ? $('main').scrollTop + $('conversation').getBoundingClientRect().bottom - $('main').getBoundingClientRect().bottom
      : $('main').scrollHeight;
  });
  $('main').addEventListener('scroll', updateLatest, { passive: true });
  new ResizeObserver(updateLatest).observe($('conversation'));
  $('copyLogs').addEventListener('click', () => {
    const run = state.status?.activeRun || state.status?.lastRun;
    copy((run?.logs || []).map((l) => logEntry(l).text).join('\n'), '已复制日志');
  });
  $('copyError').addEventListener('click', () => copy($('runDiagnosticsText').textContent, '已复制报错'));
  $('runChangesDiff').addEventListener('click', () => {
    state.diffScope = 'all';
    document.querySelector('input[name="diffScope"][value="all"]').checked = true;
    selectTab('diff', true);
    loadDiff().catch(e => notice(e.message, 'error'));
  });
  $('diffScopes').addEventListener('change', e => {
    state.diffScope = e.target.value;
    loadDiff().catch(err => notice(err.message, 'error'));
  });
  $('extendRun').addEventListener('click', () => action($('extendRun'), async () => {
    const run = state.status.activeRun;
    await post('/api/extend', { runId: run.runId, deadlineAt: run.deadlineAt });
    await poll();
    notice('已延长 15 分钟', 'success');
  }));
  $('continueRun').addEventListener('click', () => action($('continueRun'), async () => {
    const run = state.status.lastRun;
    const result = await post('/api/continue', { runId: run.runId });
    if (run.runId !== state.status?.lastRun?.runId || run.convId !== state.convId) throw new Error('当前任务已变更');
    await deliver(result.message, '已生成继续任务指令');
  }));
  $('diffRefresh').addEventListener('click', () => loadDiff().catch((e) => notice(e.message, 'error')));
  $('diffToggleAll').addEventListener('click', () => {
    state.diffExpanded = !state.diffExpanded;
    for (const details of $('diffFiles').querySelectorAll('details')) details.open = state.diffExpanded;
    $('diffToggleAll').textContent = state.diffExpanded ? '全部折叠' : '全部展开';
    $('diffToggleAll').setAttribute('aria-expanded', String(state.diffExpanded));
  });

  $('apply').addEventListener('click', () => action($('apply'), async () => {
    if (!state.convId) throw new Error('无法获取当前对话 ID');
    if (window.sidecar && !state.workspace) throw new Error('未获取到工作区，请先在 Antigravity 中打开项目');
    if (execution()!=='normal' && (!$('concurrency').reportValidity() || !$('teamBudget').reportValidity())) throw Error('请核对并发和预算。');
    if (execution() === 'tower' && (!checkedRepo || state.selected || state.status?.activeRun))
      throw Error('请核对 Tower 执行目录、独立会话和运行状态。');
    const result = await post('/api/bind', {
      ...teamForm(),
      towerBase: execution() === 'tower' ? towerBase : undefined,
      workspace: execution() === 'tower' ? checkedRepo : targetWorkspace(), model: $('model').value, modelRoute: currentModel()?.route,
      // 隐藏的默认值可能已被另一对话更新。只有明确操作后才覆盖目标项目的权限。
      permissionMode: $('permissionSelector').hidden && !$('confirmAuto').checked ? undefined : permission(),
      effort: effortUnavailableReason() ? '' : effort(),
      sessionId: state.selected, bindingRevision: bindingRevision(),
      forceResume: $('force').checked, resumeApprovalId: boundResumeApprovalId(),
    });
    state.effortDrafts.clear();
    ++state.statusRequest;
    await poll();
    await deliver(result.message, '配置已保存');
  }));

  $('handoff').addEventListener('click', () => action($('handoff'), async () => {
    if (!state.convId) throw new Error('无法获取当前对话 ID');
    if (window.sidecar && !state.workspace) throw new Error('未获取到工作区，请先在 Antigravity 中打开项目');
    const result = await post('/api/handoff', { workspace: targetWorkspace(), sessionId: state.selected, bindingRevision: bindingRevision() });
    ++state.statusRequest;
    await poll();
    await deliver(result.message, '已解除绑定');
  }));

  $('stop').addEventListener('click', () => {
    const dialog = $('stopConfirmDialog');
    const runId = state.status?.activeRun?.runId;
    if (!runId) return;
    dialog.dataset.runId = runId;
    dialog.returnValue = '';
    openDialog(dialog);
  });
  $('stopConfirmDialog').addEventListener('close', () => {
    const dialog = $('stopConfirmDialog');
    if (dialog.returnValue !== 'stop') return;
    const runId = dialog.dataset.runId;
    if (!runId || runId !== state.status?.activeRun?.runId) {
      notice('原任务已结束或已切换，未停止其他任务。', 'success');
      return;
    }
    action($('stop'), async () => {
      const result = await post('/api/stop', { runId });
      notice(result.message, 'success');
      await poll();
    });
  });

  bindDialogDismiss($('previewDialog'));
  bindDialogDismiss($('stopConfirmDialog'));
  bindDialogDismiss($('updateDialog'));

  $('versionTrigger').addEventListener('click', () => { openUpdateDialog(); });
  $('updateDialog').addEventListener('close', stopUpdatePolling);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(pollTimer);
    else schedulePoll(0);
  });
}

/* ------------------------------------------------------------------ 启动 */

let pollTimer;
function schedulePoll(delay) {
  clearTimeout(pollTimer);
  if (!document.hidden && state.models.length) pollTimer = setTimeout(poll, delay);
}

state.tab = 'config';
state.update.baselineVersion = ($('versionText').textContent || '').replace(/^v/i, '').trim();
bindEvents();
selectTab('config');
(async () => {
  try {
    if (window.sidecar?.getWorkspaceUris) {
      try {
        setWorkspace(await window.sidecar.getWorkspaceUris());
      } catch {
        setWorkspace([]);
      }
    } else {
      setWorkspace([]);
    }
    if (window.sidecar?.onWorkspaceChange) window.sidecar.onWorkspaceChange(setWorkspace);
  } catch (e) {
    notice(e.message, 'error');
  }
  // 静默查一次更新（走 24 小时缓存），不阻塞主界面加载，也不主动弹窗
  silentUpdateCheck();
})();
})();
