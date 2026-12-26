import fs from 'node:fs';
import * as lib from '../../skills/kimi/scripts/kimi-lib.mjs';
import { fileState, patchStore } from '../../skills/kimi/scripts/run-patches.mjs';

// 改动详情：/api/diff 在原有快照字段之上补充文件级增删行与 unified diff 预览
// ---------------------------------------------------------------------------

/** 所有文件补丁的总预算，超过就标记 truncated 并停止继续附加，避免大改动把面板拖卡。 */
const DIFF_PATCH_BUDGET = 128 * 1024;
/** 单个未跟踪文件最多读这么多字节做 + 行预览。 */
const UNTRACKED_READ_BUDGET = 32 * 1024;
/** 最多为多少个文件单独取补丁；超出的文件仍然统计行数，只是不带正文。 */
const DIFF_MAX_PATCH_FILES = 80;

/** -z 使用真实文件名。重命名记录的第三列为空，后面依次是旧路径、新路径。 */
function numstatMap(dir, base) {
  const map = new Map();
  const text = lib.gitCapture(dir, ['diff', '--relative', '--numstat', '-z', ...base, '--', '.']);
  const fields = (text || '').split('\0');
  for (let i = 0; i < fields.length; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(fields[i]);
    if (!match) continue;
    const [, added, deleted, raw] = match;
    if (!raw) i += 2;
    const name = raw || fields[i];
    if (name) map.set(name, { added: Number(added) || 0, deleted: Number(deleted) || 0, binary: added === '-' || deleted === '-' });
  }
  return map;
}

/** 未跟踪文件没有 diff 可取：直接读内容生成 + 行预览；二进制（带 NUL 字节）跳过正文。 */
function untrackedPreview(dir, filePath) {
  let handle;
  try {
    const full = fileState(dir, filePath)?.file;
    if (!full) throw new Error('不可预览');
    const stat = fs.lstatSync(full);
    if (!stat.isFile()) return { binary: false, added: 0, deleted: 0, patch: '' };
    handle = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const length = Math.min(stat.size, UNTRACKED_READ_BUDGET);
    const buffer = Buffer.allocUnsafe(length);
    const read = length > 0 ? fs.readSync(handle, buffer, 0, length, 0) : 0;
    const head = buffer.subarray(0, read);
    if (head.includes(0)) return { binary: true, added: 0, deleted: 0, patch: '' };
    const lines = head.toString('utf8').split('\n');
    if (lines.at(-1) === '') lines.pop();
    const clipped = stat.size > UNTRACKED_READ_BUDGET;
    const patch = [
      '--- /dev/null',
      `+++ b/${filePath}`,
      `@@ -0,0 +1,${lines.length} @@`,
      ...lines.map((line) => `+${line}`),
      ...(clipped ? ['… 文件过大，仅预览前 32KB'] : []),
    ].join('\n');
    return { binary: false, added: lines.length, deleted: 0, patch, clipped };
  } catch {
    return { binary: false, added: 0, deleted: 0, patch: '' };
  } finally {
    if (handle !== undefined) { try { fs.closeSync(handle); } catch {} }
  }
}

/** `git status --short` 的两列状态压成单个字母：优先展示索引列（新增/删除/重命名），否则用工作区列。 */
function statusLetter(code) {
  const x = code[0] || ' ';
  const y = code[1] || ' ';
  if (x !== ' ' && x !== '?') return x.toUpperCase();
  if (y !== ' ') return y.toUpperCase();
  return '?';
}

