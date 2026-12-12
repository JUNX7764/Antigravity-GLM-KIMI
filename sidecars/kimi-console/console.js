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
  rejected: '',
  submitting: false,
  initialized: false,
  status: null,
  statusRequest: 0,
  diffRequest: 0,
  modelScope: 'all',
  logScope: 'all',
  diff: null,
  diffExpanded: false,
  health: null,
  conversationId: '',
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
  if (!response.ok || !data.ok) throw new Error(data.error || '请求失败');
  return data;
}

function query(extra = {}) {
  return new URLSearchParams({ workspace: state.status?.workspace || state.workspace, convId: state.convId, ...extra }).toString();
}

async function post(route, data) {
  return api(route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workspace: state.status?.workspace || state.workspace, convId: state.convId, ...data }) });
}

/* ----------------------------------------------------------------- 标签页 */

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
  if (name === 'diff' && !state.diff) loadDiff().catch((e) => notice(e.message, 'error'));
}

/* ------------------------------------------------------------------- 模型 */

function currentModel() {
  return state.models.find((m) => m.alias === $('model').value) || null;
}

function scopedModels() {
  if (state.modelScope === 'local') return state.models.filter((m) => m.isLocal);
  if (state.modelScope === 'cloud') return state.models.filter((m) => !m.isLocal);
  return state.models;
}

function buildOption(model) {
  const option = document.createElement('option');
  option.value = model.alias;
  const kind = model.isLocal ? '本地' : '云端';
  const context = formatContext(model.maxContextSize) || '上下文未知';
  if (RICH_SELECT) {
    // 富排版有独立列放云端/本地标签，不需要方括号；纯文本兜底才靠方括号区分
    option.append(el('span', 'opt-name', model.displayName || model.alias), el('span', 'opt-alias', model.alias), el('span', 'opt-tag', kind), el('span', 'opt-ctx', context));
  } else {
    option.textContent = `[${kind}] ${model.alias} · ${context}`;
  }
  return option;
}

function renderModels(preferred) {
  const select = $('model');
  const wanted = preferred !== undefined ? preferred : select.value;
  let list = scopedModels();
  // 当前已选模型永远留在列表里：筛掉它就把它补回最前面，避免选中项凭空消失
  if (wanted && !list.some((m) => m.alias === wanted)) {
    const pinned = state.models.find((m) => m.alias === wanted);
    if (pinned) list = [pinned, ...list];
  }
  const groups = new Map();
  for (const model of list) {
    if (!groups.has(model.provider)) groups.set(model.provider, []);
    groups.get(model.provider).push(model);
  }
  const children = [];
  if (RICH_SELECT) {
    const button = document.createElement('button');
    button.type = 'button';
    button.append(document.createElement('selectedcontent'));
    children.push(button);
  }
  for (const [provider, models] of groups) {
    const group = document.createElement('optgroup');
    group.label = provider;
    for (const model of models) group.append(buildOption(model));
    children.push(group);
  }
  select.replaceChildren(...children);
  if (wanted && list.some((m) => m.alias === wanted)) select.value = wanted;
}

function quickCandidates() {
  const picks = [];
  const add = (alias) => { if (alias && !picks.includes(alias) && state.models.some((m) => m.alias === alias)) picks.push(alias); };
  const data = state.status;
  if (data?.defaults?.remembered) add(data.defaults.model);
  else add(data?.binding?.model);
  add(MAIN_CLOUD_MODEL);
  add(state.models.find((m) => m.isLocal)?.alias);
  return picks.slice(0, 3);
}

function renderQuickPicks() {
  const box = $('quickPicks');
  const picks = quickCandidates();
  const current = $('model').value;
  box.replaceChildren(...picks.map((alias) => {
    const model = state.models.find((m) => m.alias === alias);
    const button = el('button', 'quick-pick', model?.displayName || alias);
    button.type = 'button';
    button.title = alias;
    button.setAttribute('aria-pressed', String(alias === current));
    button.addEventListener('click', () => {
      if ($('model').value === alias) return;
      // 先重建选项：当前筛选范围里没有这个模型时，直接赋值会静默失败
      renderModels(alias);
      modelChanged();
    });
    return button;
  }));
  box.hidden = picks.length === 0;
}

function renderLocalNote() {
  const model = currentModel();
  $('localModelWarning').hidden = !(model?.isLocal === true && state.health?.local === false);
}

/* --------------------------------------------------------------- 思考档位 */

function effortUnavailableReason() {
  const model = currentModel();
  return model?.effortUnavailableReason || state.knownSessions.get(state.selected)?.effortSessionReason || '';
}

function effortOptions() {
  const model = currentModel();
  const options = (Array.isArray(model?.supportEfforts) ? model.supportEfforts : []).map((v) => String(v || '').trim()).filter(Boolean);
  return options.length ? ['default', ...options.filter((v) => v !== 'default' && v.toLowerCase() !== 'off')] : [];
}

function effort() {
  return effortOptions().length ? (document.querySelector('input[name="effort"]:checked')?.value || '') : '';
}

function permission() {
  return state.status?.cliCapabilities?.promptAcceptsPermissionFlags === true ? (document.querySelector('input[name="permission"]:checked')?.value || 'auto') : 'auto';
}

// 优先回填当前模型的绑定或项目记忆；没有记录时沿用原档位。
function preferredEffort(options) {
  if (effortUnavailableReason()) return options.includes('default') ? 'default' : '';
  const alias = currentModel()?.alias;
  const candidates = [alias && state.status?.binding?.model === alias && state.status?.binding?.effort, alias && state.status?.defaults?.model === alias && state.status?.defaults?.effort];
  return candidates.map((v) => String(v || '').trim()).find((v) => options.includes(v)) || (options.includes('default') ? 'default' : '');
}

