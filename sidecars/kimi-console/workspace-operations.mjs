import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as lib from '../../skills/kimi/scripts/kimi-lib.mjs';
import { isUpdateRunning, readUpdateStatus } from '../../skills/kimi/scripts/update-plugin.mjs';
import { hasNewerTowerRun } from '../../skills/kimi/scripts/tower-workspace.mjs';

// The ledger arbitrates with CLI launches and updates, including other sidecars.
// Only reservation and publication take its lock. A killed process loses its slot.
export function checkIdle(state, run, revision, exceptId) {
  const binding = lib.getConversation(state, run.convId);
  if ((binding?.revision || 'none') !== revision ||
      (binding?.workspace && !lib.sameDir(binding.workspace, run.workspace)))
    throw Error('绑定已变化，请刷新');
  if (lib.activeOperations(state).some(op => (!exceptId || op.id !== exceptId) && lib.overlapsProject(op, run)))
    throw Error('当前项目正在应用或清理协作成果，请稍后刷新');
  if (lib.activeRuns(state).some(r => lib.overlapsProject(r, run)))
    throw Error('当前项目仍有任务，请等待结束后再操作');
  if (!run.archived && !['done', 'failed', 'orphaned', 'timeout', 'stopped'].includes(run.status))
    throw Error('无法确认任务已经结束，已保留');
}

export function withReservation(run, revision, action, perform, publish) {
  const id = randomUUID();
  const { workspace, convId, runId, towerKey, base } = run;
  const reservation = { id, action, pid: process.pid, workspace, convId, runId, towerKey,
    startedAt: Date.now(), base: base?.common ? { common: base.common } : undefined };
  // A record may have aged out of the task index. Such records can only be
  // retired via a separately verified, finished and scope-bound team snapshot.
  const check = (state) => {
    checkIdle(state, run, revision, id);
    const update = readUpdateStatus();
    if (update.stage === 'installing' && isUpdateRunning(update)) throw Error('插件正在安装或回滚，请稍后再试');
    const saved = state.runs[runId];
    if ((run.archived ? saved || action !== 'details' : !isDeepStrictEqual(saved, run)) ||
        (action !== 'details' && hasNewerTowerRun(state, run)))
      throw Error('任务状态已变化，请刷新后再操作');
  };
  lib.updateStatus(state => {
    check(state);
    state.workspaceOperations[id] = reservation;
  });
  const assertOwner = (state) => {
    if (state.workspaceOperations[id]?.pid !== process.pid)
      throw Error('已失去本次操作的项目锁，请核实工作区并刷新');
  };
  function beforeWrite() {
    const state = lib.readStatus();
    assertOwner(state);
    check(state);
  }
  let completed = false;
  try {
    perform(beforeWrite);
    completed = true;
  } finally {
    lib.updateStatus(state => {
      assertOwner(state);
      if (completed) publish(state);
      delete state.workspaceOperations[id];
    }, { timeoutMs: 15000 });
  }
  return { ok: true };
}