export function workspaceDiff({ dir, lazy, file: requested }) {
  const snapshot = lib.gitSnapshot(dir, { withDiffStat: !requested });
  if (snapshot.statusUnavailable) throw Error('无法读取 Git 状态，请检查仓库和索引后刷新。');
  const empty = { ok: true, ...snapshot, summary: { files: 0, added: 0, deleted: 0 }, files: [], truncated: false };
  if (!snapshot.isRepo) return empty;
  const base = snapshot.head ? ['HEAD'] : ['--cached'];
  const stats = requested ? new Map() : numstatMap(dir, base);
  const files = [];
  let remaining = DIFF_PATCH_BUDGET;
  let truncated = false;
  let patched = 0;
  for (const entry of lib.parseGitStatus(snapshot.status)) {
    const code = String(entry.code || '');
    if (code === '!!') continue;
    const filePath = entry.path;
    if (requested && filePath !== requested) continue;
    const untracked = code.includes('?');
    const stat = stats.get(filePath);
    const file = { status: statusLetter(code), path: filePath, added: stat?.added || 0, deleted: stat?.deleted || 0, binary: stat?.binary === true, patch: '' };
    if (lazy && !requested && !untracked) {
      file.lazy = !file.binary;
    } else if (!truncated && patched < DIFF_MAX_PATCH_FILES) {
      let patch = '';
      if (untracked) {
        const preview = untrackedPreview(dir, filePath);
        file.binary = preview.binary;
        file.added = preview.added;
        if (preview.clipped) file.partial = true;
        file.deleted = 0;
        patch = preview.patch;
      } else {
        const paths = entry.oldPath ? [entry.oldPath, filePath] : [filePath];
        patch = lib.gitCapture(dir, ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--relative', ...base, '--', ...paths]) || '';
        if (patch.startsWith('Binary files') || patch.startsWith('GIT binary patch')) file.binary = true;
      }
      patched += 1;
      const bytes = Buffer.byteLength(patch);
      if (bytes <= remaining) { file.patch = patch; remaining -= bytes; }
      else if (patch.length) { truncated = true; file.note = '补丁超过预览大小限制。'; }
    } else {
      truncated = true;
      if (untracked) file.partial = true;
    }
    if (lazy && !requested && untracked && !file.binary) { file.lazy = true; file.patch = ''; }
    if (file.lazy) file.stamp = fileState(dir, filePath)?.stamp;
    files.push(file);
  }
  const summary = files.reduce((acc, file) => ({ files: acc.files + 1, added: acc.added + file.added, deleted: acc.deleted + file.deleted }), { files: 0, added: 0, deleted: 0 });
  if (requested && !files.length) throw new Error('文件状态已改变，请刷新');
  if (requested) return { ok: true, files };
  return { ok: true, ...snapshot, summary, files, truncated, partial: files.some((f) => f.partial) };
}

// Never substitute a workspace patch when the original task baseline is unavailable.
export function readDiff(p) {
  if (!p.runId) return workspaceDiff(p);
  const { dir, convId, runId, file } = p;
  const state = lib.readStatus();
  const binding = lib.getConversation(state, convId);
  const run = lib.latestFinishedRun(state, r => lib.belongsToConv(r, convId) && lib.sameDir(dir, r.workspace));
  if (!convId || run?.runId !== runId || !run.git?.isRepo || run.git.statusUnavailable ||
      (binding && binding.sessionId !== run.sessionId)) throw new Error('本轮任务已变更，请刷新');
  const git = run.git;
  const names = git.changedFiles || [];
  const old = new Set(lib.parseGitStatus(git.statusBefore).map(x => x.path));
  const states = new Map(lib.parseGitStatus(git.status).map(x => [x.path, x.code]));
  const files = names.map(name => ({ path: name, status: statusLetter(states.get(name) || 'M'), lazy: true }));
  if (!file) return { ok: true, isRepo: true, runId, branch: git.branch, files };
  if (!names.includes(file)) throw new Error('不属于本轮文件');
  const stored = lib.readJsonSafe(patchStore(runId));
  const item = Array.isArray(stored) && stored.find(x => x.name === file);
  const result = { path: file };
  const after = fileState(dir, file);
  if (typeof item?.patch === 'string') result.patch = item.patch;
  else if (!item?.stamp || old.has(file)) result.note = '缺少可比较的原始内容，保留文件记录。';
  else if (!after || item.stamp !== after.stamp) result.note = '任务结束后文件已变化，请查看工作区 Diff。';
  else if (git.headBefore === null || states.get(file)?.includes('?')) {
    const preview = untrackedPreview(dir, file);
    Object.assign(result, preview);
  } else if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(git.headBefore)) {
    const patch = lib.gitCapture(dir, ['--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv',
      '--relative', '--no-renames', git.headBefore, '--', file]);
    if (patch == null || Buffer.byteLength(patch) > DIFF_PATCH_BUDGET) result.note = '无法读取补丁或补丁过大。';
    else result.patch = patch;
  } else result.note = '旧任务没有基线，保留文件记录。';
  return { ok: true, runId, files: [result] };
}
