// Restrict filesystem writes in the CLI and its descendants. The supervisor,
// Git preflight and user-confirmed apply are deliberately outside this process.
import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { paths, sameDir, normalizeWorkspace, trashOrRemove, readJsonSafe, isPidAlive, KIMI_HOME_LINKS } from './runtime.mjs';
import { checkLoginPaths, managedAccount, prepareRefresh } from './oauth-refresh.mjs';

// Files visible to Kimi through a private profile. Policies below only permit
// writes to the work area, session data and the task's disposable runtime.
const userFiles = ['config.toml', ...KIMI_HOME_LINKS];
const runPrefix = 'kimi-run-';
const runOwnerFile = '.run-owner.json';

function subdirectory(root, name) {
  const target = path.join(root, name);
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(target).isDirectory() || fs.realpathSync(target) !== target)
    throw Error('Kimi 运行目录不应指向其他位置，已停止派活。');
  return target;
}

function writableFile(root, name) {
  const target = path.join(root, name);
  let info = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!info) {
    try {
      const fd = fs.openSync(target, 'wx', 0o600);
      fs.closeSync(fd);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    info = fs.lstatSync(target, { throwIfNoEntry: false });
  }
  if (!info?.isFile() || fs.realpathSync(target) !== target)
    throw Error('Kimi 运行文件不应指向其他位置，已停止派活。');
  return target;
}

function macPolicy(dirs, denied, files = [], pinned) {
  const args = [];
  const match = (kind, file) => {
    const id = 'P' + args.length;
    args.push('-D', id + '=' + file);
    return '(' + kind + ' (param "' + id + '"))';
  };
  const allow = [...dirs.map(d => match('subpath', d)), ...files.map(f => match('literal', f))];
  const deny = denied.map(d => match('subpath', d));
  // Supply every path as data. Spaces, quotes and parentheses are valid filenames.
  args.push('-p', '(version 1)(allow default)(deny file-write*)' +
    '(allow file-write* (literal "/dev/null") (literal "/dev/tty") ' + allow.join(' ') + ')' +
    (deny.length ? '(deny file-write* ' + deny.join(' ') + ')' : '') +
    (pinned ? '(deny file-write-unlink ' + match('literal', pinned) + ')' : ''));
  return args;
}

function linuxPolicy(dirs, denied, service = false, files = []) {
  // Keep the bwrap monitor outside the application's process group. The KAP
  // service belongs to its runner, but normal jobs may outlive their supervisor.
  const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--new-session'];
  if (service) args.push('--die-with-parent');
  for (const name of [...dirs, ...files]) args.push('--bind', name, name);
  for (const name of denied) args.push('--ro-bind', name, name);
  return [...args, '--'];
}

export function fenceProgram() {
  const program = { darwin: '/usr/bin/sandbox-exec', linux: '/usr/bin/bwrap' }[process.platform];
  const missing = '当前系统缺少工作区写入隔离。macOS 需要 sandbox-exec，Linux 需要 bubblewrap，未启动 Kimi。';
  if (!program) throw Error(missing);
  // A binary may be installed but unable to create a sandbox (e.g. user
  // namespaces denied on Ubuntu). Check this before recording a task as started.
  const policy = process.platform === 'darwin' ? macPolicy([], []) : linuxPolicy([], []);
  const probe = childProcess.spawnSync(program, [...policy, '/usr/bin/true'], {
    cwd: '/', stdio: 'ignore', timeout: 3000, killSignal: 'SIGKILL', env: { PATH: '/usr/bin:/bin' },
  });
  if (probe.error?.code === 'ENOENT') throw Error(missing);
  if (probe.error || probe.status !== 0) {
    const hint = process.platform === 'linux' ? '请检查 bubblewrap 的执行权限、用户命名空间和 AppArmor 设置。'
      : '请检查 sandbox-exec 的执行权限和系统策略。';
    throw Error('无法启用工作区写入隔离，未启动 Kimi。' + hint);
  }
  return program;
}

