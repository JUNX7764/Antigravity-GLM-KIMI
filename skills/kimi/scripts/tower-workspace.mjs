// Tower owns a disposable local repository. Only an explicitly reviewed patch may
// cross back into the original working tree. Never invoke Git through a shell.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { normalizeWorkspace, sameDir, paths, towerRepoPath as repoPath } from './kimi-lib.mjs';

export { repoPath };

export function gitEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: '/dev/null',
    GIT_CONFIG_KEY_1: 'protocol.allow',
    GIT_CONFIG_VALUE_1: 'never',
    GIT_CONFIG_KEY_2: 'core.fsmonitor',
    GIT_CONFIG_VALUE_2: 'false',
  };
}

function git(cwd, args, input) {
  try {
    return execFileSync('git', args, {
      cwd,
      env: { ...gitEnv(), LC_ALL: 'C' },
      input,
      timeout: 60000,
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (e) {
    if (e.code === 'ENOENT') throw Error('找不到 Git 或工作目录，请检查 Git 安装和目录路径。');
    if (e.code === 'ENOBUFS') throw Error('Git 输出超过 16 MiB，请检查仓库或改动规模。');
    if (e.code === 'ETIMEDOUT') throw Error('Git 检查超时，请稍后重新检查。');
    const detail = String(e.stderr || '').trim().slice(0, 200);
    throw Object.assign(Error(`Git ${args[0]} 失败。${detail}`), { gitStatus: e.status });
  }
}
const read = (dir, ...args) => git(dir, args).toString().trim();
export const branch = 'kimi-integration';
export function inspectBase(root) {
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw Error('目录不存在或不是文件夹，请重新选择。');
  if (isTowerCopy(root)) throw Error('这是 Tower 隔离副本，请选择原始源码仓库。');
  let top;
  try {
    top = read(root, 'rev-parse', '--show-toplevel');
  } catch (e) {
    if (e.gitStatus === 128 && /not a git repository/i.test(e.message) && !fs.existsSync(path.join(root, '.git')))
      throw Error('此目录不是 Git 工作区。请选择源码仓库，或改用普通模式。');
    if (/must be run in a work tree/i.test(e.message)) throw Error('此目录没有 Git 工作树，请选择已检出源码的仓库。');
    throw e;
  }
  if (!sameDir(root, top)) throw Object.assign(Error('当前目录在仓库内，请选择 Git 仓库根目录。'), { repoRoot: top });
  const required = (message, ...args) => {
    try { return read(root, ...args); }
    catch (e) { if (e.gitStatus === 1) throw Error(message); throw e; }
  };
  const ref = required('当前 HEAD 已分离，Tower 需要本地分支。', 'symbolic-ref', '--quiet', '--short', 'HEAD');
  const head = required('仓库还没有提交。请选择有提交记录的源码仓库。', 'rev-parse', '--verify', '--quiet', 'HEAD');
  if (read(root, 'status', '--porcelain=v1', '--untracked-files=normal'))
    throw Error('工作区有未提交或未跟踪的文件，请先处理后再使用 Tower。');
  if (fs.existsSync(path.join(root, '.tower')) || fs.existsSync(path.join(root, '.gitmodules')))
    throw Error('已有 Tower 工作区或 Git 子模块，请先核对并使用独立的干净仓库');
  const index = read(root, 'ls-files', '-sv');
  if (/^. (?:120000|160000) /m.test(index)) throw Error('隔离副本暂不支持符号链接或子模块');
  if (/^[a-zS] /m.test(index))
    throw Error('Git 跳过了部分文件的变更检查，无法核实工作区。请选择完整检出的干净仓库。');
  return {
    ref,
    head,
    common: normalizeWorkspace(read(root, 'rev-parse', '--path-format=absolute', '--git-common-dir')),
  };
}
export function isTowerCopy(workspace) {
  const root = normalizeWorkspace(path.join(paths().stateHome, 'antigravity-tower'));
  const candidate = normalizeWorkspace(workspace);
  return (
    sameDir(root, candidate) ||
    (candidate[root.length] === path.sep && sameDir(root, candidate.slice(0, root.length)))
  );
}
export function hasNewerTowerRun(state, run) {
  return Object.values(state.runs).some((r) => r.towerKey === run.towerKey && r.startedAt > run.startedAt);
}
export function checkBase(run) {
  const base = inspectBase(run.workspace);
  if (base.head !== run.base.head || base.ref !== run.base.ref || base.common !== run.base.common)
    throw Error('原项目分支或提交已变化，保留副本，禁止自动应用。');
}
export function prepareTower(run) {
  const dir = repoPath(run.towerKey);
  if (dir.startsWith(run.workspace + path.sep)) throw Error('副本不能位于原工作区中');
  checkBase(run);
  if (run.towerKey !== run.runId) {
    checkRepo(dir);
    const s = towerState(dir);
    if (!s.sessionId || s.sessionId !== run.sessionId) throw Error('Tower 主控已变化，拒绝接管');
    return dir;
  }
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  fs.mkdirSync(dir, { mode: 0o700 });
  git(dir, ['init', '-q', '-b', branch]);
  // Local upload-pack with no remote, shared objects, credentials or copied .git config.
  git(dir, [
    '-c',
    'protocol.file.allow=always',
    'fetch',
    '--no-tags',
    '--no-recurse-submodules',
    '--',
    run.workspace,
    run.base.head,
  ]);
  git(dir, ['reset', '--soft', run.base.head]);
  git(dir, ['read-tree', '-u', '-m', 'HEAD']);
  git(dir, ['config', 'user.name', 'Kimi Tower']);
  git(dir, ['config', 'user.email', 'tower@localhost.invalid']);
  checkRepo(dir);
  return dir;
}
export function checkRepo(dir) {
  if (
    !fs.lstatSync(path.join(dir, '.git')).isDirectory() ||
    !sameDir(dir, read(dir, 'rev-parse', '--show-toplevel')) ||
    read(dir, 'symbolic-ref', '--short', 'HEAD') !== branch ||
    read(dir, 'remote') ||
    fs.existsSync(path.join(dir, '.git/objects/info/alternates'))
  )
    throw Error('无法核实 Tower 独立仓库，已暂停');
}
export function towerState(dir) {
  const f = path.join(dir, '.tower/comms/state.json');
  if (
    normalizeWorkspace(f) !== normalizeWorkspace(dir) + '/.tower/comms/state.json' ||
    fs.statSync(f).size > 4194304
  )
    throw Error('Tower 状态路径或大小异常');
  const s = JSON.parse(fs.readFileSync(f, 'utf8'));
  if (s.version !== 1 || !Array.isArray(s.missions) || s.base !== branch)
    throw Error('无法确认 Tower 基线或状态版本');
  return s;
}
// Review files are written by the CLI. Only bounded, regular files in the
// expected directory are eligible. A changed upstream schema fails closed.
export function reviewsOf(dir) {
  const folder = path.join(normalizeWorkspace(dir), '.tower/comms/reviews');
  if (!fs.existsSync(folder) || normalizeWorkspace(folder) !== folder) return [];
  const result = [];
  for (const name of fs
    .readdirSync(folder)
    .filter((x) => /^review-.+\.md$/.test(x))
    .slice(-256)) {
    const f = path.join(folder, name);
    const st = fs.lstatSync(f);
    if (!st.isFile() || st.size > 262144) continue;
    const parts = fs.readFileSync(f, 'utf8').split(/^---\s*$/m);
    if (parts.length < 3) continue;
    const fields = Object.fromEntries(
      [...parts[1].matchAll(/^([a-z_]+):[ \t]*(.+)$/gm)].map((m) => [m[1], m[2].trim()]),
    );
    result.push({
      mission: fields.mission,
      target: fields.target,
      reviewer: fields.reviewer,
      seq: Number(fields.seq),
      status: fields.status,
      merge: fields.merge,
      commit: fields.reviewed_commit,
      body: parts.slice(2).join('---').trim().slice(0, 4000),
    });
  }
  return result.sort((a, b) => a.seq - b.seq);
}
export function missionsOf(state, reviews = []) {
  return state.missions.map(
    ({ id, title, status, kind, scope, branch, worktree, deps, tasks, blockers, notes }) => ({
      id,
      title,
      status,
      kind,
      branch,
      worktree,
      scope,
      deps,
      tasks,
      blockers,
      notes,
      reviews: reviews.filter((r) => r.target === branch && r.mission === id),
      agents: (state.roster?.agents || [])
        .filter((a) => a.missionId === id || (branch && a.reviewTarget === branch))
        .map((a) => ({ id: a.agentId, name: a.name, kind: a.kind, status: a.deathStatus })),
    }),
  );
}
export function settled(missions) {
  return (
    missions.length > 0 &&
    missions.every((m) => ['merged', 'abandoned'].includes(m.status)) &&
    missions.some((m) => m.status === 'merged')
  );
}
export function towerDiff(run, missionId) {
  const dir = repoPath(run.towerKey);
  checkRepo(dir);
  const state = towerState(dir);
  if (!state.sessionId || state.sessionId !== run.sessionId) throw Error('Tower 主控不匹配');
  let revision = 'HEAD';
  if (missionId) {
    const m = state.missions.find((m) => m.id === missionId);
    if (!m?.branch || !/^[\w./-]+$/.test(m.branch) || m.branch.includes('..')) throw Error('任务分支不可用');
    revision = 'refs/heads/' + m.branch;
  }
  const tip = read(dir, 'rev-parse', '--verify', revision + '^{commit}');
  const base = missionId ? read(dir, 'merge-base', 'HEAD', tip) : run.base.head;
  const patch = git(dir, [
    'diff',
    '--no-color',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '--no-ext-diff',
    '--no-textconv',
    '--binary',
    '--full-index',
    '--no-renames',
    base,
    tip,
    '--',
  ]);
  const names = git(dir, ['diff', '--no-renames', '--name-only', '-z', base, tip, '--']);
  const files = names.toString().split('\0').filter(Boolean);
  const digest = createHash('sha256').update(base).update(tip).update(patch).digest('hex');
  // Verify all first-parent changes since checkout are independently reviewed
  // merge commits. Reject incidental edits to the integration branch.
  const reviews = reviewsOf(dir);
  const changes = read(dir, 'log', '--no-color', '--no-show-signature', '--first-parent', '--format=%T %P', run.base.head + '..' + (missionId ? 'HEAD' : tip))
    .split('\n')
    .filter(Boolean);
  const missions = missionsOf(state, reviews);
  const unreviewed =
    changes.at(-1)?.split(' ')[1] !== run.base.head ||
    changes.some((line) => {
      const [tree, first, second, extra] = line.split(' ');
      if (!second || extra) return true;
      // Parent IDs alone also match an amended merge. Recompute the clean merge
      // in the disposable repository. No index, branch or working file is changed.
      try {
        if (read(dir, 'merge-tree', '--write-tree', first, second) !== tree) return true;
      } catch {
        // Older Git and manual conflict resolutions require human verification.
        return true;
      }
      return !missions.some((m) => {
        const review = m.reviews.at(-1);
        return (
          m.status === 'merged' &&
          review?.commit === second &&
          review.status === 'clean' &&
          review.merge === 'merge' &&
          m.agents.some((a) => a.kind === 'reviewer' && a.name === review.reviewer)
        );
      });
    });
  const truncated = patch.length > 512 * 1024;
  const reason = (() => {
    if (missionId) return '分支改动仅供预览，请在整合后查看最终 Diff。';
    if (unreviewed) return '未核实独立审查或整合提交，禁止应用。';
    if (!settled(state.missions)) return '仍有任务未完成整合。';
    if (!files.length) return '没有可应用的改动。';
    if (read(dir, 'status', '--porcelain', '--untracked-files=normal')) return '副本存在未提交或未跟踪的文件。';
    if (truncated) return '改动过大，仅预览前 512 KiB。';
    if (!Buffer.from(names.toString()).equals(names) || !Buffer.from(patch.toString()).equals(patch))
      return '文件名或内容含非 UTF-8 数据，仅供预览。';
    if (/^deleted file mode/m.test(patch.toString())) return '包含删除或改名，仅供预览。';
    if (/^GIT binary patch/m.test(patch.toString())) return '包含二进制文件，仅供预览。';
    if (/^(?:new file mode|new mode) (?:120000|160000)/m.test(patch.toString()) ||
        files.some(f => /(^|\/)\.(git|tower)(\/|$)/i.test(f)))
      return '包含符号链接、子模块或内部路径，仅供预览。';
    return '';
  })();
  return {
    tip, digest, files, reason, blocked: !!reason, unreviewed, truncated,
    patch: patch.toString('utf8', 0, 512 * 1024),
  };
}

// Preview and confirmation share eligibility checks. The actual write still
// recomputes the patch and checks the source again after Git's dry run.
export function previewTower(run, missionId) {
  const d = towerDiff(run, missionId);
  if (d.blocked) return d;
  let reason = '';
  if (run.appliedAt) reason = '已应用至原项目，请在工作区核对改动。';
  else if (run.status !== 'done' || run.delivery?.blocked !== false || d.tip !== run.delivery.tip)
    reason = '成果有变化或尚未通过验收，仅供预览。';
  else {
    try { checkBase(run); }
    catch (error) { reason = '原项目暂不可应用。' + error.message; }
  }
  return reason ? { ...d, blocked: true, reason } : d;
}

export function applyTower(run, digest, beforeWrite = () => {}) {
  const d = previewTower(run);
  if (d.blocked) throw Error(d.reason);
  if (!digest || digest !== d.digest) throw Error('成果有变化，请重新检查 Diff');
  for (const file of d.files) {
    const dest = path.resolve(run.workspace, file);
    if (!dest.startsWith(run.workspace + path.sep) || normalizeWorkspace(dest) !== dest)
      throw Error('不允许写入外部路径或符号链接');
  }
  git(run.workspace, ['apply', '--check', '--whitespace=nowarn', '-'], d.patch);
  checkBase(run);
  if (read(repoPath(run.towerKey), 'rev-parse', 'HEAD') !== d.tip) throw Error('整合提交已变化，请重新检查 Diff');
  beforeWrite();
  git(run.workspace, ['apply', '--whitespace=nowarn', '-'], d.patch);
  return d.files;
}
