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
