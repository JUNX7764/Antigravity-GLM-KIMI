// Inspect only the collaboration roots. No normal logs, credentials, original
// projects or session directories are cleanup targets.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import * as lib from '../../skills/kimi/scripts/kimi-lib.mjs';
import { moveToTrash } from '../../skills/kimi/scripts/runtime.mjs';
import { checkRepo, hasNewerTowerRun, repoPath } from '../../skills/kimi/scripts/tower-workspace.mjs';
import { checkIdle, withReservation } from './workspace-operations.mjs';

const runName = /^run-[a-z0-9-]+$/i;
const receipt = /^(?:(?:sent-)?cmd-[0-9a-f-]+\.json|ack-[0-9a-f-]+)$/;
const stat = file => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const changed = '内容已变化，请重新查看占用后再确认';
const unverified = '无法核实记录或目录，已保留';
const MAX_ENTRIES = 200000;

function scope(p) {
  const convId = lib.normalizeConvId(p.convId);
  if (!convId || typeof p.workspace !== 'string' || !path.isAbsolute(p.workspace))
    throw Error('请先选择当前对话和项目');
  return { convId, workspace: lib.normalizeWorkspace(p.workspace) };
}
function matches(run, target) {
  return run && ['tower', 'swarm'].includes(run.execution) && run.convId === target.convId &&
    run.workspace && lib.sameDir(run.workspace, target.workspace);
}

function readRecord(id, expected) {
  const dir = lib.teamStorage(id);
  const data = stat(path.join(dir, 'team.json'));
  if (!data?.isFile() || data.size > 16n * 1024n * 1024n) return null;
  return lib.readTeamSnapshot(id, expected);
}

// Only a scoped, finished snapshot can stand in for a pruned task index entry.
// Older snapshots with no project identity never gain a delete action.
function archivedRun(id) {
  const team = readRecord(id);
  if (!team?.convId || !team.workspace || !path.isAbsolute(team.workspace) ||
      !Number.isSafeInteger(team.startedAt) || !Number.isSafeInteger(team.finishedAt) ||
      team.finishedAt < team.startedAt) return null;
  const { execution, workspace, convId, startedAt, towerKey, sessionId } = team;
  return { runId: id, execution, workspace, convId, startedAt, towerKey, sessionId, archived: true };
}

// Use logical file sizes. Never follow symlinks, special files or nested mounts.
// Fingerprint identity and nanosecond metadata, not just the aggregate byte count.
function inventory(dir, kind) {
  const root = stat(dir);
  if (!root) return null;
  if (!root.isDirectory() || lib.normalizeWorkspace(dir) !== dir) throw Error(unverified);
  const hash = createHash('sha256').update(kind).update(dir);
  const stack = [''];
  let bytes = 0, files = 0, entries = 0, receiptBytes = 0, receipts = 0;
  while (stack.length) {
    const relative = stack.pop();
    const info = relative ? stat(path.join(dir, relative)) : root;
    if (!info || info.dev !== root.dev) throw Error(unverified);
    hash.update(JSON.stringify([relative, ...[info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].map(String)]));
    if (info.isDirectory()) {
      if (relative && kind === 'details') throw Error(unverified);
      const names = fs.readdirSync(path.join(dir, relative)).sort();
      if ((entries += names.length) > MAX_ENTRIES) throw Error('目录超过 20 万项，暂停统计与清理');
      for (const name of names) stack.push(path.join(relative, name));
    } else if (info.isFile()) {
      const size = Number(info.size);
      if (kind === 'details' && relative !== 'team.json') {
        if (!receipt.test(relative)) throw Error('存在未识别文件，已保留');
        receiptBytes += size;
        receipts++;
      }
      bytes += size;
      files++;
    } else if (kind === 'tower' && info.isSymbolicLink()) {
      // Include the link itself, never the target. Moving the copy moves only that link.
      bytes += Number(info.size);
      files++;
    } else throw Error(unverified);
  }
  return { files, bytes, receipts, receiptBytes, digest: hash.digest('hex') };
}