function renderEfforts(preserve = '') {
  const box = $('effort');
  const options = effortOptions();
  state.effortAvailabilityKey = `${currentModel()?.alias || ''}\0${effortUnavailableReason()}`;
  box.replaceChildren();
  $('effortChoices').hidden = true;
  $('effortHint').classList.remove('hint-warning');
  if (!state.models.length) {
    $('effortHint').textContent = '正在读取思考档位…';
    return;
  }
  if (!options.length) {
    const label = document.createElement('label');
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'effort';
    radio.disabled = true;
    radio.checked = true;
    label.append(radio, document.createTextNode('不支持'));
    box.append(label);
    box.dataset.disabled = 'true';
    box.setAttribute('aria-disabled', 'true');
    $('effortHint').textContent = effortUnavailableReason() || '当前模型不支持切换思考档位';
    return;
  }
  box.dataset.disabled = 'false';
  box.removeAttribute('aria-disabled');
  const rememberedDraft = state.effortDrafts.get(currentModel()?.alias);
  const selected = effortUnavailableReason() ? 'default' : options.includes(preserve) ? preserve : options.includes(rememberedDraft) ? rememberedDraft : preferredEffort(options);
  for (const value of options) {
    const label = document.createElement('label');
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'effort';
    radio.value = value;
    radio.checked = value === selected;
    const shown = value === 'default' ? '沿用原档位' : (EFFORT_LABELS[value] || value);
    if (shown !== value) label.title = value;
    label.append(radio, document.createTextNode(shown));
    box.append(label);
  }
}

// Show all declared choices. Only the user may decide to leave a conversation.
function updateEffortHint() {
  const selected = effort();
  if (!selected) return false;
  const unavailable = effortUnavailableReason();
  if (unavailable) {
    const conflict = selected !== 'default';
    $('effortChoices').hidden = true;
    $('effortHint').classList.toggle('hint-warning', conflict);
    const hint = conflict ? `${unavailable}，请选「沿用原档位」继续。` : unavailable;
    if ($('effortHint').textContent !== hint) $('effortHint').textContent = hint;
    return conflict;
  }
  const model = currentModel();
  const session = state.knownSessions.get(state.selected);
  const saved = session?.sessionEffort;
  const fixed = session && (saved === 'off' || (model.resumeEffortMode || model.effortMode) === 'config');
  const conflict = !!fixed && selected !== 'default' && selected !== saved;
  const original = saved === 'off' ? '当前会话已关闭思考' : saved ? `当前会话使用 ${saved}` : '无法确认当前会话的档位';
  let hint;
  if (conflict) {
    hint = `${original}。切换到 ${selected} 需要新开会话，原会话会保留。`;
    $('keepEffort').textContent = saved && saved !== 'off' ? `沿用 ${saved}` : '沿用原设置';
    $('newEffortSession').textContent = `用 ${selected} 新开会话`;
    if (!session.isCurrentProject) hint += '新会话将在当前项目中创建。';
  } else if (fixed) {
    hint = `${original}，续聊沿用原设置。`;
  } else if (selected !== 'default') {
    hint = model.effortMode === 'config' ? `新会话将使用 ${selected}，不影响其他项目。` : `本次任务将使用 ${selected}。`;
  } else {
    const fallback = model.defaultEffort;
    hint = fallback && effortOptions().includes(fallback) ? `沿用会话或模型设置（模型默认：${fallback}）` : '沿用会话或模型原有设置';
  }
  $('effortChoices').hidden = !conflict;
  $('effortHint').classList.toggle('hint-warning', conflict);
  if ($('effortHint').textContent !== hint) $('effortHint').textContent = hint;
  return conflict;
}

/* ----------------------------------------------------------------- 会话 */

function sessionTitleOf(session) {
  return session.title || session.lastPrompt || session.id;
}

function selectSession(id) {
  state.selected = id || '';
  state.rejected = '';
  // 跨模型确认只适用于这一条会话与当前模型。
  $('force').checked = false;
}

function modelDiffers(session) {
  const last = session?.lastModel;
  const model = currentModel();
  return !!last?.known && (last.alias ? last.alias !== model?.alias : !!last.modelId && last.modelId !== model?.model);
}

function newSessionRow() {
  const row = el('div', 'session');
  row.dataset.sessionId = '';
  const main = el('label', 'session-main');
  const radio = document.createElement('input');
  radio.type = 'radio';
  radio.name = 'session';
  radio.checked = state.selected === '';
  radio.addEventListener('click', () => { selectSession(''); checkMismatch(); });
  const body = el('span', 'session-body');
  const line1 = el('span', 'session-line1');
  line1.append(el('span', 'session-title', '新开独立会话'));
  const line2 = el('span', 'session-line2');
  line2.append(el('span', 'session-meta', '不带历史记忆，从零开始'));
  body.append(line1, line2);
  main.append(radio, body);
  row.append(main);
  return row;
}

function sessionRow(session) {
  const row = el('div', 'session');
  row.dataset.sessionId = session.id;
  const main = el('label', 'session-main');
  const radio = document.createElement('input');
  radio.type = 'radio';
  radio.name = 'session';
  radio.checked = state.selected === session.id;
  radio.addEventListener('change', () => { selectSession(session.id); checkMismatch(); });
  const body = el('span', 'session-body');
  const title = sessionTitleOf(session);
  const line1 = el('span', 'session-line1');
  const titleNode = el('span', 'session-title', title);
  titleNode.title = title;
  line1.append(titleNode);
  if (session.updatedAt) {
    const time = el('time', 'session-time', relative(session.updatedAt));
    time.dateTime = new Date(session.updatedAt).toISOString();
    line1.append(time);
  } else {
    line1.append(el('span', 'session-time', '时间未知'));
  }
  const project = (session.workDir || session.projectWorkDir || '').split('/').filter(Boolean).pop() || '未知项目';
  const modelName = session.lastModel?.alias || session.lastModel?.modelId || '模型未知';
  const line2 = el('span', 'session-line2');
  line2.append(el('span', 'session-meta', `${project} · ${modelName}`));
  if (modelDiffers(session)) line2.append(el('span', 'tag tag-warn', '模型不同'));
  if (session.workDirExists === false) {
    row.dataset.invalid = 'true';
    line2.append(el('span', 'tag', '目录不存在'));
  }
  body.append(line1, line2);
  main.append(radio, body);
  const preview = el('button', 'btn btn-quiet session-preview', '预览');
  preview.type = 'button';
  preview.setAttribute('aria-label', `预览会话：${title}`);
  preview.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    openPreview(session.id, title);
  });
  row.append(main, preview);
  return row;
}

