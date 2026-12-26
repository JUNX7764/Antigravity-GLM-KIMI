import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import * as lib from '../../skills/kimi/scripts/kimi-lib.mjs';
import { save, storage, snapshot } from '../../skills/kimi/scripts/collaboration.mjs';
import { previewTower, checkRepo, repoPath, applyTower, hasNewerTowerRun } from '../../skills/kimi/scripts/tower-workspace.mjs';
import { checkIdle, withReservation } from './workspace-operations.mjs';
import { confirmedTrash, towerDetails } from './storage.mjs';

function owned(state, p) {
  const conv = lib.normalizeConvId(p.convId);
  const r = state.runs[p.runId];
  if (
    !conv ||
    !r ||
    typeof p.runId !== 'string' ||
    r.runId !== p.runId ||
    !p.workspace ||
    r.convId !== conv ||
    !lib.sameDir(r.workspace, p.workspace) ||
    !['tower', 'swarm'].includes(r.execution)
  )
    throw Error('当前对话或项目不拥有该协作任务');
  return r;
}
export function historyFor(state, convId, workspace) {
  if (!convId) return [];
  return Object.values(state.runs)
    .filter(
      (r) =>
        !r.detailsCleanedAt && r.convId === convId && lib.sameDir(r.workspace, workspace) && ['tower', 'swarm'].includes(r.execution),
    )
    .sort((a, b) => b.startedAt - a.startedAt)
    .map(({ runId, execution, status, towerKey, startedAt, cleanedAt, appliedAt, sessionId }) => ({
      runId,
      execution,
      status,
      towerKey,
      startedAt,
      cleanedAt,
      appliedAt,
      sessionId,
    }));
}
export function teamData(p) {
  const state = lib.readStatus();
  const r = owned(state, p);
  const team = snapshot(r.runId, r);
  const newest = !hasNewerTowerRun(state, r);
  return { ok: true, team, newest, dir: r.towerKey && !r.cleanedAt ? repoPath(r.towerKey) : null };
}
export function manage(p) {
  const state = lib.readStatus();
  const run = owned(state, p);
  if (run.execution !== 'tower' || !run.towerKey || run.cleanedAt || hasNewerTowerRun(state, run))
    throw Error('请选择尚未清理的副本最新任务');
  checkIdle(state, run, p.bindingRevision);
  if (p.action === 'diff') return { ok: true, diff: previewTower(run, p.missionId) };
  const dir = lib.normalizeWorkspace(repoPath(run.towerKey));
  if (p.action === 'trash-preview') {
    checkRepo(dir);
    return { ok: true, ...towerDetails(run) };
  }
  if (!['apply', 'trash'].includes(p.action) || p.confirm !== run.runId || !p.digest)
    throw Error('须明确确认本次操作');
  return withReservation(run, p.bindingRevision, p.action, beforeWrite => {
    if (p.action === 'trash') {
      checkRepo(dir);
      if (lib.detectWorkspaceConflicts(dir).conflicts.length)
        throw Error('副本不完整或仍有进程占用，已保留');
      confirmedTrash(dir, towerDetails(run), p.digest, beforeWrite);
    } else {
      if (run.appliedAt || lib.detectWorkspaceConflicts(run.workspace).conflicts.length)
        throw Error('已应用或原项目仍有任务');
      applyTower(run, p.digest, beforeWrite);
    }
  }, current => {
    const key = p.action === 'apply' ? 'appliedAt' : 'cleanedAt';
    const timestamp = Date.now();
    for (const x of [...Object.values(current.runs), current.lastRun])
      if (x?.towerKey === run.towerKey) x[key] = timestamp;
    const binding = lib.getConversation(current, run.convId);
    if (binding?.towerRunId === run.runId && binding.revision === p.bindingRevision)
      lib.setConversation(current, run.convId, {
        towerRunId: null,
        execution: 'normal',
        workerModel: '',
        budget: 0,
        budgetBasis: 'net',
        concurrency: 4,
        pool: '',
      });
  });
}

export async function control(p) {
  const state = lib.readStatus(),
    r = owned(state, p);
  if (
    !['answer', 'stop', 'steer'].includes(p.action) ||
    r.status !== 'running' ||
    r.stopRequested ||
    !lib.isPidAlive(r.pid)
  )
    throw Error('任务已结束或操作无效');
  const dir = storage(r.runId),
    id = randomUUID();
  const cmd = {
    action: p.action,
    id,
    taskId: p.taskId,
    text: String(p.text || '').trim(),
    allow: p.allow === true,
    interactionId: p.interactionId,
    answers: p.answers,
  };
  if (cmd.action === 'steer' && (!cmd.text || cmd.text.length > 8000)) throw Error('补充内容需为 1–8000 字');
  if (cmd.action === 'answer' && !cmd.interactionId) throw Error('未选择问题');
  save(dir, 'cmd-' + id + '.json', cmd);
  const ack = path.join(dir, 'ack-' + id);
  for (let i = 0; i < 100; i++) {
    if (fs.existsSync(ack)) return JSON.parse(fs.readFileSync(ack, 'utf8'));
    await sleep(100);
  }
  throw Error('尚未收到处理回执，请刷新核实，不要重复发送。');
}

// Only the desktop sidecar registers this handler. Use the same supervisor and
// locked launch checks as the CLI. No shell text or runtime flags from the form.
export async function startTeam(p) {
  const conv = lib.normalizeConvId(p.convId);
  const state = lib.readStatus();
  const binding = lib.getConversation(state, conv);
  if (
    !binding ||
    !p.workspace ||
    !lib.sameDir(binding.workspace, p.workspace) ||
    !['swarm', 'tower'].includes(binding.execution) ||
    !binding.revision ||
    binding.revision !== p.bindingRevision ||
    binding.forceResumeApproval ||
    p.confirm !== binding.execution ||
    binding.model !== p.model
  )
    throw Error('请刷新并确认当前项目、模型和执行模式。强制续聊请通过宿主审批。');
  const prompt = typeof p.prompt === 'string' ? p.prompt.trim() : '';
  if (!prompt || prompt.length > 8000) throw Error('请输入 1–8000 字的任务要求');
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith('ANTIGRAVITY_')) delete env[name];
  return new Promise((resolve, reject) => {
    const child = fork(
      new URL('../../skills/kimi/scripts/run-kimi.mjs', import.meta.url),
      ['run', '--workspace', binding.workspace, '--conv-id', conv, '--expect-revision', binding.revision],
      { cwd: binding.workspace, execArgv: [], env, stdio: ['pipe', 'pipe', 'ignore', 'ipc'] },
    );
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      if (output.length < 65536) output += chunk;
    });
    child.once('error', reject);
    child.once('message', ({ runId }) => {
      try {
        const run = owned(lib.readStatus(), { runId, convId: conv, workspace: binding.workspace });
        if (
          run.supervisorPid !== child.pid ||
          !run.pid ||
          run.execution !== binding.execution ||
          run.model !== binding.model ||
          run.status !== 'running'
        )
          throw Error('未核实派活回执，请查看任务状态，勿重复发送');
        resolve({ ok: true, runId });
      } catch (e) {
        reject(e);
      }
    });
    child.once('close', () => {
      let result;
      try {
        result = JSON.parse(output);
      } catch {}
      const detail = result?.blocked || result?.error;
      reject(
        Error(
          [detail?.message, detail?.hint].filter(Boolean).join('。') || '未取得任务编号，请核对状态，勿重复发送',
        ),
      );
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}