export function towerDetails(run) {
  if (!run.towerKey || run.cleanedAt) return null;
  return inventory(lib.normalizeWorkspace(repoPath(run.towerKey)), 'tower');
}
function teamDetails(run) {
  const data = inventory(lib.teamStorage(run.runId), 'details');
  if (!data) return null;
  const team = readRecord(run.runId, run);
  if (!team || (run.archived && (!team.finishedAt || !team.workspace || !team.convId)))
    return { ...data, reason: unverified };
  if (run.towerKey && !run.cleanedAt && stat(repoPath(run.towerKey)))
    return { ...data, reason: '请先核对并清理独立副本，以保留验收记录' };
  return data;
}

function blocked(state, run, revision) {
  try {
    checkIdle(state, run, revision);
    return '';
  } catch (error) { return error.message; }
}
export function storageSummary(p) {
  const target = scope(p);
  const state = lib.readStatus();
  const rows = [];
  let unattributed = 0;
  const add = (kind, run, read) => {
    let data;
    try { data = read(run); }
    catch (error) { data = { reason: error.code ? unverified : error.message }; }
    if (!data) return;
    let reason = data.reason || blocked(state, run, p.bindingRevision);
    if (!reason && kind === 'tower') {
      try { checkRepo(repoPath(run.towerKey)); }
      catch { reason = '未能核实独立 Git 副本，已保留'; }
    }
    const { runId, execution, startedAt, appliedAt } = run;
    rows.push({ kind, runId, execution, startedAt, appliedAt, ...data, reason,
      digest: reason ? undefined : data.digest });
  };
  const seen = new Set();
  const runs = Object.values(state.runs).filter(run => matches(run, target) && runName.test(run.runId))
    .sort((a, b) => b.startedAt - a.startedAt);
  for (const run of runs) {
    if (!run.detailsCleanedAt) add('details', run, teamDetails);
    if (run.execution === 'tower' && run.towerKey && !run.cleanedAt && !seen.has(run.towerKey) &&
        !hasNewerTowerRun(state, run)) {
      seen.add(run.towerKey);
      add('tower', run, towerDetails);
    }
  }
  const root = path.join(lib.normalizeWorkspace(lib.paths().stateHome), 'antigravity-teams');
  const rootInfo = stat(root);
  if (rootInfo) {
    if (!rootInfo.isDirectory() || lib.normalizeWorkspace(root) !== root) throw Error(unverified);
    for (const id of fs.readdirSync(root)) {
      if (!runName.test(id) || Object.hasOwn(state.runs, id)) continue;
      let run;
      try { run = archivedRun(id); } catch {}
      if (!run) unattributed++;
      else if (matches(run, target)) add('details', run, teamDetails);
    }
  }
  rows.sort((a, b) => b.startedAt - a.startedAt);
  const totals = { records: 0, receipts: 0, towers: 0, bytes: 0, unknown: 0 };
  for (const row of rows) {
    if (row.bytes === undefined) { totals.unknown++; continue; }
    totals.bytes += row.bytes;
    if (row.kind === 'tower') totals.towers += row.bytes;
    else {
      totals.receipts += row.receiptBytes;
      totals.records += row.bytes - row.receiptBytes;
    }
  }
  return { ok: true, rows, totals, unattributed };
}

export function confirmedTrash(dir, data, digest, beforeWrite) {
  if (!data || data.reason || !digest || data.digest !== digest) throw Error(data?.reason || changed);
  beforeWrite();
  if (!moveToTrash(dir, 30000)) throw Error('无法确认已移入废纸篓，请检查系统 trash 命令并刷新核对');
}
export function cleanDetails(p) {
  const { runId, bindingRevision } = p;
  const target = scope(p);
  if (typeof runId !== 'string' || !runName.test(runId) || p.confirm !== runId || !p.digest)
    throw Error('须明确确认本次清理');
  const state = lib.readStatus();
  const run = state.runs[runId] || archivedRun(runId);
  if (!matches(run, target) || run.runId !== runId || run.detailsCleanedAt)
    throw Error('当前对话或项目没有这份协作记录');
  const reason = blocked(state, run, bindingRevision);
  if (reason) throw Error(reason);
  return withReservation(run, bindingRevision, 'details', beforeWrite => {
    const dir = lib.teamStorage(runId);
    confirmedTrash(dir, teamDetails(run), p.digest, beforeWrite);
  }, current => {
    for (const record of [current.runs[runId], current.lastRun])
      if (record?.runId === runId) record.detailsCleanedAt = Date.now();
  });
}