function renderSessions() {
  const box = $('sessions');
  const rows = [newSessionRow()];
  if ($('showAll').checked) {
    const current = state.sessions.filter((s) => s.isCurrentProject);
    const others = state.sessions.filter((s) => !s.isCurrentProject);
    if (current.length) rows.push(el('div', 'session-group', '当前项目'), ...current.map(sessionRow));
    if (others.length) rows.push(el('div', 'session-group', '其他目录'), ...others.map(sessionRow));
  } else {
    rows.push(...state.sessions.map(sessionRow));
  }
  box.replaceChildren(...rows);
}

function boundResumeApproved(id) {
  const binding = state.status?.binding, approval = binding?.forceResumeApproval;
  return !!approval && !!id && approval.sessionId === id && binding.sessionId === id
    && approval.model === $('model').value && binding.model === approval.model
    && approval.convId === state.convId && approval.workspace === binding.workspace
    && binding.workspace === state.status.workspace;
}

function checkMismatch() {
  const session = state.knownSessions.get(state.selected || state.rejected);
  const last = session?.lastModel;
  const different = modelDiffers(session);
  $('mismatch').hidden = !different;
  $('mismatchBox').hidden = !different;
  const approved = different && boundResumeApproved(state.selected || state.rejected);
  $('forceRow').hidden = !different || approved;
  if (!different || approved) $('force').checked = false;
  if (different) {
    $('mismatch').textContent = approved ? `该会话与当前模型不同，已确认下一次强制续聊。` : `该会话上次使用 ${last.alias || last.modelId}，与当前模型不同，默认新开会话；勾选「强制续聊」可保留。`;
    if (approved && state.rejected) { state.selected = state.rejected; state.rejected = ''; }
    if (!approved && !$('force').checked && state.selected) { state.rejected = state.selected; state.selected = ''; }
    if ($('force').checked && state.rejected) { state.selected = state.rejected; state.rejected = ''; }
  } else if (state.rejected) {
    state.selected = state.rejected;
    state.rejected = '';
  }
  $('useSessionModel').hidden = !(different && last?.alias && state.models.some((m) => m.alias === last.alias));
  const selectedSession = state.knownSessions.get(state.selected);
  const dir = selectedSession?.workDir || selectedSession?.projectWorkDir || '';
  const invalid = selectedSession?.workDirExists === false;
  $('sessionDirHint').hidden = !invalid && (!selectedSession || selectedSession.isCurrentProject);
  $('sessionDirHint').textContent = invalid ? `所选会话的工作目录无效或不存在：${dir || '未知目录'}，无法绑定或交接。` : `将绑定或交接至该会话目录：${dir}`;
  const disabled = invalid || !state.initialized || state.submitting || !!(state.selected && !selectedSession);
  $('apply').disabled = disabled || !currentModel();
  const boundRecovery = state.status?.workspaceExists === false && !!state.status?.binding && state.selected === (state.status.binding.sessionId || '');
  $('handoff').disabled = boundRecovery ? (!state.initialized || state.submitting) : disabled;
  // 只同步选中项，避免键盘切换时重建整个列表，丢失焦点和滚动位置。
  for (const row of $('sessions').querySelectorAll('.session')) {
    row.querySelector('input').checked = row.dataset.sessionId === state.selected;
  }
  const effortKey = `${currentModel()?.alias || ''}\0${effortUnavailableReason()}`;
  if (state.effortAvailabilityKey !== effortKey) renderEfforts();
  if (updateEffortHint()) $('apply').disabled = true;
  renderContext();
}

let sessionRequest = 0, searchTimer;
async function loadSessions(append = false, refreshListing = false) {
  const request = ++sessionRequest;
  const offset = append ? state.sessionOffset : 0;
  let data;
  try {
    data = await api('/api/sessions?' + query({ all: $('showAll').checked ? '1' : '0', q: $('search').value.trim(), limit: '30', offset: String(offset), include: state.selected || state.rejected || '', refresh: refreshListing ? '1' : '0' }));
  } catch (error) {
    if (request === sessionRequest) throw error;
    return;
  }
  if (request !== sessionRequest) return;
  const items = Array.isArray(data.sessions) ? data.sessions : [];
  state.sessions = append ? [...state.sessions, ...items.filter((item) => !state.sessions.some((old) => old.id === item.id))] : items;
  for (const session of items) state.knownSessions.set(session.id, session);
  // Older sidecars ignore pagination; do not show a nonfunctional load-more button.
  state.sessionOffset = offset + 30;
  state.sessionHasMore = data.hasMore === true;
  $('sessionsMore').hidden = !state.sessionHasMore;
  const choice = state.selected || state.rejected;
  if (choice && !state.sessions.some((s) => s.id === choice)) selectSession('');
  $('searchCount').textContent = `${typeof data.total === 'number' ? data.total : state.sessions.length} 条`;
  renderSessions();
  checkMismatch();
}

function targetWorkspace() {
  const s = state.knownSessions.get(state.selected);
  return s ? (s.workDir || s.projectWorkDir) : (state.status?.workspace || state.workspace);
}

/* --------------------------------------------------------------- 绑定摘要 */

