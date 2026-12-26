/* ------------------------------------------------------------------- Diff */

const DIFF_STATUS_HINT = { M: '已修改', A: '新增', D: '已删除', R: '已重命名', '?': '未跟踪' };

function renderPatch(file, code = el('pre', 'diff-code')) {
  code.setAttribute('role', 'region');
  code.tabIndex = 0;
  code.setAttribute('aria-label', `${file.path} 的改动内容`);
  if (file.binary) { code.textContent = '二进制文件，不展示内容。'; return code; }
  if (!file.patch) { code.textContent = file.note || (file.lazy ? '正在读取…' : '没有可展示的补丁内容。'); return code; }
  const lines = document.createDocumentFragment();
  for (const line of String(file.patch).split('\n')) {
    const row = el('span', 'diff-line', line || ' ');
    row.dataset.type = line.startsWith('+++') || line.startsWith('---') ? 'meta' : line.startsWith('@@') ? 'hunk' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'ctx';
    lines.append(row);
  }
  code.replaceChildren(lines);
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
  if (state.diff?.runId) nums.hidden = true;
  details.append(summary, renderPatch(file));
  if (file.lazy) {
    const task = state.diff?.runId;
    const route = '/api/diff?' + query({ lazy: '1', file: file.path, ...(task ? { runId: task } : {}) });
    let pending = false;
    details.addEventListener('toggle', async () => {
      if (!details.open || pending) return;
      pending = true;
      try {
        const data = await api(route);
        const patch = data.files?.find(item => item.path === file.path);
        if (!patch || data.runId !== task) throw new Error('文件已变更，请刷新');
        if (!details.isConnected) return;
        // 保留可聚焦的容器，等补丁正文有了实际高度再恢复滚动位置。
        const code = renderPatch(patch, details.querySelector('.diff-code'));
        if (details.patchScroll) {
          [code.scrollTop, code.scrollLeft] = details.patchScroll;
          details.patchScroll = null;
        }
      } catch (e) {
        pending = false;
        details.querySelector('pre').textContent = e.message;
      }
    });
  }
  return details;
}

function renderDiffFiles(files) {
  const box = $('diffFiles');
  const main = $('main');
  const scrollTop = main.scrollTop;
  const previous = new Map([...box.children].map((row) => [row.diffPath, row]));
  let focus = box.contains(document.activeElement) ? document.activeElement : null;

  for (const [index, file] of files.entries()) {
    const old = previous.get(file.path);
    const signature = JSON.stringify([state.diff?.runId, file]);
    const row = old?.diffSignature === signature ? old : diffFileRow(file);
    if (row !== old) {
      row.diffPath = file.path;
      row.diffSignature = signature;
      if (old) {
        row.open = old.open;
        const oldPatch = old.querySelector('.diff-code');
        const patch = row.querySelector('.diff-code');
        const patchScroll = old.patchScroll || [oldPatch.scrollTop, oldPatch.scrollLeft];
        if (old.contains(focus)) {
          focus = row.querySelector(focus.matches('.diff-code') ? '.diff-code'
            : focus.matches('button') ? 'button' : 'summary');
        }
        old.replaceWith(row);
        if (file.lazy) row.patchScroll = patchScroll;
        else [patch.scrollTop, patch.scrollLeft] = patchScroll;
      }
    }
    if (box.children[index] !== row) box.insertBefore(row, box.children[index] || null);
    previous.delete(file.path);
  }
  for (const row of previous.values()) row.remove();
  if (focus?.isConnected && focus !== document.activeElement) focus.focus({ preventScroll: true });
  if (state.tab === 'diff') main.scrollTop = scrollTop;
}

function renderDiff(errorMessage = '') {
  const data = state.diff;
  const files = Array.isArray(data?.files) ? data.files : [];
  const summary = data?.summary || { files: 0, added: 0, deleted: 0 };
  $('diffBranch').hidden = !data?.branch;
  $('diffBranch').textContent = data?.branch || '';
  const count = $('diffCount');
  count.hidden = !(data?.isRepo && files.length);
  count.textContent = String(files.length);
  $('diffSummary').textContent = errorMessage ? '无法读取改动' : !data ? '暂无改动'
    : !data.isRepo ? '当前目录不是 Git 仓库'
    : data.runId ? '本次任务 · ' + files.length + ' 个文件'
      : `${files.length} 个文件 · +${summary.added} −${summary.deleted}${data.partial ? ' · 新增行仅部分统计' : ''}${data.truncated ? ' · 部分补丁未展示' : ''}`;
  renderDiffFiles(files);
  $('diff').hidden = files.length > 0;
  $('diff').textContent = errorMessage || data?.diffStat || data?.status || '暂无改动';
  $('diffToggleAll').disabled = files.length === 0;
  $('diffToggleAll').textContent = state.diffExpanded ? '全部折叠' : '全部展开';
  $('diffToggleAll').setAttribute('aria-expanded', String(state.diffExpanded));
  renderContext();
}

async function loadDiff() {
  const request = ++state.diffRequest;
  let diff;
  try {
    const current = state.status;
    const last = current?.lastRun;
    // Tower 在副本里执行，任务结束时的原仓库快照不包含随后应用的补丁。
    const available = last?.execution !== 'tower' && last?.git?.isRepo && Array.isArray(last.git.changedFiles) &&
      (!current.binding || current.binding.sessionId === last.sessionId) && !current.activeRun;
    $('diffScopes').hidden = !available;
    const runId = available && state.diffScope === 'task' ? last.runId : null;
    diff = await api('/api/diff?' + query({ lazy: '1', ...(runId ? { runId } : {}) }));
  } catch (error) {
    if (request === state.diffRequest) { state.diff = null; renderDiff(error.message); throw error; }
    return;
  }
  if (request !== state.diffRequest) return;
  state.diff = diff;
  renderDiff();
}
