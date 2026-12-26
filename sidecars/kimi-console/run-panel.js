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
  $('taskLogs').hidden = !logs.length || !!activity.turnId;
  $('logCount').textContent = '最近 ' + logs.length + ' 条';
  const scope = state.logScope;
  const signature = JSON.stringify([scope, logs]);
  if ($('logList').contentSignature === signature) return;
  $('logList').contentSignature = signature;
  const rows = logs.filter((l) => inLogScope(l.kind, scope)).map((l) => {
    const row = el('span', 'log-line', l.text);
    row.dataset.kind = l.kind;
    return row;
  });
  const box = clear($('logList'));
  if (!rows.length) box.append(el('p', 'hint', logs.length ? '这个范围内没有日志。' : '暂无日志'));
  else box.append(...rows);
}

function paintRunChanges(run) {
  const details = $('runChanges');
  const tower = !!run?.towerKey;
  const entries = tower ? run.delivery?.files : run?.git?.changedFiles;
  const files = Array.isArray(entries) ? entries : null;
  const signature = files ? JSON.stringify([run.runId, files, run.appliedAt]) : '';
  if ((details.dataset.signature || '') === signature) return;
  details.dataset.signature = signature;
  details.open = false;
  details.hidden = !files;
  $('runChangesCount').textContent = files ? `${tower ? '副本改动' : '本轮改动'} ${files.length} 个文件` : '';
  $('runChangeFiles').hidden = !files?.length;
  $('runChangesDiff').hidden = !files?.length || (tower && !run.appliedAt);
  $('runChangeFiles').replaceChildren(...(files || []).map((file) => {
    const item = el('li');
    item.append(el('code', '', file));
    return item;
  }));
}

function paintUsage() {
  const usage = activity.data?.usage;
  const model = state.models.find(m => m.alias === usage?.model);
  const limit = model?.maxContextSize;
  const meter = $('contextMeter');
  meter.hidden = !usage?.tokens || !limit || !activity.session || !!activity.turnId || activity.session !== (state.status?.activeRun?.sessionId || state.status?.binding?.sessionId || state.status?.lastRun?.sessionId);
  if (meter.hidden) return;
  const percent = Math.round(100 * usage.tokens / limit);
  const high = percent >= 85;
  meter.dataset.high = String(high);
  $('usageLabel').textContent = '上次上下文约 ' + percent + '%' + (high ? ' · 接近上限，建议压缩或新开会话' : '');
  meter.title = usage.tokens.toLocaleString() + ' / ' + limit.toLocaleString() + ' tokens · 最近一次主会话输入、缓存与输出合计';
  $('usageProgress').value = Math.min(100, percent);
}

function paintClock(run) {
  const left = $('timeRemaining');
  const supervised = run?.status === 'running' && run.supervised !== false && !run.stopRequested;
  const idle = run?.idleMs ? run.lastActivityAt + run.idleMs + (run.idleGraceMs || 0) : Infinity;
  const total = run?.deadlineAt || Infinity;
  const end = Math.min(idle, total);
  left.hidden = !supervised || !Number.isFinite(end);
  if (!left.hidden) left.textContent = (idle < total ? '无进展时限' : '总时限') + '剩余 ' + formatDuration(Math.max(0, Math.ceil((end - Date.now()) / 1000)));
  $('extendRun').hidden = !supervised || !run.deadlineAt || end <= Date.now() || run.convId !== state.convId;
}

function paintRun(data) {
  const active = !!data.activeRun;
  $('stop').hidden = !active;
  $('runProgress').hidden = !active;
  $('taskDot').hidden = !active;
  const matchingFinishedRun = data.lastRun && (!data.binding || data.binding.towerRunId===data.lastRun.runId ||
    (!data.binding.sessionId && !data.binding.towerRunId && deliveryStatus(data.lastRun)) ||
    (data.binding.sessionId || '') === (data.lastRun.sessionId || '')) ? data.lastRun : null;
  const run = data.activeRun || matchingFinishedRun;
  const review = (run?.status === 'failed' && run.intercepted) ||
    (run?.status === 'done' && (run.intercepted || run.team?.issues?.total || run.background?.failed || run.background?.running));
  const waiting=run?.towerKey && run.status==='done' && !run.appliedAt && !run.cleanedAt;
  const statusText = active ? '运行中' : deliveryStatus(run) ||
    (review ? '待复核' : waiting ? (run.delivery?.blocked ? '仅供预览' : '等待验收') : RUN_STATUS_TEXT[run?.status] || run?.status || '');
  const tabStatus = run?.status === 'orphaned' ? '已结束'
    : run?.appliedAt ? '已应用' : run?.cleanedAt ? '已清理' : statusText;
  const badge = $('taskTabStatus');
  if (badge.title !== statusText || badge.textContent !== tabStatus) {
    badge.textContent = tabStatus;
    badge.title = statusText;
    $('taskAnnouncement').textContent = statusText ? `Kimi 任务：${statusText}` : '';
  }
  badge.hidden = !tabStatus;
  paintRunChanges(active ? null : matchingFinishedRun);
  paintClock(data.activeRun);
  $('continueRun').hidden = !data.mayContinue;
  $('continueRun').title = '沿用原会话，核对已修改文件后继续未完成的工作';
  $('runEmpty').hidden = !!run;
  $('goConfig').hidden = !!data.binding;
  // 步骤和状态常常是同一句话（比如都是「已完成」），相同时只显示一次
  const step = !review && !run?.appliedAt && !run?.cleanedAt && run?.step && run.step !== statusText ? run.step : '';
  const gitHint = run?.git?.isRepo === false || run?.git?.statusUnavailable ? 'Git 信息不可用，未统计文件改动' : '';
  $('run').textContent = run ? ([statusText, step, gitHint].filter(Boolean).join(' · ') || '暂无任务') : '暂无任务';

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
    if (active && run.lastActivityAt) add('距上次进展', formatDuration(Math.max(0, Math.round((Date.now() - run.lastActivityAt) / 1000))));
    if (run.exitCode !== null && run.exitCode !== undefined) add('退出码', String(run.exitCode));
    if (active) startRunTicker(data.activeRun.startedAt || (Date.now() - (data.elapsedSeconds || 0) * 1000));
    else stopRunTicker();
  } else {
    stopRunTicker();
  }

  const diagnostics = [run?.background?.failed && ('后台命令异常 ' + run.background.failed + ' 项，请复核结果'),
    run?.background?.running && ('尚有 ' + run.background.running + ' 项后台命令未收到结束记录'),
    !active && run?.team?.usageIncomplete && '服务商回执不全，本轮实际用量未知。',
    run?.supervised === false && active && (run.team ? '等待已取消，协作任务仍在后台执行并检查时限。' : '等待已取消，任务仍在后台执行，原计时器已停止。'),
    run?.apiError?.message, run?.cliErrorLine, run?.team?.issues?.message ||
      (run?.intercepted && '有操作被拒绝或权限策略拦截，请核对。')].filter((text, i, all) => text && all.indexOf(text) === i);
  $('runDiagnostics').hidden = diagnostics.length === 0;
  $('runDiagnosticsText').textContent = diagnostics.join('\n');
  $('runDiagnosticsText').style.whiteSpace = 'pre-wrap';
}