function effectiveConfig() {
  const data = state.status;
  const binding = data?.binding;
  const defaults = data?.defaults;
  const defaultAvailable = state.models.some((model) => model.alias === defaults?.model);
  return {
    model: binding?.model || (defaultAvailable ? defaults.model : state.models[0]?.alias) || '',
    effort: binding ? (binding.effort || '') : (defaultAvailable ? defaults?.effort || '' : ''),
    permission: binding?.permissionMode || defaults?.permissionMode || 'auto',
    sessionId: binding ? (binding.sessionId || '') : '',
  };
}

function draftDirty() {
  const base = effectiveConfig();
  const selectorShown = !$('permissionSelector').hidden;
  // 基线档位取 preferredEffort 的落点：renderEfforts 初始选中的就是它，
  // 拿它比才不会在「绑定没存档位、模型自带默认档位」时一打开就误报有未应用更改
  return $('model').value !== base.model
    || effort() !== preferredEffort(effortOptions())
    || (selectorShown ? permission() : 'auto') !== (selectorShown ? base.permission : 'auto')
    || state.selected !== base.sessionId;
}

function renderContext() {
  const data = state.status;
  const dir = data?.workspace || state.workspace;
  const name = (dir || '').split('/').filter(Boolean).pop();
  $('contextDir').textContent = name || '未获取工作区';
  $('contextDir').title = dir || '';
  $('contextCross').hidden = !data?.binding?.workspace || data.workspace === state.workspace;
  const branch = state.diff?.isRepo ? state.diff.branch : '';
  $('contextBranch').hidden = !branch;
  $('contextBranch').textContent = branch || '';

  const base = effectiveConfig();
  const model = state.models.find((m) => m.alias === base.model);
  const parts = [model ? (model.displayName || model.alias) : (base.model || '未选择模型')];
  if (model) parts.push(model.isLocal ? '本地' : '云端');
  // 摘要反映已保存的设置。旧档位无法应用时，显示将沿用原有设置。
  const history = state.knownSessions.get(base.sessionId);
  const boundReason = model?.effortUnavailableReason || history?.effortSessionReason;
  if (history?.sessionEffort === 'off') parts.push('思考已关闭');
  else if (history && (model?.resumeEffortMode || model?.effortMode) === 'config') parts.push(history.sessionEffort ? `思考 ${history.sessionEffort}` : '思考 沿用原档位');
  else if (base.effort && !boundReason) parts.push(`思考 ${base.effort}`);
  else if (model?.supportEfforts?.length) parts.push('思考 沿用原档位');
  parts.push(`权限 ${base.permission}`);
  const boundSession = state.knownSessions.get(base.sessionId);
  parts.push(boundSession ? sessionTitleOf(boundSession) : (base.sessionId ? '已绑定历史会话' : '新开独立会话'));
  $('contextConfig').textContent = parts.join(' · ');
  $('contextConfig').title = $('contextConfig').textContent;

  const dirty = draftDirty();
  $('contextDraft').hidden = !state.initialized || !dirty;
  $('apply').textContent = !data?.binding ? '应用配置并同步' : dirty ? '应用新配置' : state.selected ? '原位续聊并同步' : '重新同步到对话';
}

/* ------------------------------------------------------------------ 环境 */

function paintHealth(h) {
  state.health = h;
  const cliOk = !!(h.cli && h.config);
  $('cliDot').dataset.tone = cliOk ? 'ok' : 'bad';
  $('localDot').dataset.tone = h.local ? 'ok' : 'bad';
  $('healthDot').dataset.tone = cliOk ? (h.local ? 'ok' : 'warn') : 'bad';
  $('cliNote').textContent = [cliOk ? '配置与 CLI 可用' : (h.configError || '配置或 CLI 不可用'), h.loginNote].filter(Boolean).join('；');
  $('localHealthNote').textContent = h.local ? '本地服务已响应' : '本地 8001 未响应';
  renderLocalNote();
}

async function recheckHealth() {
  notice('正在检测环境…');
  try {
    paintHealth(await api('/api/health'));
    notice('环境检测完成', 'success');
  } catch (e) {
    notice(e.message, 'error');
  }
}

/* ------------------------------------------------------------------ 任务 */

let runTicker = 0;
function stopRunTicker() {
  clearInterval(runTicker);
  runTicker = 0;
}

function startRunTicker(startedAt) {
  stopRunTicker();
  const base = startedAt || Date.now();
  const tick = () => {
    const node = $('statElapsed');
    if (node) node.textContent = formatDuration((Date.now() - base) / 1000);
  };
  tick();
  runTicker = setInterval(tick, 1000);
}

function logEntry(entry) {
  if (typeof entry === 'string') return { kind: 'info', text: entry };
  return { kind: entry?.kind || 'info', text: entry?.text || '' };
}

function inLogScope(kind, scope) {
  if (scope === 'all') return true;
  // 「仅报错」要把 CLI 的 stderr 也算进来：它和 error 事件一样是失败信号
  if (scope === 'error') return kind === 'error' || kind === 'stderr';
  return kind === scope;
}

function renderLogs(run) {
  const logs = (Array.isArray(run?.logs) ? run.logs : []).map(logEntry);
  $('logs').textContent = logs.map((l) => l.text).join('\n') || '暂无日志';
  const scope = state.logScope;
  const rows = logs.filter((l) => inLogScope(l.kind, scope)).map((l) => {
    const row = el('span', 'log-line', l.text);
    row.dataset.kind = l.kind;
    return row;
  });
  const box = clear($('logList'));
  if (!rows.length) box.append(el('p', 'hint', logs.length ? '这个范围内没有日志。' : '暂无日志'));
  else box.append(...rows);
}

