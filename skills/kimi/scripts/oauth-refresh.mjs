// Kimi 2.11 takes a per-account lock before renewing, then reloads the file.
// Keep the job on a private lock. A separate CLI with no workspace or user
// extensions handles rotation under Kimi's real lock. Never import a token
// or a configuration file written by the job into that process.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseToml } from './model-config.mjs';
import { stripBom } from './runtime.mjs';

const provider = 'managed:kimi-code';
const official = 'https://api.kimi.com/coding/v1';
const authority = 'https://auth.kimi.com';
const failure = 'Kimi 登录凭据未能安全续期。请在 Kimi Code 核对登录状态后继续原任务。';
const unsafe = () => { throw Error('Kimi 登录凭据或续期目录异常，已停止派活。'); };
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const keyFor = (oauthHost, baseUrl) => oauthHost === authority && baseUrl === official ? 'kimi-code' :
  'kimi-code-env-' + createHash('sha256').update(JSON.stringify({ oauthHost, baseUrl })).digest('hex').slice(0, 16);
const identity = s => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':');

function containsPath(parent, child) {
  const key = p => process.platform === 'darwin' ? p.normalize('NFD').toLowerCase() : p;
  return key(child) === key(parent) || key(child).startsWith(key(parent) + path.sep);
}

export function checkLoginPaths(root, workspace, state) {
  for (const name of ['credentials', 'oauth']) {
    const dir = path.join(root, name);
    if (containsPath(workspace, dir) || containsPath(dir, workspace) || containsPath(dir, state))
      throw Error('工作区或运行目录与 Kimi 登录凭据目录重叠，请指定独立项目目录。');
    const info = stat(dir);
    if (info && (!info.isDirectory() || fs.realpathSync(dir) !== dir)) unsafe();
  }
}

function checkFile(file) {
  const info = stat(file);
  if (info && (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid())) unsafe();
  return info && `${info.dev}:${info.ino}`;
}

// An environment override selects a separate account in Kimi. Never use the
// default credential at an arbitrary endpoint, including a local test server.
export function managedAccount(root, args, env, profile) {
  const model = args.indexOf('-m');
  if (!profile?.managedOAuth && (model < 0 || !args[model + 1])) return;
  const doc = profile ? null : parseToml(stripBom(fs.readFileSync(path.join(root, 'config.toml'), 'utf8')));
  if (doc && doc.models?.[args[model + 1]]?.provider !== provider) return;
  const def = profile?.managedOAuth || doc?.providers?.[provider];
  if (!def?.oauth || def.oauth.storage !== 'file') return;
  const baseUrl = (env.KIMI_CODE_BASE_URL || def.base_url || official).replace(/\/+$/, '');
  const oauthHost = (env.KIMI_CODE_OAUTH_HOST || env.KIMI_OAUTH_HOST || def.oauth.oauth_host || authority).replace(/\/+$/, '');
  const local = /^http:\/\/127\.0\.0\.1:\d+$/;
  if (!(baseUrl === official && oauthHost === authority) &&
      !(local.test(oauthHost) && baseUrl === oauthHost + '/v1')) return;
  const key = keyFor(oauthHost, baseUrl);
  if (def.oauth.key !== 'oauth/' + key && def.oauth.key !== key) return;
  const file = path.join(root, 'credentials', key + '.json');
  const stamp = checkFile(file);
  if (!stamp) return;
  const jobKey = profile ? keyFor(oauthHost, profile.env.KIMI_CODE_BASE_URL) : key;
  return { baseUrl, oauthHost, key, jobKey, file, stamp };
}

