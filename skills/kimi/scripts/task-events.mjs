// A Bash tool result can be a receipt. Only the matching lifecycle event knows its outcome.
export function observeTask(tasks, event) {
  const info = event.info;
  if (info?.kind !== 'process' || !info.taskId || !info.parentToolCallId) return;
  const previous = tasks.get(info.parentToolCallId);
  if (!info.detached && !previous) return;
  const ended = event.type === 'task.terminated';
  if (ended && previous && previous.id !== info.taskId) return;
  const startedAt = info.startedAt ?? previous?.startedAt ?? event.time;
  const endedAt = ended ? info.endedAt ?? event.time : null;
  const exit = Number.isInteger(info.exitCode) ? info.exitCode : null;
  const status = !ended ? 'running' : info.status === 'completed' && !exit ? 'done' :
    info.status === 'killed' ? 'stopped' : info.status === 'timed_out' ? 'timeout' : 'error';
  tasks.set(info.parentToolCallId, {
    id: info.taskId, status, exit, startedAt, endedAt,
    durationMs: endedAt >= startedAt && endedAt != null ? endedAt - startedAt : null,
  });
}

export function taskSummary(tasks, from, until) {
  const counts = { failed: 0, running: 0, done: 0 };
  for (const t of tasks.values()) {
    if (!(t.startedAt >= from) || t.startedAt > until) continue;
    if (t.status === 'running') counts.running++;
    else if (t.status === 'done') counts.done++;
    else counts.failed++;
  }
  return counts;
}

export function taskNotice(counts) {
  if (!counts) return '';
  return [counts.failed && ('后台命令异常 ' + counts.failed + ' 项，请复核结果'),
    counts.running && ('后台命令 ' + counts.running + ' 项尚未收到结束记录')].filter(Boolean).join('。');
}

// Latest measured main-turn usage, not cumulative billing or a live token counter.
export function turnUsage(e) {
  if (e.type !== 'usage.record' || e.usageScope !== 'turn' || !e.model) return null;
  const u = e.usage;
  if (u?.inputOther == null || u.output == null) return null;
  const parts = [u.inputOther, u.inputCacheRead ?? 0, u.inputCacheCreation ?? 0, u.output];
  if (!parts.every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  const tokens = parts.reduce((a, b) => a + b, 0);
  return tokens > 0 ? { model: e.model, tokens, time: e.time } : null;
}