export function fencedCommand(bin, args, env, workspace, original, profile) {
  const program = fenceProgram();
  const dir = fs.realpathSync(workspace);
  if (dir === path.parse(dir).root || !fs.statSync(dir).isDirectory())
    throw Error('请指定具体项目目录，不能在文件系统根目录运行。');
  const { home, stateHome } = paths();
  checkLoginPaths(normalizeWorkspace(home), dir, normalizeWorkspace(stateHome));
  fs.mkdirSync(stateHome, { recursive: true, mode: 0o700 });
  const root = fs.realpathSync(home);
  const state = fs.realpathSync(stateHome);
  const source = fs.realpathSync(env.KIMI_CODE_HOME || root);
  const account = managedAccount(root, args, env, profile);
  const writable = [dir, ...['sessions', 'locks', 'logs'].map(name => subdirectory(root, name))];
  const writableFiles = [writableFile(root, 'session_index.jsonl')];
  const denied = original ? [original.workspace, original.base.common].map(p => fs.realpathSync(p)) : [];
  if (denied.some(protectedPath => sameDir(protectedPath, dir) || dir.startsWith(protectedPath + path.sep)))
    throw Error('执行副本不能位于受保护的原项目内。');
  const temp = fs.mkdtempSync(path.join(subdirectory(state, '.tmp'), runPrefix));
  const ownerPath = path.join(temp, runOwnerFile);
  let configFd, refresh;
  let configIdentity = null;
  const writeOwner = (childPid) =>
    fs.writeFileSync(
      ownerPath,
      JSON.stringify({ name: path.basename(temp), supervisor: process.pid, child: childPid, configIdentity }),
      { mode: 0o600 },
    );
  const cleanup = () => {
    refresh?.stop();
    if (configFd !== undefined) {
      // The descriptor always points at our own file, even after a rename.
      try { fs.ftruncateSync(configFd, 0); }
      catch { return false; }
      finally { fs.closeSync(configFd); configFd = undefined; }
    }
    return trashOrRemove(temp, 10000);
  };
  try {
    writeOwner(null);
    denied.push(ownerPath);
    const scratch = account ? subdirectory(temp, 'scratch') : temp;
    if (args[0] === 'web' && process.platform === 'darwin') {
      // The CLI extracts 32 MB of static UI files on every cold start. Reuse
      // only these assets, never the user's executable/native cache.
      const cache = subdirectory(state, 'antigravity-kimi-web-cache');
      const web = path.join(scratch, 'Library/Caches/kimi-code');
      fs.mkdirSync(web, { recursive: true, mode: 0o700 });
      fs.symlinkSync(cache, path.join(web, 'web'));
      writable.push(cache);
    }
    const runtime = subdirectory(temp, 'runtime');
    if (account) {
      refresh = prepareRefresh({
        root, account, temp, runtime, bin, writable,
        helperCommand(argv, dirs) {
          const limits = process.platform === 'darwin' ? macPolicy(dirs, []) : linuxPolicy(dirs, [], true);
          return { bin: program, args: [...limits, ...argv] };
        },
      });
      writable.push(runtime, refresh.gate);
    }
    writable.push(scratch);
    for (const name of userFiles) {
      if (name === 'credentials' && account) continue;
      if (profile && name === 'config.toml') continue;
      let src = path.join(source, name);
      if (name !== 'config.toml' && !fs.existsSync(src) && source !== root) src = path.join(root, name);
      if (fs.existsSync(src)) fs.symlinkSync(src, path.join(runtime, name));
    }
    if (profile) {
      const config = path.join(runtime, 'config.toml');
      configFd = fs.openSync(config, 'wx', 0o600);
      const info = fs.fstatSync(configFd);
      configIdentity = `${info.dev}:${info.ino}`;
      fs.writeFileSync(configFd, profile.text);
      writeOwner(null);
      denied.push(config);
    }
    const policy = process.platform === 'darwin'
      ? macPolicy(writable, denied, writableFiles, refresh?.gate)
      : linuxPolicy(writable, denied, args[0] === 'web', writableFiles);
    return {
      bin: program, args: [...policy, bin, ...args],
      env: { ...env, ...profile?.env, KIMI_CODE_HOME: runtime, TMPDIR: scratch + path.sep, TEMP: scratch, TMP: scratch,
        XDG_CACHE_HOME: scratch, ...(args[0] === 'web' ? { HOME: scratch } : {}),
        ...(account ? { KIMI_DISABLE_OAUTH_LOCK: '0' } : {}) },
      mark(childPid, fail) {
        refresh?.start(fail);
        writeOwner(childPid);
      },
      drainRefresh: refresh?.drain,
      cleanup,
    };
  } catch (e) {
    cleanup();
    throw e;
  }
}