export function prepareRefresh({ root, account, temp, runtime, bin, writable, helperCommand }) {
  const { key, jobKey, file, baseUrl, oauthHost } = account;
  const executable = fs.realpathSync(bin);
  const node = fs.realpathSync(process.execPath);
  const signature = identity(fs.statSync(executable));
  if (writable.some(dir => containsPath(dir, executable) || containsPath(dir, node) || containsPath(dir, temp))) unsafe();
  const credentials = path.join(root, 'credentials');
  const oauth = path.join(root, 'oauth');
  const gate = path.join(temp, 'coordination');
  const marker = path.join(gate, jobKey);
  const lock = marker + '.lock';
  // Pin the helper code before launching a task that could edit this checkout.
  const script = path.join(temp, 'oauth-usage.mjs');
  fs.copyFileSync(new URL('./oauth-usage.mjs', import.meta.url), script, fs.constants.COPYFILE_EXCL);
  fs.mkdirSync(gate, { mode: 0o700 });
  fs.symlinkSync(gate, path.join(runtime, 'oauth'));
  // Metered KAP uses a random local base URL, so the CLI expects a different
  // storage key. Only expose a read-only alias, never copy the refresh token.
  if (key !== jobKey) {
    const aliases = path.join(temp, 'accounts');
    fs.mkdirSync(aliases, { mode: 0o700 });
    for (const name of [key, jobKey]) fs.symlinkSync(file, path.join(aliases, name + '.json'));
    fs.symlinkSync(aliases, path.join(runtime, 'credentials'));
  } else fs.symlinkSync(credentials, path.join(runtime, 'credentials'));

  let stopped = false, worker, closed;
  let held, timer, busy = false, touched = 0;
  let previous = account.stamp;
  function arm() {
    fs.mkdirSync(lock, { mode: 0o700 });
    held = fs.openSync(lock, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_RDONLY);
    touched = Date.now();
  }
  const changedAt = () => fs.statSync(gate, { bigint: true }).mtimeNs;
  async function waitForReader() {
    // Our own rename generates a delayed event on macOS. Compare the directory
    // timestamp after that rename instead. The CLI creates and removes a new
    // lock when it rereads the token, even if both happen between polls.
    const released = changedAt(), until = Date.now() + 1500;
    while (!stopped) {
      if ((changedAt() !== released || Date.now() >= until) && !stat(lock)) {
        try { return arm(); }
        catch (e) { if (e.code !== 'EEXIST') throw e; }
      }
      await sleep(Date.now() >= until ? 150 : 5, undefined, { ref: false });
    }
  }
  arm();
  async function refresh() {
    if (!checkFile(marker) || stat(marker).size !== 0 || stat(lock)?.ino !== fs.fstatSync(held).ino ||
        identity(fs.statSync(executable)) !== signature || !checkFile(file)) unsafe();
    for (const dir of [credentials, oauth]) {
      if (dir === oauth) fs.mkdirSync(oauth, { mode: 0o700, recursive: true });
      if (!stat(dir)?.isDirectory() || fs.realpathSync(dir) !== dir || stat(dir).uid !== process.getuid()) unsafe();
    }
    checkFile(path.join(oauth, key));
    const helper = fs.mkdtempSync(path.join(temp, 'renew-'));
    for (const name of ['credentials', 'oauth', 'device_id']) {
      const src = path.join(root, name);
      if (name === 'device_id' && !checkFile(src)) continue;
      fs.symlinkSync(src, path.join(helper, name));
    }
    const env = {
      HOME: helper, KIMI_CODE_HOME: helper, TMPDIR: helper, TMP: helper, TEMP: helper, XDG_CACHE_HOME: helper,
      PATH: '/usr/bin:/bin:' + path.dirname(process.execPath), KIMI_DISABLE_TELEMETRY: '1',
      KIMI_CODE_MODEL_CATALOG_REFRESH_ON_START: '0', KIMI_CODE_BASE_URL: baseUrl, KIMI_CODE_OAUTH_HOST: oauthHost,
      NO_PROXY: '127.0.0.1,localhost', GIT_CEILING_DIRECTORIES: temp,
      ...(oauthHost !== authority ? { HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1' } : {}),
    };
    const command = helperCommand([node, script, executable], [helper, credentials, oauth]);
    worker = spawn(command.bin, command.args, { env, cwd: helper, stdio: ['pipe', 'ignore', 'ignore'], detached: true });
    worker.stdin.on('error', () => {});
    closed = new Promise(resolve => {
      worker.once('error', () => resolve(false));
      worker.once('close', code => resolve(code === 0));
    });
    const ok = await closed;
    worker = undefined;
    if (stopped) return;
    if (!ok) throw Error();
    const current = checkFile(file);
    if (!current || current === previous) throw Error();
    previous = current;
    // The parent of gate is sealed. Never follow or open a job-made marker.
    if (!checkFile(marker) || stat(lock)?.ino !== fs.fstatSync(held).ino) unsafe();
    fs.renameSync(marker, path.join(helper, 'request'));
    fs.renameSync(lock, path.join(helper, 'released'));
    fs.closeSync(held);
    held = undefined;
    await waitForReader();
  }
  function stop() {
    clearInterval(timer);
    stopped = true;
    worker?.stdin.destroy();
    if (held !== undefined) fs.closeSync(held);
    held = undefined;
  }
  function start(fail) {
    const failed = () => {
      if (stopped) return;
      stop();
      fail?.(failure);
    };
    timer = setInterval(() => {
      try {
        if (held === undefined) return;
        // 2.11 creates the target only when attempting a refresh. The helper
        // owns the shared real lock, including across simultaneous tasks.
        if (Date.now() - touched >= 1000) {
          touched = Date.now();
          fs.futimesSync(held, new Date(touched), new Date(touched));
        }
        if (!busy && stat(marker)) {
          busy = true;
          refresh().then(() => { busy = false; }, failed);
        }
      } catch { failed(); }
    }, 150).unref();
  }
  return { gate, start, stop, async drain() { stop(); await closed; } };
}
