// Capture only a bounded delta of files already modified before dispatch.
// The before-image stays in memory. Clean tracked files use the starting commit on demand.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { paths, parseGitStatus, workspaceEnv } from './kimi-lib.mjs';

const oneFile = 256 * 1024;
export function fileState(dir, name) {
  try {
    const root = fs.realpathSync(dir);
    const file = path.resolve(root, name);
    const relative = path.relative(root, file);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || fs.realpathSync(file) !== file) return null;
    return { file, size: stat.size, stamp: [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':') };
  } catch (e) { return e.code === 'ENOENT' ? { stamp: 'missing', size: 0 } : null; }
}

export function captureDirty(dir, status) {
  const result = new Map();
  let budget = 4 * 1024 * 1024;
  for (const { path: name } of parseGitStatus(status)) {
    // Avoid keeping an extra copy of common credential files, even in memory.
    if (/(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|credentials(?:\..*)?|id_rsa|id_ed25519|[^/]+\.(?:pem|p12|key))$/i.test(name)) continue;
    const f = fileState(dir, name);
    if (!f || f.size > Math.min(budget, oneFile) || result.size >= 256) continue;
    if (!f.file) { result.set(name, null); continue; }
    let fd;
    try {
      fd = fs.openSync(f.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const bytes = Buffer.alloc(f.size);
      if (fs.readSync(fd, bytes) !== f.size || bytes.includes(0)) continue;
      budget -= f.size;
      result.set(name, bytes);
    } catch { /* No readable baseline. */ }
    finally { if (fd != null) fs.closeSync(fd); }
  }
  return result;
}

export function patchStore(id) {
  if (!/^run-[\w-]+$/.test(id)) throw new Error('无效任务编号');
  return path.join(paths().logsDir, id + '.patches.json');
}

export function storeRunPatches(run, before) {
  if (!run.git?.isRepo || !run.git.changedFiles.length) return;
  const entries = [];
  let remaining = 512 * 1024;
  const stopAt = Date.now() + 2500;
  for (const name of run.git.changedFiles.slice(0, 1000)) {
    const after = fileState(run.workspace, name);
    const item = { name, stamp: after?.stamp };
    entries.push(item);
    if (!after || !before.has(name) || after.size > oneFile || !remaining || Date.now() > stopAt) continue;
    const original = before.get(name);
    if (!original && !after.file) { item.patch = ''; continue; }
    const res = spawnSync('git', ['diff', '--no-index', '--no-color', '--no-ext-diff', '--no-textconv', '-U0', '--',
      original ? '-' : '/dev/null', after.file ? './' + name : '/dev/null'], {
      cwd: run.workspace, env: workspaceEnv(), input: original ?? undefined, encoding: 'utf8', maxBuffer: oneFile, timeout: 1000,
    });
    if (res.error || ![0, 1].includes(res.status)) continue;
    const patch = res.stdout.replace(/^diff --git .*\n/, '').replace(/^index .*\n/, '')
      .replace(/^--- a\/-$/m, () => '--- a/' + name).replace(/^\+\+\+ b\/\.\//m, '+++ b/');
    const size = Buffer.byteLength(patch);
    if (size > remaining) continue;
    item.patch = patch;
    remaining -= size;
  }
  fs.writeFileSync(patchStore(run.runId), JSON.stringify(entries), { mode: 0o600, flag: 'wx' });
}
