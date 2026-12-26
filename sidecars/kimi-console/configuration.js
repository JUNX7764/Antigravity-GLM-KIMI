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
  if (execution()!=='normal') return '';
  const model = currentModel();
  return model?.effortUnavailableReason || sessionForEffort()?.effortSessionReason || '';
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
  if (!$('permissionSelector').hidden) return document.querySelector('input[name="permission"]:checked')?.value || 'auto';
  // 跨项目时不能拿当前目录的隐藏选项覆盖目标目录。省略参数，让运行器读取目标项目记忆。
  if (state.knownSessions.get(state.selected)?.isCurrentProject === false) return undefined;
  return $('confirmAuto').checked ? 'auto' : effectiveConfig().permission;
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
  const session = sessionForEffort();
  const saved = session?.sessionEffort;
  const fixed = execution()==='normal' && session && (saved === 'off' || (model.resumeEffortMode || model.effortMode) === 'config');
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

// 两项确认都只适用于此刻选定的会话、目录、模型与线路。
function clearConfirmations() {
  $('force').checked = false;
  $('confirmAuto').checked = false;
}

function selectSession(id) {
  state.selected = id || '';
  clearConfirmations();
}

function boundRouteChanged(session) {
  const binding = state.status?.binding, model = currentModel();
  return !!session && binding?.sessionId === session.id && binding.model === model?.alias
    && !!binding.route && binding.route !== model?.route;
}

function modelDiffers(session) {
  const last = session?.lastModel;
  return !!session && (!last?.known || last.requiresConfirmation || last.alias !== currentModel()?.alias || boundRouteChanged(session));
}

function modelDestination(model) {
  // 只显示用户需要核对的目标，路径、查询参数及凭据均不展示。
  let origin;
  try {
    const url = new URL(model?.baseUrl);
    if (url.protocol === 'http:' || url.protocol === 'https:') origin = url.origin;
  } catch {}
  return [model?.alias, origin || model?.provider].filter(Boolean).join(' · ');
}

function bindingRevision() {
  const binding = state.status?.binding;
  return binding ? binding.revision || undefined : 'none';
}