function paintRun(data) {
  const run = data.activeRun || data.lastRun;
  const active = !!data.activeRun;
  $('stop').hidden = !active;
  $('runProgress').hidden = !active;
  $('taskDot').hidden = !active;
  $('runEmpty').hidden = !!run;
  $('goConfig').hidden = !!data.binding;
  const statusText = active ? '运行中' : (RUN_STATUS_TEXT[run?.status] || run?.status || '');
  // 步骤和状态常常是同一句话（比如都是「已完成」），相同时只显示一次
  const step = run?.step && run.step !== statusText ? run.step : '';
  $('run').textContent = run ? ([statusText, step].filter(Boolean).join(' · ') || '暂无任务') : '暂无任务';

  const stats = clear($('runStats'));
  if (run) {
    const add = (label, value) => {
      const item = el('span', 'stat');
      const valueNode = el('b', '', value);
      item.append(document.createTextNode(`${label} `), valueNode);
      stats.append(item);
      return valueNode;
    };
    // 计时器只改写数值节点，标签「耗时」不会被冲掉
    add('耗时', formatDuration(data.elapsedSeconds)).id = 'statElapsed';
    add('工具调用', String(run.toolCalls ?? 0));
    const changed = run.git?.changedFiles?.length;
    if (Number.isFinite(changed)) add('改动', `${changed} 个文件`);
    if (run.exitCode !== null && run.exitCode !== undefined) add('退出码', String(run.exitCode));
    if (active) startRunTicker(data.activeRun.startedAt || (Date.now() - (data.elapsedSeconds || 0) * 1000));
    else stopRunTicker();
  } else {
    stopRunTicker();
  }

  const diagnostics = [run?.apiError?.message, run?.cliErrorLine, run?.intercepted ? '有高危动作被权限档位拦截。' : ''].filter(Boolean);
  $('runDiagnostics').hidden = diagnostics.length === 0;
  $('runDiagnosticsText').textContent = diagnostics.join('\n');
  $('runDiagnosticsText').style.whiteSpace = 'pre-wrap';
  renderLogs(run);
}

/* ------------------------------------------------------------------ 对话 */

function turnBlock(role, text, copyable) {
  const wrap = el('div', 'stack');
  const head = el('div', 'turn-role');
  head.append(el('span', '', role));
  if (copyable && text) {
    const button = el('button', 'btn btn-quiet', '复制');
    button.type = 'button';
    button.addEventListener('click', () => copy(text, '已复制这条回复'));
    head.append(button);
  }
  wrap.append(head, el('p', 'turn-text', text || '（无文本）'));
  return wrap;
}

function renderTurns(box, data) {
  const nodes = [];
  const turns = Array.isArray(data?.turns) ? data.turns : [];
  if (!turns.length) nodes.push(el('p', 'hint', '这个会话还没有可展示的问答记录。'));
  for (const turn of turns) {
    const wrap = el('div', 'turn');
    wrap.append(turnBlock('用户', turn.user, false));
    if (Array.isArray(turn.tools) && turn.tools.length) {
      const tools = el('div', 'turn-tools');
      for (const tool of turn.tools) tools.append(el('span', 'tag', tool?.detail ? `${tool.name} ${tool.detail}` : (tool?.name || '工具')));
      wrap.append(tools);
    }
    if (turn.assistant) wrap.append(turnBlock('Kimi', turn.assistant, true));
    nodes.push(wrap);
  }
  clear(box).append(...nodes);
}

async function loadConversation(sessionId) {
  const box = $('conversation');
  const request = ++state.conversationRequest;
  if (!sessionId) {
    clear(box).append(el('p', 'hint', '绑定或运行到 Kimi 会话后，这里会显示最近几轮问答。'));
    return;
  }
  clear(box).append(el('p', 'hint', '正在读取对话…'));
  try {
    const data = await api('/api/session-preview?' + new URLSearchParams({ id: sessionId, turns: '8' }));
    if (request !== state.conversationRequest) return;
    renderTurns(box, data);
  } catch (e) {
    if (request !== state.conversationRequest) return;
    clear(box).append(el('p', 'hint hint-warning', `读取对话记录失败：${e.message}`));
  }
}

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

/* ----------------------------------------------------------------- 更新 */

const UPDATE_STAGES = ['preparing', 'downloading', 'verifying', 'installing'];
const UPDATE_STAGE_LABEL = { preparing: '准备', downloading: '下载', verifying: '校验', installing: '安装', done: '完成', failed: '失败' };
const UPDATE_STAGE_TEXT = {
  preparing: '准备升级环境…',
  downloading: '正在下载新版本…',
  verifying: '正在校验安装包…',
  installing: '正在安装并启用插件…',
  done: '升级完成',
  failed: '升级失败',
};
const UPDATE_STAGE_VALUE = { preparing: 10, downloading: 40, verifying: 70, installing: 90, done: 100 };

function versionLabel(version) {
  const text = String(version || '').replace(/^v/i, '').trim();
  return text ? `v${text}` : '未知版本';
}

function paintVersion() {
  const info = state.update.info;
  const version = info?.currentVersion || state.update.baselineVersion;
  if (version) $('versionText').textContent = versionLabel(version);
  // 平时只有版本号；有可用更新时才挂一个 6px 提示点，不弹窗
  $('versionDot').hidden = info?.hasUpdate !== true;
  const label = versionLabel(version);
  $('versionTrigger').setAttribute('aria-label', info?.hasUpdate ? `插件版本 ${label}，有新版本可升级` : `插件版本 ${label}，点击检查更新`);
}

async function fetchUpdate(force) {
  const request = state.update.request;
  const data = await api('/api/update' + (force ? '?force=1' : ''));
  if (request !== state.update.request) return data;
  state.update.info = data;
  if (data.currentVersion) state.update.baselineVersion = data.currentVersion;
  paintVersion();
  return data;
}

// 初始化后的静默检查：走 24 小时缓存，失败不弹任何提示
async function silentUpdateCheck() {
  try {
    await fetchUpdate(false);
  } catch {
    // 后台检查失败一律静默，等用户点版本号时再手动查
  }
}

function updateBody() {
  return clear($('updateBody'));
}

function updateFoot() {
  return clear($('updateFoot'));
}