export function reapRunTemps() {
  const { stateHome } = paths();
  if (!fs.existsSync(stateHome)) return;
  let tmpRoot;
  try {
    tmpRoot = path.join(fs.realpathSync(stateHome), '.tmp');
    if (!fs.lstatSync(tmpRoot, { throwIfNoEntry: false })?.isDirectory() || fs.realpathSync(tmpRoot) !== tmpRoot)
      return;
  } catch {
    return;
  }
  let entries;
  try {
    entries = fs.readdirSync(tmpRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(runPrefix)) continue;
    const dir = path.join(tmpRoot, entry.name);
    try {
      if (!fs.lstatSync(dir).isDirectory()) continue;
      const owner = readJsonSafe(path.join(dir, runOwnerFile));
      if (
        !owner ||
        owner.name !== entry.name ||
        !Number.isInteger(owner.supervisor) ||
        owner.supervisor <= 0 ||
        (owner.child !== null && (!Number.isInteger(owner.child) || owner.child <= 0)) ||
        isPidAlive(owner.supervisor) ||
        (owner.child && isPidAlive(owner.child))
      )
        continue;
      if (typeof owner.configIdentity === 'string' && owner.configIdentity) {
        const config = path.join(dir, 'runtime', 'config.toml');
        if (fs.existsSync(config)) {
          let fd;
          try {
            fd = fs.openSync(config, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
            const info = fs.fstatSync(fd);
            if (!info.isFile() || info.nlink !== 1 || `${info.dev}:${info.ino}` !== owner.configIdentity) continue;
            fs.ftruncateSync(fd, 0);
          } catch {
            continue;
          } finally {
            if (fd !== undefined) fs.closeSync(fd);
          }
        }
      }
      trashOrRemove(dir, 10000);
    } catch {
      // 保留异常或无权处理的目录
    }
  }
}

// bubblewrap keeps a supervising process between the launcher and the CLI.
// Verify the executable and argument vector, not a substring of ps output.
export function isKimiWrapper(pid, bin) {
  if (process.platform !== 'linux') return false;
  try {
    if (fs.realpathSync('/proc/' + pid + '/exe') !== fs.realpathSync('/usr/bin/bwrap')) return false;
    const args = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0');
    const end = args.indexOf('--');
    return end > 6 && args[1] === '--ro-bind' && args[2] === '/' && args[3] === '/' &&
      fs.realpathSync(args[end + 1]) === fs.realpathSync(bin);
  } catch { return false; }
}

// With --new-session the single direct child is the process group leader.
// Resolve it again before every signal, including escalation. Killing the
// monitor would make a slow or ignored TERM look like a completed task.
export function signalLinuxSession(pid, signal) {
  if (process.platform !== 'linux' || !Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    if (fs.realpathSync('/proc/' + pid + '/exe') !== fs.realpathSync('/usr/bin/bwrap')) return false;
    const children = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim();
    if (!/^\d+$/.test(children)) return false;
    const leader = Number(children);
    if (!Number.isSafeInteger(leader) || leader <= 1) return false;
    // comm in /proc/PID/stat can include spaces and closing parentheses.
    const stat = fs.readFileSync(`/proc/${leader}/stat`, 'utf8');
    const [state, parent, group, session] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (state === 'Z' || Number(parent) !== pid || Number(group) !== leader || Number(session) !== leader) return false;
    process.kill(-leader, signal);
    return true;
  } catch { return false; }
}
