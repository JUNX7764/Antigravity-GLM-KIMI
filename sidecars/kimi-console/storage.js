// Loaded inside the same closure as the team panel. A user must select a
// specific item and confirm its current contents. No age-based auto-cleanup.
const towerCleanupNote = '整个副本将移入废纸篓，包括所有任务分支和尚未应用的成果。原项目保持不变。';
const detailsCleanupNote = '本次协作的子任务、审查详情、指令和回执将一并移入废纸篓。保留任务摘要、Kimi 会话和普通日志。';

function storageSize(bytes) {
  if (!Number.isFinite(bytes)) return '大小未知';
  let i = 0;
  while (bytes >= 1024 && i < 4) { bytes /= 1024; i++; }
  return Number(bytes.toFixed(i && bytes < 100 ? 1 : 0)) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][i];
}

function setStorageVisibility() {
  const hide = !(state.status?.canManageStorage && state.convId);
  $('healthStorage').hidden = hide;
  $('teamStorage').hidden = hide;
}

function openStorage() {
  $('healthPopover').hidePopover?.();
  const convId = state.convId, workspace = state.status?.workspace, revision = bindingRevision();
  const dialog = $('teamDialog');
  const valid = () => convId === state.convId && workspace === state.status?.workspace && revision === bindingRevision();
  const visible = node => valid() && dialog.open && node.isConnected;
  const heading = row => row.kind === 'tower' ? 'Tower 独立副本' : executionName(row.execution) + ' 协作记录';
  const summary = row => {
    const stamp = row.startedAt ? new Date(row.startedAt).toLocaleString() : '时间未知';
    return stamp + ' · ' + row.runId.slice(-6);
  };
  const refresh = () => teamButton('重新统计', load, 'btn');
  function error(message) {
    const note = el('p', 'hint hint-warning', message);
    note.setAttribute('role', 'alert');
    teamDialog('协作存储', [note], [refresh()]);
    notice('');
  }
  function confirm(row) {
    if (!valid()) return;
    const tower = row.kind === 'tower';
    const accept = teamButton('确认移入废纸篓', async () => {
      if (!visible(accept)) return;
      const request = { runId: row.runId, confirm: row.runId, bindingRevision: revision, digest: row.digest };
      try {
        if (tower) await post('/api/team/manage', { ...request, action: 'trash' });
        else await post('/api/storage/clean', request);
        if (visible(accept)) dialog.close();
        await poll();
        if (convId === state.convId && workspace === state.status?.workspace)
          notice(heading(row) + '已移入废纸篓。', 'success');
      } catch (e) {
        if (visible(accept)) error(e.message);
        else if (valid()) notice(e.message, 'error');
      }
    }, 'btn btn-danger');
    teamDialog('清理' + heading(row), [
      el('strong', '', storageSize(row.bytes) + ' · ' + row.files + ' 个文件'),
      teamText(workspace), teamText(row.runId), teamText(tower ? towerCleanupNote : detailsCleanupNote),
    ], [teamButton('返回', load), accept]);
    $('teamDialogBody').scrollTop = 0;
    $('teamDialogFoot').firstElementChild.focus();
    notice('');
  }
  function item(row) {
    const container = el('section', 'storage-row');
    const text = el('div');
    const sub = row.kind === 'tower' ? row.appliedAt ? '已应用' : '未应用'
      : (row.receipts ?? 0) + ' 份指令与回执';
    text.append(el('h3', '', heading(row) + ' · ' + storageSize(row.bytes)), teamText(summary(row)), teamText(sub));
    container.append(text);
    if (row.reason || !row.digest) container.append(el('p', 'hint hint-warning', row.reason || '暂不能清理'));
    else {
      const button = teamButton('清理', () => confirm(row), 'btn');
      button.setAttribute('aria-label', '清理' + heading(row) + ' ' + summary(row));
      container.append(button);
    }
    return container;
  }
  async function load() {
    if (!valid()) return;
    const pending = teamText('正在统计当前项目与对话的协作文件…');
    pending.setAttribute('role', 'status');
    teamDialog('协作存储', [pending], []);
    notice('');
    try {
      const { rows, totals, unattributed } = await post('/api/storage', { bindingRevision: revision });
      if (!visible(pending)) return;
      const info = el('div', 'storage-info');
      const location = teamText('当前对话 · ' + (workspace.split('/').filter(Boolean).at(-1) || workspace));
      location.title = workspace;
      info.append(el('strong', '', (totals.unknown ? '已统计 ' : '') + storageSize(totals.bytes)), location);
      const stats = el('div', 'storage-totals');
      for (const [label, bytes] of [['协作快照', totals.records], ['指令与回执', totals.receipts], ['独立副本', totals.towers]]) {
        const cell = el('div');
        cell.append(teamText(label), el('strong', '', storageSize(bytes)));
        stats.append(cell);
      }
      const content = [info, stats];
      if (!rows.length) content.push(teamText('当前对话没有可统计的协作文件。'));
      if (totals.unknown) content.push(teamText(totals.unknown + ' 项无法核实大小，未计入合计。'));
      content.push(...rows.map(item));
      if (unattributed) content.push(teamText('本机另有无法确认归属的旧记录，已排除并保留。'));
      content.push(teamText('按文件大小统计。移入废纸篓后仍会占用磁盘空间。'));
      teamDialog('协作存储', content, [refresh()]);
      $('teamDialogBody').scrollTop = 0;
    } catch (e) {
      if (visible(pending)) error(e.message);
    }
  }
  return load();
}
$('teamStorage').onclick = $('healthStorage').onclick = openStorage;