function dialogButton(label, { submit = false, primary = false, id = '' } = {}) {
  const button = el('button', primary ? 'btn btn-primary' : 'btn', label);
  button.type = submit ? 'submit' : 'button';
  if (submit) button.value = 'close';
  if (id) button.id = id;
  return button;
}

function releaseLink(url) {
  const link = el('a', 'update-link', '在 GitHub 查看更新详情');
  link.href = url;
  link.target = '_blank';
  link.rel = 'noreferrer noopener';
  return link;
}

function renderUpdateChecking() {
  updateBody().append(el('p', 'hint', '正在检查最新版本…'));
  updateFoot().append(dialogButton('关闭', { submit: true }));
}

function renderUpdateLatest(info) {
  const body = updateBody();
  body.append(el('p', '', `当前已是最新版本（${versionLabel(info.currentVersion)}）`));
  body.append(el('p', 'hint', info.checkedAt ? `上次检查：${new Date(info.checkedAt).toLocaleString('zh-CN')}` : '尚未检查'));
  const foot = updateFoot();
  const recheck = dialogButton('重新检查', { id: 'updateRecheck' });
  recheck.addEventListener('click', () => checkUpdateInDialog());
  foot.append(recheck, dialogButton('关闭', { submit: true }));
}

function renderUpdateAvailable(info) {
  const body = updateBody();
  const versions = el('div', 'update-versions');
  versions.append(el('span', '', `当前 ${versionLabel(info.currentVersion)}`), el('span', 'muted', '→'), el('span', '', `最新 ${versionLabel(info.latestVersion)}`));
  body.append(versions);
  if (info.notes) {
    body.append(el('div', 'update-notes', info.notes));
  } else {
    body.append(el('p', 'hint', '本版本暂未提供详细更新说明'));
  }
  if (info.releaseUrl) body.append(releaseLink(info.releaseUrl));
  const foot = updateFoot();
  const upgrade = dialogButton('立即升级', { primary: true, id: 'updateUpgrade' });
  upgrade.addEventListener('click', startUpdate);
  foot.append(dialogButton('稍后再说', { submit: true }), upgrade);
}

function renderUpdateError(message) {
  updateBody().append(el('p', 'hint hint-warning', `检查失败：${message || '未知错误'}`));
  const foot = updateFoot();
  const retry = dialogButton('重试', { id: 'updateRetry' });
  retry.addEventListener('click', () => checkUpdateInDialog());
  foot.append(retry, dialogButton('关闭', { submit: true }));
}

function renderUpdateBlocked(message) {
  updateBody().append(el('p', 'hint hint-warning', message || '当前无法开始升级'));
  updateFoot().append(dialogButton('关闭', { submit: true }));
}

function renderUpdateProgress(updateState, reconnecting = false) {
  if (updateState) state.update.lastState = updateState;
  const st = state.update.lastState || {};
  const stage = st.stage || 'preparing';
  const body = updateBody();
  if (st.fromVersion || st.targetVersion) body.append(el('p', '', `${versionLabel(st.fromVersion)} → ${versionLabel(st.targetVersion)}`));
  const progress = el('progress', 'run-progress');
  progress.max = 100;
  progress.value = UPDATE_STAGE_VALUE[stage] ?? 10;
  body.append(progress);
  const stages = UPDATE_STAGES.map((key) => (key === stage ? `[${UPDATE_STAGE_LABEL[key]}]` : UPDATE_STAGE_LABEL[key])).join(' → ');
  body.append(el('div', 'update-stage', `阶段：${stages}`));
  body.append(el('p', 'hint', reconnecting ? '与控制台服务的连接中断，正在重连…' : (st.message || UPDATE_STAGE_TEXT[stage] || '正在升级…')));
  updateFoot().append(dialogButton('关闭', { submit: true }));
}

function renderUpdateDone(version) {
  const current = version || state.update.info?.currentVersion || state.update.baselineVersion;
  state.update.info = { ...(state.update.info || {}), currentVersion: current, hasUpdate: false };
  if (current) state.update.baselineVersion = current;
  paintVersion();
  const body = updateBody();
  body.append(el('p', '', `已升级到 ${versionLabel(current)}`));
  body.append(el('p', 'hint', '重新加载控制台后即可使用新版本。'));
  const foot = updateFoot();
  const reload = dialogButton('刷新控制台', { primary: true, id: 'updateReload' });
  reload.addEventListener('click', () => location.reload());
  foot.append(dialogButton('关闭', { submit: true }), reload);
}

function renderUpdateFailed(st) {
  const body = updateBody();
  body.append(el('p', 'hint hint-warning', `升级失败：${st?.error || '未知错误'}`));
  if (st?.logFile) body.append(el('p', 'hint', `日志：${st.logFile}`));
  const foot = updateFoot();
  const retry = dialogButton('重试', { id: 'updateRetry' });
  retry.addEventListener('click', () => checkUpdateInDialog());
  foot.append(retry, dialogButton('关闭', { submit: true }));
}

function stopUpdatePolling() {
  clearTimeout(state.update.pollTimer);
  state.update.pollTimer = 0;
}

function updateDialogActive(request) {
  return request === state.update.request && $('updateDialog').open;
}

async function pollUpdateStatus(request) {
  try {
    const data = await api('/api/update/status');
    if (!updateDialogActive(request)) return;
    const st = data.state || {};
    // 安装阶段可能已换掉 plugin.json，此时启用和回滚仍未结束。只有缺失状态时才用版本号兜底。
    const upgraded = (!st.status || st.status === 'idle') && data.currentVersion === state.update.lastState?.targetVersion
      && data.currentVersion && data.currentVersion !== state.update.upgradeFrom;
    if (st.status === 'done' || upgraded) {
      stopUpdatePolling();
      renderUpdateDone(upgraded ? data.currentVersion : (st.targetVersion || data.currentVersion));
      return;
    }
    if (st.status === 'failed') {
      stopUpdatePolling();
      renderUpdateFailed(st);
      return;
    }
    renderUpdateProgress(st.status === 'running' ? st : null, false);
  } catch {
    if (!updateDialogActive(request)) return;
    // 升级在独立进程组里跑：侧车重启造成的短暂网络失败不代表升级失败，继续轮询等重连
    renderUpdateProgress(null, true);
  }
  startUpdatePolling();
}