// 选择、交接与跨模型续聊授权相互独立。待确认的历史不约束新模型的档位草稿。
function sessionForEffort() {
  const session = state.knownSessions.get(state.selected);
  return modelDiffers(session) && !$('force').checked && !boundResumeApprovalId() ? null : session;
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
  if (modelDiffers(session)) line2.append(el('span', 'tag tag-warn', session.lastModel?.known ? '模型或线路不同' : '待核验'));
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

function boundResumeApprovalId() {
  const binding = state.status?.binding, approval = binding?.forceResumeApproval;
  const model = currentModel(), id = state.selected;
  return approval?.id && binding.revision && model && id && approval.sessionId === id && binding.sessionId === id
    && approval.model === model.alias && binding.model === approval.model
    && approval.route && approval.route === model.route && binding.route === approval.route
    && approval.convId === state.convId && approval.workspace === binding.workspace
    && binding.workspace === state.status.workspace ? approval.id : undefined;
}

function checkMismatch() {
  showMode();
  const session = state.knownSessions.get(state.selected);
  const last = session?.lastModel;
  const different = modelDiffers(session);
  const approved = different && boundResumeApprovalId();
  const hidden = !!session && !state.sessions.some((item) => item.id === state.selected);
  const hiddenDraft = hidden && state.selected !== state.status?.binding?.sessionId;
  $('mismatch').hidden = !different;
  $('mismatchBox').hidden = !different;
  $('forceRow').hidden = !different || !!approved || hiddenDraft;
  if ($('forceRow').hidden) $('force').checked = false;
  if (different) {
    const reason = boundRouteChanged(session) ? '同名模型的线路已变更。'
      : !last?.known || last.requiresConfirmation ? '无法核验历史模型的供应商或线路。'
        : `该会话上次使用 ${last.alias || last.modelId}，与当前模型不同。`;
    $('mismatch').textContent = approved ? '已确认下一次强制续聊。' :
      reason + `勾选强制续聊将允许把历史交给 ${modelDestination(currentModel())}。`;
  }
  $('newModelSession').hidden = !!approved;
  $('useSessionModel').hidden = !(different && last?.alias && last.alias !== currentModel()?.alias && state.models.some((m) => m.alias === last.alias));
  const dir = session?.workDir || session?.projectWorkDir || '';
  const invalid = session?.workDirExists === false;
  const missing = !!state.selected && !session;
  $('sessionDirHint').hidden = !missing && !hidden && !invalid && (!session || session.isCurrentProject);
  $('sessionDirHint').textContent = missing ? '尚未找到所选会话，请刷新列表或手动选择新开。'
    : invalid ? `所选会话的工作目录无效或不存在：${dir || '未知目录'}，无法绑定或交接。`
    : hidden ? `${hiddenDraft ? '请清除筛选后再操作' : '仍使用当前绑定'}：${sessionTitleOf(session)}`
    : `将绑定或交接至该会话目录：${dir}${$('permissionSelector').hidden ? '。绑定时沿用目标项目的权限设置。' : ''}`;
  const maintaining = !!state.status?.projectOperation;
  const disabled = maintaining || invalid || missing || hiddenDraft || !state.initialized || state.submitting;
  const changePermission = $('permissionSelector').hidden && session?.isCurrentProject !== false && effectiveConfig().permission === 'yolo';
  $('permissionChange').hidden = !changePermission;
  if (!changePermission) $('confirmAuto').checked = false;
  $('apply').disabled = disabled || !currentModel() || (different && !approved && !$('force').checked)
    || (changePermission && !$('confirmAuto').checked);
  const boundRecovery = state.status?.workspaceExists === false && !!state.status?.binding && state.selected === (state.status.binding.sessionId || '');
  $('handoff').disabled = maintaining || !!state.status?.activeRun || (boundRecovery ? (!state.initialized || state.submitting) : disabled);
  // 只同步选中项，避免键盘切换时重建整个列表，丢失焦点和滚动位置。
  for (const row of $('sessions').querySelectorAll('.session')) {
    row.querySelector('input').checked = row.dataset.sessionId === state.selected;
  }
  const effortKey = `${currentModel()?.alias || ''}\0${effortUnavailableReason()}`;
  if (state.effortAvailabilityKey !== effortKey) renderEfforts();
  if (updateEffortHint()) $('apply').disabled = true;
  const running = state.status?.activeRun;
  if ((execution() === 'tower' && (state.selected || !checkedRepo || running)) ||
      (execution() !== 'normal' && (!$('concurrency').validity.valid || !$('teamBudget').validity.valid)) ||
      ['swarm', 'tower'].includes(running?.execution) || running?.team) $('apply').disabled = true;
  renderContext();
}

let sessionRequest = 0, searchTimer;
async function loadSessions(append = false, refreshListing = false) {
  const request = ++sessionRequest;
  const offset = append ? state.sessionOffset : 0;
  let data;
  try {
    data = await api('/api/sessions?' + query({ all: $('showAll').checked ? '1' : '0', q: $('search').value.trim(), limit: '30', offset: String(offset), include: state.selected, refresh: refreshListing ? '1' : '0' }));
  } catch (error) {
    if (request === sessionRequest) throw error;
    return;
  }
  if (request !== sessionRequest) return;
  const items = Array.isArray(data.sessions) ? data.sessions : [];
  state.sessions = append ? [...state.sessions, ...items.filter((item) => !state.sessions.some((old) => old.id === item.id))] : items;
  for (const session of items) {
    const old = state.knownSessions.get(session.id);
    if (session.id === state.selected && old &&
        (old.workDir !== session.workDir || old.projectWorkDir !== session.projectWorkDir ||
          old.lastModel?.alias !== session.lastModel?.alias || old.lastModel?.known !== session.lastModel?.known)) {
      clearConfirmations();
    }
    state.knownSessions.set(session.id, session);
  }
  // Older sidecars ignore pagination; do not show a nonfunctional load-more button.
  state.sessionOffset = offset + 30;
  state.sessionHasMore = data.hasMore === true;
  $('sessionsMore').hidden = !state.sessionHasMore;
  // 搜索只筛选列表。无搜索时 include 要求服务器补回当前选择，缺失则禁止使用旧缓存。
  if (state.selected && !$('search').value.trim() && !state.sessions.some((s) => s.id === state.selected)) {
    state.knownSessions.delete(state.selected);
  }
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
  // 基线档位取 preferredEffort 的落点：renderEfforts 初始选中的就是它，
  // 拿它比才不会在「绑定没存档位、模型自带默认档位」时一打开就误报有未应用更改
  return teamDirty() || $('model').value !== base.model
    || effort() !== preferredEffort(effortOptions())
    || permission() !== base.permission || $('force').checked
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
  if (data?.binding?.execution && data.binding.execution!=='normal') parts.push(executionName(data.binding.execution));
  const boundSession = state.knownSessions.get(base.sessionId);
  parts.push(data?.binding?.towerRunId ? '继续原副本' :
    boundSession ? sessionTitleOf(boundSession) : (base.sessionId ? '已绑定历史会话' : '新开独立会话'));
  $('contextConfig').textContent = parts.join(' · ');
  $('contextConfig').title = $('contextConfig').textContent;

  const dirty = draftDirty();
  $('contextDraft').hidden = !state.initialized || !dirty;
  $('apply').textContent = !data?.binding ? '应用配置并同步' : dirty ? '应用新配置' : state.selected ? '原位续聊并同步' : '重新同步到对话';
}

/* ------------------------------------------------------------------ 环境 */

function paintHealth(h) {
  state.health = h;
  const cliOk = !!(h.cli && h.config && !h.fenceError);
  $('cliDot').dataset.tone = cliOk ? 'ok' : 'bad';
  $('localDot').dataset.tone = h.local ? 'ok' : 'bad';
  $('healthDot').dataset.tone = cliOk ? (h.local ? 'ok' : 'warn') : 'bad';
  $('cliNote').textContent = [cliOk ? ['CLI', state.status?.cliCapabilities?.kimiVersion, '· 配置可用'].filter(Boolean).join(' ') : (h.fenceError || h.configError || '配置或 CLI 不可用'), h.loginNote].filter(Boolean).join('；');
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