function startUpdatePolling() {
  stopUpdatePolling();
  state.update.pollTimer = setTimeout(pollUpdateStatus, 1000, state.update.request);
}

async function checkUpdateInDialog() {
  const request = ++state.update.request;
  renderUpdateChecking();
  try {
    const data = await fetchUpdate(true);
    if (!updateDialogActive(request)) return;
    if (data.error) renderUpdateError(data.error);
    else if (data.hasUpdate) renderUpdateAvailable(data);
    else renderUpdateLatest(data);
  } catch (e) {
    if (!updateDialogActive(request)) return;
    renderUpdateError(e.message);
  }
}

async function openUpdateDialog() {
  const request = ++state.update.request;
  const dialog = $('updateDialog');
  renderUpdateChecking();
  openDialog(dialog);
  // 已有升级在跑：直接回到进度视图并恢复轮询，不重新发起升级
  try {
    const data = await api('/api/update/status');
    const st = data.state || {};
    if (!updateDialogActive(request)) return;
    if (st.status === 'running') {
      state.update.upgradeFrom = st.fromVersion || state.update.baselineVersion;
      renderUpdateProgress(st);
      startUpdatePolling();
      return;
    }
  } catch {
    // 读不到状态就按普通手动检查处理
  }
  if (updateDialogActive(request)) await checkUpdateInDialog();
}

async function startUpdate() {
  const request = ++state.update.request;
  const info = state.update.info;
  const button = $('updateUpgrade');
  if (button) button.disabled = true;
  try {
    const result = await post('/api/update/start', { targetVersion: info?.latestVersion || '' });
    if (!updateDialogActive(request)) return;
    state.update.upgradeFrom = info?.currentVersion || state.update.baselineVersion;
    renderUpdateProgress(result.state || {});
    startUpdatePolling();
  } catch (e) {
    if (updateDialogActive(request)) renderUpdateBlocked(e.message);
  } finally {
    if (button) button.disabled = false;
  }
}

/* ------------------------------------------------------------------- Diff */

const DIFF_STATUS_HINT = { M: '已修改', A: '新增', D: '已删除', R: '已重命名', '?': '未跟踪' };

function renderPatch(file) {
  const code = el('pre', 'diff-code');
  code.setAttribute('role', 'region');
  code.tabIndex = 0;
  code.setAttribute('aria-label', `${file.path} 的改动内容`);
  if (file.binary) { code.textContent = '二进制文件，不展示内容。'; return code; }
  if (!file.patch) { code.textContent = '没有可展示的补丁内容。'; return code; }
  for (const line of String(file.patch).split('\n')) {
    const row = el('span', 'diff-line', line || ' ');
    row.dataset.type = line.startsWith('+++') || line.startsWith('---') ? 'meta' : line.startsWith('@@') ? 'hunk' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'ctx';
    code.append(row);
  }
  return code;
}

function diffFileRow(file) {
  const details = el('details', 'diff-file');
  details.open = state.diffExpanded;
  const summary = document.createElement('summary');
  const status = el('span', 'diff-status', file.status || '?');
  status.dataset.status = file.status || '?';
  status.title = DIFF_STATUS_HINT[file.status] || '';
  const pathBox = el('span', 'diff-path');
  pathBox.title = file.path;
  const cut = file.path.lastIndexOf('/') + 1;
  pathBox.append(el('span', 'diff-dir', file.path.slice(0, cut)), el('span', 'diff-name', file.path.slice(cut)));
  const nums = el('span', 'diff-nums');
  const added = file.partial ? (file.added ? `+${file.added}…` : '+?') : `+${file.added || 0}`;
  if (file.partial) nums.title = '仅统计了预览范围内的新增行';
  nums.append(el('span', 'diff-count', added), el('span', 'diff-count diff-count-del', `-${file.deleted || 0}`));
  const copyPath = el('button', 'btn btn-quiet', '复制路径');
  copyPath.type = 'button';
  copyPath.addEventListener('click', (event) => {
    // 复制路径不能顺带把文件折叠面板展开或收起
    event.preventDefault();
    event.stopPropagation();
    copy(file.path, '已复制文件路径');
  });
  summary.append(status, pathBox, nums, copyPath);
  details.append(summary, renderPatch(file));
  return details;
}

function renderDiff() {
  const data = state.diff;
  const files = Array.isArray(data?.files) ? data.files : [];
  const summary = data?.summary || { files: 0, added: 0, deleted: 0 };
  $('diffBranch').hidden = !data?.branch;
  $('diffBranch').textContent = data?.branch || '';
  const count = $('diffCount');
  count.hidden = !(data?.isRepo && files.length);
  count.textContent = String(files.length);
  $('diffSummary').textContent = !data ? '暂无改动'
    : !data.isRepo ? '当前目录不是 Git 仓库'
      : `${files.length} 个文件 · +${summary.added} −${summary.deleted}${data.partial ? ' · 新增行仅部分统计' : ''}${data.truncated ? ' · 部分补丁未展示' : ''}`;
  const box = clear($('diffFiles'));
  if (files.length) box.append(...files.map(diffFileRow));
  $('diff').hidden = files.length > 0;
  $('diff').textContent = data ? (data.diffStat || data.status || '暂无改动') : '暂无改动';
  $('diffToggleAll').disabled = files.length === 0;
  $('diffToggleAll').textContent = state.diffExpanded ? '全部折叠' : '全部展开';
  $('diffToggleAll').setAttribute('aria-expanded', String(state.diffExpanded));
  renderContext();
}

async function loadDiff() {
  const request = ++state.diffRequest;
  let diff;
  try {
    diff = await api('/api/diff?' + query());
  } catch (error) {
    if (request === state.diffRequest) throw error;
    return;
  }
  if (request !== state.diffRequest) return;
  state.diff = diff;
  renderDiff();
}

/* ------------------------------------------------------------------ 状态 */

function paintStatus(data) {
  const previous = state.status;
  const finished = !!previous && ((!data.activeRun && !!previous.activeRun)
    || (!!data.lastRun && data.lastRun.runId !== previous.lastRun?.runId));
  const bindingChanged = (previous?.binding?.sessionId || '') !== (data.binding?.sessionId || '') || (previous?.binding?.workspace || '') !== (data.binding?.workspace || '');
  const directoryChanged = !!previous && previous.workspace !== data.workspace;
  if (previous?.binding && !data.binding) { state.initialized = false; state.effortDrafts.clear(); }
  if (directoryChanged) {
    ++sessionRequest; ++state.diffRequest;
    state.sessions = []; state.knownSessions.clear(); state.diff = null;
    state.sessionOffset = 0; state.sessionHasMore = false; $('sessionsMore').hidden = true;
    renderDiff(); renderSessions();
  }
  // 只跟随后台自动生成的会话 ID，保留用户尚未应用的会话选择。
  const followBinding = bindingChanged && !state.rejected && state.selected === (previous?.binding?.sessionId || '');
  state.status = data;
  $('workspace').textContent = '当前工作目录：' + data.workspace;
  $('workspace').title = data.workspace + '（点击复制）';
  if (data.workspaceExists === false) notice('当前绑定的工作目录不存在，请选择有效会话或解除绑定。', 'error');
  $('lock').textContent = data.activeRun ? '运行中' : data.binding ? '已锁定' : '未锁定';
  $('lock').dataset.tone = data.activeRun ? 'running' : data.binding ? 'locked' : 'idle';
  if (!state.initialized && state.models.length) {
    renderModels(effectiveConfig().model);
    const radio = document.querySelector(`input[name="permission"][value="${data.binding?.permissionMode || data.defaults.permissionMode}"]`);
    if (radio) radio.checked = true;
    selectSession(data.binding?.sessionId);
    state.initialized = true;
    modelChanged();
  } else if (followBinding) {
    selectSession(data.binding?.sessionId);
    checkMismatch();
  }
  $('permissionSelector').hidden = data.cliCapabilities?.promptAcceptsPermissionFlags !== true;
  checkMismatch();
  paintRun(data);
  if (data.health) paintHealth(data.health);
  const sessionId = data.binding?.sessionId || data.activeRun?.sessionId || (!data.binding && data.lastRun?.sessionId) || '';
  if (sessionId !== state.conversationId || finished || !previous) {
    state.conversationId = sessionId;
    loadConversation(sessionId);
  }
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
    const wasRunning = !!state.status?.activeRun;
    const { finished, bindingChanged, directoryChanged } = paintStatus(data);
    // 轮询第一次发现「空闲 → 运行中」时自动切到任务页
    if (hadStatus && !wasRunning && data.activeRun) selectTab('task');
    if (refreshAll || !hadStatus || finished || directoryChanged) loadDiff().catch((e) => notice(e.message, 'error'));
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
  state.binSignature = data.binSignature || '';
  state.doctorCommand = typeof data.doctorCommand === 'string' && data.doctorCommand ? data.doctorCommand : DOCTOR_COMMAND;
  state.models = data.models;
  if (!state.models.length) throw new Error('没有可用模型，请在 config.toml 中配置模型后刷新');
  const local = data.models.filter((m) => m.isLocal).length;
  $('modelStats').textContent = `云端 ${data.models.length - local} 个 · 本地 ${local} 个`;
  renderModels(previous || data.defaultModel);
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
  const submitting = button === $('apply') || button === $('handoff');
  if (submitting) {
    if (state.submitting) return;
    state.submitting = true;
    checkMismatch();
  }
  button.disabled = true;
  notice('处理中…');
  try {
    await task();
  } catch (e) {
    notice(e.message, 'error');
  } finally {
    if (submitting) state.submitting = false;
    button.disabled = false;
    checkMismatch();
  }
}

function modelChanged() {
  $('force').checked = false;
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
  state.diff = null;
  state.diffExpanded = false;
  state.conversationId = '';
  state.knownSessions.clear();
  state.effortDrafts.clear();
  loadConversation('');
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
  $('newEffortSession').addEventListener('click', () => {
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

  $('useSessionModel').addEventListener('click', () => {
    const wanted = state.rejected || state.selected;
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
      if (!state.knownSessions.get(state.selected || state.rejected)?.isCurrentProject) selectSession('');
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
  $('reloadConversation').addEventListener('click', () => loadConversation(state.conversationId));
  $('copyLogs').addEventListener('click', () => copy($('logs').textContent, '已复制日志'));
  $('copyError').addEventListener('click', () => copy($('runDiagnosticsText').textContent, '已复制报错'));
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
    const result = await post('/api/bind', { workspace: targetWorkspace(), model: $('model').value, permissionMode: permission(), effort: effortUnavailableReason() ? '' : effort(), sessionId: state.selected, forceResume: $('force').checked || boundResumeApproved(state.selected) });
    state.effortDrafts.clear();
    ++state.statusRequest;
    await poll();
    await deliver(result.message, '配置已保存');
  }));

  $('handoff').addEventListener('click', () => action($('handoff'), async () => {
    if (!state.convId) throw new Error('无法获取当前对话 ID');
    if (window.sidecar && !state.workspace) throw new Error('未获取到工作区，请先在 Antigravity 中打开项目');
    const result = await post('/api/handoff', { workspace: targetWorkspace(), sessionId: state.selected });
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
