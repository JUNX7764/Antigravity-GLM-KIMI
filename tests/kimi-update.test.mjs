import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { withFileLock } from '../skills/kimi/scripts/kimi-lib.mjs';
import * as check from '../skills/kimi/scripts/update-check.mjs';
import * as plugin from '../skills/kimi/scripts/update-plugin.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const updaterScript = path.join(root, 'skills/kimi/scripts/update-plugin.mjs');
const serverScript = path.join(root, 'sidecars/kimi-console/server.mjs');
const REPO = 'owner/repo';
const CURRENT = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8')).version;
const TARGET = '0.9.9';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let temp, stateHome, installDir, agyLog, fakeAgy, mock, mockBase, server, base, deadBase;
const mockState = { releases: [], tags: [], files: new Map(), hits: [], fail: new Set() };

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

function buildArchive(version, { name = 'kimi-collaborator', omitManifest = false } = {}) {
  const dir = fs.mkdtempSync(path.join(temp, 'pkg-'));
  const inner = path.join(dir, `Antigravity-GLM-KIMI-v${version}`);
  fs.mkdirSync(inner, { recursive: true });
  if (!omitManifest) fs.writeFileSync(path.join(inner, 'plugin.json'), `${JSON.stringify({ name, version, displayName: '测试包' }, null, 2)}\n`);
  fs.writeFileSync(path.join(inner, 'README.md'), `# v${version}\n`);
  for (const doc of ['skills/kimi/SKILL.md', 'rules/AGENTS.md']) {
    fs.mkdirSync(path.dirname(path.join(inner, doc)), { recursive: true });
    fs.copyFileSync(path.join(root, doc), path.join(inner, doc));
  }
  const archive = path.join(dir, 'plugin.tar.gz');
  const result = spawnSync('tar', ['-czf', archive, '-C', dir, path.basename(inner)]);
  assert.equal(result.status, 0, String(result.stderr));
  return fs.readFileSync(archive);
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function writeFakeAgy() {
  const file = path.join(temp, 'fake-agy');
  fs.writeFileSync(file, String.raw`#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
if (process.env.FAKE_AGY_LOG) fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify(args) + '\n');
const dest = process.env.KIMI_PLUGIN_INSTALL_DIR;
if (args[0] === 'plugin' && args[1] === 'validate') {
  if (process.env.FAKE_AGY_FAIL_VALIDATE || (process.env.FAKE_AGY_FAIL_INSTALLED_VALIDATE && args[3] === dest)) { process.stderr.write('validate failed\n'); process.exit(1); }
  process.exit(0);
}
if (args[0] === 'plugin' && args[1] === 'install') {
  if (process.env.FAKE_AGY_FAIL_INSTALL) {
    // 半截安装：先把目标目录写坏再失败，用来验证升级脚本能回滚旧插件
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, 'broken.txt'), 'half installed');
    process.stderr.write('install failed\n');
    process.exit(1);
  }
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(args[2], dest, { recursive: true });
  if (process.env.FAKE_AGY_CORRUPT) fs.appendFileSync(path.join(dest, 'skills/kimi/SKILL.md'), 'corrupted');
  process.exit(0);
}
if (args[0] === 'plugin' && args[1] === 'enable') {
  if (process.env.FAKE_AGY_FAIL_ENABLE) { process.stderr.write('enable failed\n'); process.exit(1); }
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });
  return file;
}

function resetState() {
  for (const name of fs.readdirSync(stateHome)) fs.rmSync(path.join(stateHome, name), { recursive: true, force: true });
  fs.rmSync(installDir, { recursive: true, force: true });
  fs.rmSync(agyLog, { force: true });
  mockState.releases = [];
  mockState.tags = [];
  mockState.files = new Map();
  mockState.hits = [];
  mockState.fail = new Set();
}

/** 只数 releases 接口的请求次数：releases 与 tags 现在是并行查的，顺序不固定。 */
function releaseHits() {
  return mockState.hits.filter((hit) => hit.startsWith(`/repos/${REPO}/releases`)).length;
}

/** 测试用环境：全部走临时目录，不碰用户真实的 ~/.kimi-code 与插件安装目录。 */
function testEnv(extra = {}) {
  return {
    KIMI_COLLABORATOR_STATE_HOME: stateHome,
    KIMI_PLUGIN_INSTALL_DIR: installDir,
    KIMI_UPDATE_AGY_BIN: fakeAgy,
    KIMI_UPDATE_REPO: REPO,
    KIMI_UPDATE_CHECK: '1',
    KIMI_UPDATE_API_BASE: mockBase,
    KIMI_UPDATE_ARCHIVE_BASE: mockBase,
    FAKE_AGY_LOG: agyLog,
    ...extra,
  };
}

function agyCalls() {
  if (!fs.existsSync(agyLog)) return [];
  return fs.readFileSync(agyLog, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function installMarker() {
  return fs.readFileSync(path.join(installDir, 'plugin.json'), 'utf8');
}

function seedOldInstall() {
  fs.rmSync(installDir, { recursive: true, force: true });
  fs.mkdirSync(installDir, { recursive: true });
  fs.writeFileSync(path.join(installDir, 'plugin.json'), `${JSON.stringify({ name: 'kimi-collaborator', version: CURRENT }, null, 2)}\n`);
  fs.writeFileSync(path.join(installDir, 'old-marker.txt'), 'old plugin\n');
}

async function freePort() {
  const socket = net.createServer();
  await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

before(async () => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-update-regression-'));
  stateHome = path.join(temp, 'state');
  installDir = path.join(temp, 'installed', 'kimi-collaborator');
  agyLog = path.join(temp, 'agy-calls.log');
  fs.mkdirSync(stateHome, { recursive: true });
  fs.mkdirSync(path.dirname(installDir), { recursive: true });
  fakeAgy = writeFakeAgy();

  mock = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    mockState.hits.push(url.pathname + url.search);
    // 模拟单个数据源挂掉：另一个数据源应当照常降级可用
    if (mockState.fail.has('releases') && url.pathname.endsWith('/releases')) { res.writeHead(500); res.end('boom'); return; }
    if (mockState.fail.has('tags') && url.pathname.endsWith('/tags')) { res.writeHead(500); res.end('boom'); return; }
    if (url.pathname.endsWith('/releases')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(mockState.releases));
      return;
    }
    if (url.pathname.endsWith('/tags')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(mockState.tags));
      return;
    }
    const file = mockState.files.get(url.pathname);
    if (file) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(file);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  mockBase = `http://127.0.0.1:${mock.address().port}`;
  deadBase = `http://127.0.0.1:${await freePort()}`;

  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const serverLog = path.join(temp, 'server.log');
  const logFd = fs.openSync(serverLog, 'a');
  server = spawn(process.execPath, [serverScript], {
    cwd: root,
    env: {
      ...process.env,
      ...testEnv(),
      KIMI_CODE_HOME: path.join(temp, 'kimi-home'),
      KIMI_CONSOLE_STANDALONE: '1',
      PORT: String(port),
    },
    stdio: ['ignore', logFd, logFd],
  });
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) return;
    } catch {
      // 服务还没起来
    }
    await wait(50);
  }
  throw new Error(`test server failed to start: ${fs.readFileSync(serverLog, 'utf8')}`);
});

after(async () => {
  if (server && server.exitCode === null) {
    server.kill();
    await new Promise((resolve) => server.once('exit', resolve));
  }
  if (mock) await new Promise((resolve) => mock.close(resolve));
  if (temp) {
    try { fs.rmSync(temp, { recursive: true, force: true }); }
    catch (error) { console.error(`temporary fixtures retained: ${temp} (${error.message})`); }
  }
});

async function api(route, body) {
  const response = await fetch(base + route, body ? { method: 'POST', headers: { 'content-type': 'application/json', 'x-kimi-console-request': '1' }, body: JSON.stringify(body) } : {});
  return { status: response.status, data: await response.json() };
}

// ---------------------------------------------------------------------------
// 1. 版本比较
// ---------------------------------------------------------------------------

test('compareSemver / isVersionNewer：v 前缀等价、逐段比较、预发布低于正式版、非法值不抛', () => {
  assert.equal(check.compareSemver('v0.1.1', '0.1.1'), 0);
  assert.equal(check.compareSemver('0.2.0', '0.1.9'), 1);
  assert.equal(check.compareSemver('0.1.1', '0.1.2'), -1);
  assert.equal(check.compareSemver('1.10.0', '1.9.9'), 1);
  assert.equal(check.compareSemver('1.0.0', '1.0.0-beta'), 1);
  assert.equal(check.compareSemver('1.0.0-beta', '1.0.0'), -1);
  assert.equal(check.compareSemver('1.0.0+build.1', '1.0.0'), 0);
  assert.equal(check.compareSemver('abc', '1.0.0'), null);
  assert.equal(check.compareSemver('1.0', '1.0.0'), null);
  assert.equal(check.isVersionNewer('v0.1.2', '0.1.1'), true);
  assert.equal(check.isVersionNewer('0.1.1', '0.1.1'), false);
  assert.equal(check.isVersionNewer('0.1.0', '0.1.1'), false);
  assert.equal(check.isVersionNewer('nope', '0.1.1'), false);
  assert.equal(check.isStableVersion('v1.2.3'), true);
  assert.equal(check.isStableVersion('v1.2.3-rc.1'), false);
});

test('readPluginManifest 从脚本位置读到真实版本，不依赖当前工作目录', () => {
  const manifest = check.readPluginManifest();
  assert.equal(manifest.name, 'kimi-collaborator');
  assert.equal(manifest.version, CURRENT);
  assert.equal(path.basename(manifest.root), path.basename(root));
});

// ---------------------------------------------------------------------------
// 2. 数据源：Releases 优先，Tags 兜底
// ---------------------------------------------------------------------------

test('pickRelease：忽略 draft / prerelease，取最高正式版；assets 同时有 tar.gz 与同名 sha256 时用资产', () => {
  const cfg = { repo: REPO, apiBase: 'https://api.github.com', archiveBase: 'https://github.com' };
  const picked = check.pickRelease([
    { tag_name: 'v0.9.0', draft: true, body: '草稿' },
    { tag_name: 'v0.8.0', prerelease: true, body: '预发布' },
    { tag_name: 'v0.2.0', body: '旧版', html_url: 'https://github.com/owner/repo/releases/tag/v0.2.0' },
    {
      tag_name: 'v0.3.0',
      body: '  新版说明  ',
      html_url: 'https://github.com/owner/repo/releases/tag/v0.3.0',
      assets: [
        { name: 'kimi-collaborator-0.3.0.tar.gz', browser_download_url: 'https://objects.githubusercontent.com/a.tar.gz' },
        { name: 'kimi-collaborator-0.3.0.sha256', browser_download_url: 'https://objects.githubusercontent.com/a.sha256' },
      ],
    },
  ], cfg);
  assert.equal(picked.version, '0.3.0');
  assert.equal(picked.tag, 'v0.3.0');
  assert.equal(picked.source, 'release');
  assert.equal(picked.notes, '新版说明');
  assert.equal(picked.downloadUrl, 'https://objects.githubusercontent.com/a.tar.gz');
  assert.equal(picked.sha256Url, 'https://objects.githubusercontent.com/a.sha256');

  // 只有 tar.gz 没有校验文件：退回 tag 归档包，不带 sha256Url
  const fallback = check.pickRelease([{ tag_name: 'v0.3.0', assets: [{ name: 'x.tar.gz', browser_download_url: 'https://objects.githubusercontent.com/x.tar.gz' }] }], cfg);
  assert.equal(fallback.downloadUrl, `https://github.com/${REPO}/archive/refs/tags/v0.3.0.tar.gz`);
  assert.equal(fallback.sha256Url, '');
  assert.equal(fallback.releaseUrl, `https://github.com/${REPO}/releases/tag/v0.3.0`);
  assert.equal(check.pickRelease([{ tag_name: 'v0.1.0', draft: true }], cfg), null);
});

test('pickTag：取最高正式 vX.Y.Z tag，下载地址与详情页都指向归档 / releases/tag', () => {
  const cfg = { repo: REPO, apiBase: 'https://api.github.com', archiveBase: 'https://github.com' };
  const picked = check.pickTag([{ name: 'v0.1.0' }, { name: 'v0.3.0' }, { name: 'v0.4.0-beta.1' }, { name: 'not-a-version' }], cfg);
  assert.equal(picked.version, '0.3.0');
  assert.equal(picked.source, 'tag');
  assert.equal(picked.notes, '');
  assert.equal(picked.downloadUrl, `https://github.com/${REPO}/archive/refs/tags/v0.3.0.tar.gz`);
  assert.equal(picked.releaseUrl, `https://github.com/${REPO}/releases/tag/v0.3.0`);
  assert.equal(check.pickTag([], cfg), null);
});

test('checkForUpdate：releases 与 tags 都查，取两者中最高的正式版', async () => {
  resetState();
  const env = testEnv();
  mockState.releases = [
    { tag_name: 'v90.2.0', draft: true },
    { tag_name: 'v90.5.0', prerelease: true },
    { tag_name: 'v90.2.0', body: '正式版说明', html_url: `${mockBase}/${REPO}/releases/tag/v90.2.0` },
  ];
  const release = await check.checkForUpdate({ env, stateHome, force: true });
  assert.equal(release.ok, true);
  assert.equal(release.error, '');
  assert.equal(release.currentVersion, CURRENT);
  assert.equal(release.latestVersion, '90.2.0');
  assert.equal(release.source, 'release');
  assert.equal(release.hasUpdate, true);
  assert.equal(release.notes, '正式版说明');
  assert.equal(release.downloadUrl, `${mockBase}/${REPO}/archive/refs/tags/v90.2.0.tar.gz`);

  // 没有正式 Release：只剩 tags 可用
  resetState();
  mockState.releases = [];
  mockState.tags = [{ name: 'v0.1.0' }, { name: 'v90.4.0' }, { name: 'v90.9.0-rc.1' }];
  const tag = await check.checkForUpdate({ env, stateHome, force: true });
  assert.equal(tag.source, 'tag');
  assert.equal(tag.latestVersion, '90.4.0');
  assert.equal(tag.hasUpdate, true);
  assert.equal(tag.notes, '');
  assert.equal(tag.releaseUrl, `${mockBase}/${REPO}/releases/tag/v90.4.0`);
  assert.equal(tag.downloadUrl, `${mockBase}/${REPO}/archive/refs/tags/v90.4.0.tar.gz`);
  assert.deepEqual(new Set(mockState.hits.map((hit) => hit.split('?')[0])), new Set([`/repos/${REPO}/releases`, `/repos/${REPO}/tags`]), '两个数据源都要查');

  // 版本不高于当前：hasUpdate 为 false
  resetState();
  mockState.releases = [{ tag_name: `v${CURRENT}`, body: '' }, { tag_name: 'v0.1.0' }];
  const same = await check.checkForUpdate({ env, stateHome, force: true });
  assert.equal(same.latestVersion, CURRENT);
  assert.equal(same.hasUpdate, false);
});

test('/api/update：预发布和草稿不能通过同名 Tag 重新入选，保留其它独立 Tag', async () => {
  resetState();
  mockState.releases = [
    { tag_name: 'v0.9.0', prerelease: true },
    { tag_name: 'v0.8.0', draft: true },
    { tag_name: 'v0.3.0', body: '正式版本' },
  ];
  mockState.tags = [{ name: 'v0.9.0' }, { name: 'v0.8.0' }, { name: 'v0.4.0' }];
  const standalone = await api('/api/update?force=1');
  assert.equal(standalone.data.latestVersion, '0.4.0');
  assert.equal(standalone.data.source, 'tag');

  mockState.tags.pop();
  const stable = await api('/api/update?force=1');
  assert.equal(stable.data.latestVersion, '0.3.0');
  assert.equal(stable.data.source, 'release');
  assert.equal(stable.data.notes, '正式版本');

  mockState.releases.pop();
  const none = await api('/api/update?force=1');
  assert.equal(none.data.latestVersion, '');
  assert.equal(none.data.hasUpdate, false);
  const start = await api('/api/update/start', {
    targetVersion: '0.9.0', downloadUrl: `${mockBase}/${REPO}/archive/refs/tags/v0.9.0.tar.gz`,
  });
  assert.equal(start.status, 400);
  assert.match(start.data.error, /没有可升级的版本/);
  assert.equal(plugin.readUpdateStatus(stateHome).status, 'idle');
});

test('resolveLatest：旧 Release 之后又推了更新的 Tag 时必须选 Tag（不能拿到 Release 就提前返回）', async () => {
  resetState();
  const env = testEnv();
  // 仓库已有 v0.1.0 的正式 Release，后来只推了 v0.1.1 tag、没建 Release
  mockState.releases = [{ tag_name: 'v0.1.0', body: '旧版说明', html_url: `${mockBase}/${REPO}/releases/tag/v0.1.0` }];
  mockState.tags = [{ name: 'v0.1.0' }, { name: 'v0.1.1' }];
  const newer = await check.checkForUpdate({ env, stateHome, force: true });
  assert.equal(newer.latestVersion, '0.1.1', 'Tag 严格更高时必须选 Tag');
  assert.equal(newer.source, 'tag');
  assert.equal(newer.hasUpdate, false, '0.1.1 不高于当前版本，不算更新');
  assert.equal(newer.downloadUrl, `${mockBase}/${REPO}/archive/refs/tags/v0.1.1.tar.gz`);

  // 换成高于当前的 tag：同样选 tag，且没有更新说明
  mockState.tags = [{ name: 'v0.1.0' }, { name: 'v90.3.0' }];
  const upgraded = await check.checkForUpdate({ env, stateHome, force: true });
  assert.equal(upgraded.latestVersion, '90.3.0');
  assert.equal(upgraded.source, 'tag');
  assert.equal(upgraded.hasUpdate, true);
  assert.equal(upgraded.notes, '');
  assert.equal(upgraded.releaseUrl, `${mockBase}/${REPO}/releases/tag/v90.3.0`);
});

test('resolveLatest：Tag 不高于 Release 时保留 Release（说明与 sha256）；单个数据源失败时降级', async () => {
  resetState();
  const env = testEnv();
  mockState.releases = [{
    tag_name: 'v0.3.0',
    body: '带校验的发布',
    html_url: `${mockBase}/${REPO}/releases/tag/v0.3.0`,
    assets: [
      { name: 'kimi-collaborator-0.3.0.tar.gz', browser_download_url: `${mockBase}/download/plugin.tar.gz` },
      { name: 'kimi-collaborator-0.3.0.sha256', browser_download_url: `${mockBase}/download/plugin.sha256` },
    ],
  }];
  // tag 与 release 同版本：保留 release 的说明与校验文件
  mockState.tags = [{ name: 'v0.3.0' }, { name: 'v0.2.0' }];
  const equal = await check.checkForUpdate({ env, stateHome, force: true });
  assert.equal(equal.source, 'release');
  assert.equal(equal.latestVersion, '0.3.0');
  assert.equal(equal.notes, '带校验的发布');
  assert.equal(equal.sha256Url, `${mockBase}/download/plugin.sha256`);

  // tags 接口挂掉：降级只用 release
  resetState();
  mockState.fail.add('tags');
  mockState.releases = [{ tag_name: 'v0.3.0', body: 'release 兜底' }];
  mockState.tags = [{ name: 'v0.9.0' }];
  const releaseOnly = await check.checkForUpdate({ env, stateHome, force: true });
  assert.equal(releaseOnly.error, '');
  assert.equal(releaseOnly.source, 'release');
  assert.equal(releaseOnly.latestVersion, '0.3.0');

  // releases 接口挂掉：降级只用 tags
  resetState();
  mockState.fail.add('releases');
  mockState.releases = [{ tag_name: 'v0.9.0' }];
  mockState.tags = [{ name: 'v0.4.0' }];
  const tagOnly = await check.checkForUpdate({ env, stateHome, force: true });
  assert.equal(tagOnly.error, '');
  assert.equal(tagOnly.source, 'tag');
  assert.equal(tagOnly.latestVersion, '0.4.0');

  // 两个都挂：返回结构化错误，不抛异常
  resetState();
  mockState.fail.add('releases');
  mockState.fail.add('tags');
  const broken = await check.checkForUpdate({ env, stateHome, force: true });
  assert.equal(broken.ok, true);
  assert.match(broken.error, /HTTP 500/);
  assert.equal(broken.hasUpdate, false);
});

// ---------------------------------------------------------------------------
// 3. 缓存与静默失败
// ---------------------------------------------------------------------------

test('checkForUpdate：24 小时缓存命中不再请求，force=1 强刷，过期后重新请求', async () => {
  resetState();
  const env = testEnv();
  mockState.releases = [{ tag_name: 'v0.2.0', body: '说明' }];
  const start = Date.now();

  const first = await check.checkForUpdate({ env, stateHome, now: start });
  assert.equal(first.fromCache, false);
  assert.equal(first.latestVersion, '0.2.0');
  assert.equal(releaseHits(), 1);
  assert.ok(fs.existsSync(check.updateCacheFile(stateHome)), '检查结果会落盘到状态目录');

  const cached = await check.checkForUpdate({ env, stateHome, now: start + 60 * 1000 });
  assert.equal(cached.fromCache, true);
  assert.equal(cached.latestVersion, '0.2.0');
  assert.equal(cached.checkedAt, start);
  assert.equal(releaseHits(), 1, '命中缓存时不能再发请求');

  const forced = await check.checkForUpdate({ env, stateHome, now: start + 60 * 1000, force: true });
  assert.equal(forced.fromCache, false);
  assert.equal(releaseHits(), 2, 'force=1 必须强刷');

  // 强刷已经把缓存时间推到 lastChecked：过期判断要相对它，否则会误判成仍在有效期内
  const lastChecked = start + 60 * 1000;
  const expired = await check.checkForUpdate({ env, stateHome, now: lastChecked + check.CACHE_TTL_MS + 1 });
  assert.equal(expired.fromCache, false);
  assert.equal(releaseHits(), 3, '超过 24 小时后重新请求');

  const stillFresh = await check.checkForUpdate({ env, stateHome, now: lastChecked + check.CACHE_TTL_MS - 1 });
  assert.equal(stillFresh.fromCache, true, '刚好没过期时仍然走缓存');
  assert.equal(releaseHits(), 3);

  // 缓存里记的是旧版本结论：插件自身版本变了就不能复用
  const stale = await check.checkForUpdate({ env, stateHome, now: start + 120 * 1000, pluginRoot: path.join(temp, 'fake-root') });
  assert.equal(stale.fromCache, false);
});

test('checkForUpdate：断网静默失败（结构化 error，不抛异常、不写缓存），KIMI_UPDATE_CHECK=0 关闭自动检查', async () => {
  resetState();
  const offline = await check.checkForUpdate({ env: testEnv({ KIMI_UPDATE_API_BASE: deadBase, KIMI_UPDATE_ARCHIVE_BASE: deadBase }), stateHome, force: true });
  assert.equal(offline.ok, true);
  assert.equal(offline.hasUpdate, false);
  assert.ok(offline.error.length > 0, '失败要有可读错误');
  assert.equal(fs.existsSync(check.updateCacheFile(stateHome)), false, '失败不写缓存，下次照常重试');

  const disabled = await check.checkForUpdate({ env: testEnv({ KIMI_UPDATE_CHECK: '0' }), stateHome });
  assert.equal(disabled.disabled, true);
  assert.equal(disabled.hasUpdate, false);
  assert.equal(mockState.hits.length, 0, '关闭自动检查后不请求网络');

  mockState.releases = [{ tag_name: 'v0.2.0', body: '' }];
  const manual = await check.checkForUpdate({ env: testEnv({ KIMI_UPDATE_CHECK: '0' }), stateHome, force: true });
  assert.equal(manual.disabled, false);
  assert.equal(manual.latestVersion, '0.2.0', '手动 force=1 不受开关影响');
});

// ---------------------------------------------------------------------------
// 4. 升级脚本：白名单与各类拦截
// ---------------------------------------------------------------------------

test('isAllowedUpdateUrl：只放行 GitHub 官方域名与显式配置的基址同源地址', () => {
  const env = testEnv();
  assert.equal(plugin.isAllowedUpdateUrl('https://github.com/owner/repo/archive/refs/tags/v1.tar.gz', env), true);
  assert.equal(plugin.isAllowedUpdateUrl('https://codeload.github.com/owner/repo/tar.gz/v1', env), true);
  assert.equal(plugin.isAllowedUpdateUrl('https://objects.githubusercontent.com/x', env), true);
  assert.equal(plugin.isAllowedUpdateUrl('https://evil.example.com/x.tar.gz', env), false);
  assert.equal(plugin.isAllowedUpdateUrl('http://github.com/owner/repo.tar.gz', env), false, '默认域名必须 https');
  assert.equal(plugin.isAllowedUpdateUrl('https://github.com.evil.example/x', env), false);
  assert.equal(plugin.isAllowedUpdateUrl('not a url', env), false);
  // 测试用的 mock 基址同源放行（可以是 http）
  assert.equal(plugin.isAllowedUpdateUrl(`${mockBase}/owner/repo/archive/refs/tags/v1.tar.gz`, env), true);
  assert.equal(plugin.isAllowedUpdateUrl('http://127.0.0.1:1/x.tar.gz', env), false, '没配置过的本地端口不放行');
});

test('runUpdate：非法目标版本、地址不在白名单、缺少下载地址一律失败且不碰安装目录', async () => {
  resetState();
  seedOldInstall();
  const env = testEnv();
  const before = installMarker();

  const older = await plugin.runUpdate({ env, stateHome, targetVersion: '0.1.0', downloadUrl: `${mockBase}/x.tar.gz` });
  assert.equal(older.status, 'failed');
  assert.match(older.error, /必须高于当前版本/);

  const same = await plugin.runUpdate({ env, stateHome, targetVersion: CURRENT, downloadUrl: `${mockBase}/x.tar.gz` });
  assert.equal(same.status, 'failed');

  const badVersion = await plugin.runUpdate({ env, stateHome, targetVersion: 'not-a-version', downloadUrl: `${mockBase}/x.tar.gz` });
  assert.equal(badVersion.status, 'failed');
  assert.match(badVersion.error, /缺少合法的目标版本号/);

  const blocked = await plugin.runUpdate({ env, stateHome, targetVersion: TARGET, downloadUrl: 'https://evil.example.com/plugin.tar.gz' });
  assert.equal(blocked.status, 'failed');
  assert.match(blocked.error, /白名单/);

  const noUrl = await plugin.runUpdate({ env, stateHome, targetVersion: TARGET, downloadUrl: '' });
  assert.equal(noUrl.status, 'failed');
  assert.match(noUrl.error, /缺少下载地址/);

  assert.equal(installMarker(), before, '拦截路径不能动安装目录');
  assert.deepEqual(agyCalls(), [], '被拦截时不能调用 agy');
  assert.equal(noUrl.stage, 'failed');
  assert.ok(fs.existsSync(noUrl.logFile), '失败也要留日志文件');
});

test('runUpdate：SHA256 不匹配立即中止；校验文件地址也要过白名单', async () => {
  resetState();
  seedOldInstall();
  const env = testEnv();
  const archive = buildArchive(TARGET);
  mockState.files.set('/download/plugin.tar.gz', archive);
  mockState.files.set('/download/plugin.sha256', Buffer.from(`${'0'.repeat(64)}  plugin.tar.gz\n`));

  const mismatch = await plugin.runUpdate({ env, stateHome, targetVersion: TARGET, downloadUrl: `${mockBase}/download/plugin.tar.gz`, sha256Url: `${mockBase}/download/plugin.sha256` });
  assert.equal(mismatch.status, 'failed');
  assert.match(mismatch.error, /SHA256 校验失败/);
  assert.deepEqual(agyCalls(), [], '校验失败不能进入安装阶段');
  assert.ok(fs.existsSync(path.join(installDir, 'old-marker.txt')), '旧插件保持原样');

  const badSumUrl = await plugin.runUpdate({ env, stateHome, targetVersion: TARGET, downloadUrl: `${mockBase}/download/plugin.tar.gz`, sha256Url: 'https://evil.example.com/plugin.sha256' });
  assert.equal(badSumUrl.status, 'failed');
  assert.match(badSumUrl.error, /白名单/);
});

test('runUpdate：安装包里的 plugin.json 名称或版本不对时拦截，agy validate 失败也不会安装', async () => {
  resetState();
  seedOldInstall();
  const env = testEnv();

  mockState.files.set('/download/wrong-name.tar.gz', buildArchive(TARGET, { name: 'someone-else' }));
  const wrongName = await plugin.runUpdate({ env, stateHome, targetVersion: TARGET, downloadUrl: `${mockBase}/download/wrong-name.tar.gz` });
  assert.equal(wrongName.status, 'failed');
  assert.match(wrongName.error, /插件名不是 kimi-collaborator/);

  mockState.files.set('/download/wrong-version.tar.gz', buildArchive('0.2.0'));
  const wrongVersion = await plugin.runUpdate({ env, stateHome, targetVersion: TARGET, downloadUrl: `${mockBase}/download/wrong-version.tar.gz` });
  assert.equal(wrongVersion.status, 'failed');
  assert.match(wrongVersion.error, /与目标版本/);

  mockState.files.set('/download/no-manifest.tar.gz', buildArchive(TARGET, { omitManifest: true }));
  const noManifest = await plugin.runUpdate({ env, stateHome, targetVersion: TARGET, downloadUrl: `${mockBase}/download/no-manifest.tar.gz` });
  assert.equal(noManifest.status, 'failed');
  assert.match(noManifest.error, /找不到 plugin\.json/);

  mockState.files.set('/download/ok.tar.gz', buildArchive(TARGET));
  const validateFailed = await plugin.runUpdate({ env: testEnv({ FAKE_AGY_FAIL_VALIDATE: '1' }), stateHome, targetVersion: TARGET, downloadUrl: `${mockBase}/download/ok.tar.gz` });
  assert.equal(validateFailed.status, 'failed');
  assert.match(validateFailed.error, /validate/);
  assert.deepEqual(agyCalls().map((args) => args.slice(0, 2).join(' ')), ['plugin validate'], 'validate 失败后不能再 install / enable');
  assert.ok(fs.existsSync(path.join(installDir, 'old-marker.txt')));
});

// ---------------------------------------------------------------------------
// 5. 升级成功与失败回滚
// ---------------------------------------------------------------------------

test('下载期间有任务抢先登记时拒绝安装，任务结束后可重试', async () => {
  resetState();
  seedOldInstall();
  const file = path.join(stateHome, 'antigravity-kimi-status.json');
  const claim = { runId: 'run-late', status: 'starting', supervisorPid: process.pid, pid: null };
  const archive = buildArchive(TARGET);
  const options = { env: testEnv(), stateHome, targetVersion: TARGET, downloadUrl: `${mockBase}/download/plugin.tar.gz` };
  const state = await plugin.runUpdate({
    ...options,
    fetchImpl: async () => {
      assert.equal(plugin.readUpdateStatus(stateHome).stage, 'downloading');
      withFileLock(file + '.lock', () => fs.writeFileSync(file, JSON.stringify({ runs: { [claim.runId]: claim } })));
      return new Response(archive);
    },
  });
  assert.equal(state.status, 'failed');
  assert.match(state.error, /Kimi 任务正在运行/);
  assert.equal(plugin.isUpdateRunning(plugin.readUpdateStatus(stateHome)), false);
  assert.equal(JSON.parse(installMarker()).version, CURRENT);
  assert.deepEqual(agyCalls().map((args) => args[1]), ['validate']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).runs[claim.runId], claim);

  // 同一任务以 runs 为准，过时的旧版 activeRun 副本不应阻止重试。
  fs.writeFileSync(file, JSON.stringify({ runs: { [claim.runId]: { ...claim, status: 'done' } }, activeRun: claim }));
  mockState.files.set('/download/plugin.tar.gz', archive);
  const retry = await plugin.runUpdate(options);
  assert.equal(retry.status, 'done', retry.error);
});

test('不能确认任务状态时保留安装目录，避免将损坏的文件当成空闲', async () => {
  resetState();
  seedOldInstall();
  for (const raw of ['{"runs":', '{"runs":{"run-broken":null}}', '{"schemaVersion":99,"runs":{}}']) {
    fs.writeFileSync(path.join(stateHome, 'antigravity-kimi-status.json'), raw);
    const result = await plugin.runUpdate({ env: testEnv(), stateHome, targetVersion: TARGET, downloadUrl: `${mockBase}/download/plugin.tar.gz` });
    assert.equal(result.status, 'failed');
    assert.match(result.error, /无法确认当前 Kimi 任务状态/);
  }
  assert.deepEqual(mockState.hits, []);
  assert.deepEqual(agyCalls(), []);
  assert.equal(JSON.parse(installMarker()).version, CURRENT);
});

test('runUpdate：完整成功流程（下载 → 校验 → validate → 备份 → install → enable）并清掉旧缓存', async () => {
  resetState();
  seedOldInstall();
  const env = testEnv();
  const archive = buildArchive(TARGET);
  mockState.files.set('/download/plugin.tar.gz', archive);
  mockState.files.set('/download/plugin.sha256', Buffer.from(`${sha256(archive)}  plugin.tar.gz\n`));
  fs.writeFileSync(check.updateCacheFile(stateHome), '{"checkedAt":1}\n');

  const state = await plugin.runUpdate({ env, stateHome, targetVersion: TARGET, downloadUrl: `${mockBase}/download/plugin.tar.gz`, sha256Url: `${mockBase}/download/plugin.sha256` });
  assert.equal(state.status, 'done', state.error);
  assert.equal(state.stage, 'done');
  assert.equal(state.fromVersion, CURRENT);
  assert.equal(state.targetVersion, TARGET);
  assert.equal(state.error, '');
  assert.ok(state.startedAt > 0 && state.finishedAt >= state.startedAt);
  assert.equal(state.pid, process.pid);
  assert.ok(fs.existsSync(state.logFile));
  assert.equal(JSON.parse(installMarker()).version, TARGET, '安装目录被换成新版本');
  assert.equal(fs.existsSync(path.join(installDir, 'old-marker.txt')), false);
  assert.deepEqual(agyCalls().map((args) => args.slice(0, 2).join(' ')), ['plugin validate', 'plugin install', 'plugin validate', 'plugin enable']);
  assert.equal(fs.existsSync(check.updateCacheFile(stateHome)), false, '升级完成后清掉旧更新缓存');
  assert.equal(plugin.readUpdateStatus(stateHome).status, 'done');
});

test('实际安装文档被更改时拒绝启用并恢复旧插件', async () => {
  resetState();
  seedOldInstall();
  mockState.files.set('/download/tampered.tar.gz', buildArchive(TARGET));
  const state = await plugin.runUpdate({ env: testEnv({ FAKE_AGY_CORRUPT: '1' }), stateHome, targetVersion: TARGET, downloadUrl: `${mockBase}/download/tampered.tar.gz` });
  assert.equal(state.status, 'failed');
  assert.match(state.error, /实际安装内容不一致/);
  assert.ok(fs.existsSync(path.join(installDir, 'old-marker.txt')));
  assert.deepEqual(agyCalls().map((args) => args.slice(0, 2).join(' ')), ['plugin validate', 'plugin install']);
});

test('实际安装目录严格校验失败时回滚且不启用', async () => {
  resetState();
  seedOldInstall();
  mockState.files.set('/download/invalid-installed.tar.gz', buildArchive(TARGET));
  const state = await plugin.runUpdate({ env: testEnv({ FAKE_AGY_FAIL_INSTALLED_VALIDATE: '1' }), stateHome, targetVersion: TARGET, downloadUrl: `${mockBase}/download/invalid-installed.tar.gz` });
  assert.equal(state.status, 'failed');
  assert.match(state.error, /validate/);
  assert.ok(fs.existsSync(path.join(installDir, 'old-marker.txt')));
  assert.deepEqual(agyCalls().map((args) => args.slice(0, 2).join(' ')), ['plugin validate', 'plugin install', 'plugin validate']);
});

test('安装在派活锁内登记，备份和失败回滚期间保持 installing 且不长持锁', async () => {
  resetState();
  seedOldInstall();
  const env = testEnv({ FAKE_AGY_FAIL_INSTALL: '1' });
  mockState.files.set('/download/plugin.tar.gz', buildArchive(TARGET));

  const lock = path.join(stateHome, 'antigravity-kimi-status.json.lock');
  const originalRename = fs.renameSync, originalCopy = fs.cpSync;
  const phases = [];
  const observe = (action) => {
    const status = plugin.readUpdateStatus(stateHome);
    phases.push([action, status.stage, plugin.isUpdateRunning(status), fs.existsSync(lock)]);
  };
  let state;
  try {
    fs.renameSync = (source, dest) => {
      originalRename(source, dest);
      if (dest === plugin.updateStatusFile(stateHome) && plugin.readUpdateStatus(stateHome).stage === 'installing') observe('publish');
    };
    fs.cpSync = (source, dest, options) => {
      if (source === installDir) observe('backup');
      if (dest === installDir) observe('rollback');
      return originalCopy(source, dest, options);
    };
    state = await plugin.runUpdate({ env, stateHome, targetVersion: TARGET, downloadUrl: `${mockBase}/download/plugin.tar.gz` });
  } finally {
    fs.renameSync = originalRename;
    fs.cpSync = originalCopy;
  }
  assert.deepEqual(phases, [
    ['publish', 'installing', true, true],
    ['backup', 'installing', true, false],
    ['rollback', 'installing', true, false],
  ]);
  assert.equal(plugin.isUpdateRunning(plugin.readUpdateStatus(stateHome)), false);
  assert.equal(state.status, 'failed');
  assert.equal(state.stage, 'failed');
  assert.match(state.error, /install/);
  assert.ok(state.logFile && fs.existsSync(state.logFile));
  assert.equal(fs.existsSync(path.join(installDir, 'broken.txt')), false, '半截安装的残留必须被清掉');
  assert.ok(fs.existsSync(path.join(installDir, 'old-marker.txt')), '旧插件必须被还原');
  assert.equal(JSON.parse(installMarker()).version, CURRENT);
  assert.deepEqual(agyCalls().map((args) => args.slice(0, 2).join(' ')), ['plugin validate', 'plugin install']);
});

test('备份复制中断时原安装目录保持完整，不会用半份备份回滚', async () => {
  resetState();
  seedOldInstall();
  mockState.files.set('/download/plugin.tar.gz', buildArchive(TARGET));
  const original = fs.cpSync;
  try {
    fs.cpSync = (source, dest, options) => {
      if (source !== installDir) return original(source, dest, options);
      fs.mkdirSync(dest);
      fs.writeFileSync(path.join(dest, 'partial.txt'), 'partial');
      throw new Error('模拟备份中断');
    };
    const state = await plugin.runUpdate({ env: testEnv(), stateHome, targetVersion: TARGET, downloadUrl: `${mockBase}/download/plugin.tar.gz` });
    assert.equal(state.status, 'failed');
    assert.match(state.error, /备份中断/);
    assert.deepEqual(fs.readdirSync(installDir).sort(), ['old-marker.txt', 'plugin.json']);
    assert.deepEqual(agyCalls().map((args) => args[1]), ['validate']);
  } finally {
    fs.cpSync = original;
  }
});

test('回滚失败时保留完整备份并向用户提供恢复路径', async () => {
  resetState();
  seedOldInstall();
  mockState.files.set('/download/plugin.tar.gz', buildArchive(TARGET));
  const original = fs.cpSync;
  let backup;
  try {
    fs.cpSync = (source, dest, options) => {
      if (dest === installDir) throw new Error('模拟还原中断');
      if (source === installDir) backup = dest;
      return original(source, dest, options);
    };
    const state = await plugin.runUpdate({ env: testEnv({ FAKE_AGY_FAIL_ENABLE: '1' }), stateHome, targetVersion: TARGET, downloadUrl: `${mockBase}/download/plugin.tar.gz` });
    assert.equal(state.status, 'failed');
    assert.match(state.error, /回滚失败/);
    assert.ok(backup && state.error.includes(backup));
    assert.equal(fs.readFileSync(path.join(backup, 'old-marker.txt'), 'utf8'), 'old plugin\n');
  } finally {
    fs.cpSync = original;
    if (backup) fs.rmSync(path.dirname(backup), { recursive: true, force: true });
  }
});

test('runUpdate：enable 失败同样回滚；升级前没有安装目录时失败后不留残留', async () => {
  resetState();
  seedOldInstall();
  mockState.files.set('/download/plugin.tar.gz', buildArchive(TARGET));
  const enableFailed = await plugin.runUpdate({ env: testEnv({ FAKE_AGY_FAIL_ENABLE: '1' }), stateHome, targetVersion: TARGET, downloadUrl: `${mockBase}/download/plugin.tar.gz` });
  assert.equal(enableFailed.status, 'failed');
  assert.ok(fs.existsSync(path.join(installDir, 'old-marker.txt')));
  assert.equal(JSON.parse(installMarker()).version, CURRENT);

  resetState();
  mockState.files.set('/download/plugin.tar.gz', buildArchive(TARGET));
  const fresh = await plugin.runUpdate({ env: testEnv({ FAKE_AGY_FAIL_INSTALL: '1' }), stateHome, targetVersion: TARGET, downloadUrl: `${mockBase}/download/plugin.tar.gz` });
  assert.equal(fresh.status, 'failed');
  assert.equal(fs.existsSync(installDir), false, '升级前没有安装目录时不能留下半截目录');
});

test('防并发与状态收口：已有存活升级进程时拒绝重复启动；进程已死则收口为 failed', async () => {
  resetState();
  const env = testEnv();
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  try {
    plugin.patchUpdateStatus({ status: 'running', stage: 'downloading', pid: holder.pid, fromVersion: CURRENT, targetVersion: TARGET, startedAt: Date.now() }, stateHome);
    assert.equal(plugin.isUpdateRunning(plugin.readUpdateStatus(stateHome)), true);
    mockState.files.set('/download/plugin.tar.gz', buildArchive(TARGET));
    const refused = await plugin.runUpdate({ env, stateHome, targetVersion: TARGET, downloadUrl: `${mockBase}/download/plugin.tar.gz` });
    assert.equal(refused.refused, true);
    assert.equal(plugin.readUpdateStatus(stateHome).pid, holder.pid, '拒绝启动时不能覆盖别人的状态文件');
    assert.deepEqual(agyCalls(), []);
  } finally {
    holder.kill();
    await new Promise((resolve) => holder.once('exit', resolve));
  }

  // 进程已经不在了：状态仍挂着 running 时收口成 failed
  plugin.patchUpdateStatus({ status: 'running', stage: 'installing', pid: 999999, error: '' }, stateHome);
  const collapsed = plugin.collapseStaleStatus(stateHome);
  assert.equal(collapsed.status, 'failed');
  assert.equal(collapsed.stage, 'failed');
  assert.ok(collapsed.finishedAt > 0);
  assert.equal(plugin.readUpdateStatus(stateHome).status, 'failed');
  assert.equal(plugin.collapseStaleStatus(stateHome).status, 'failed', '收口后不再重复改写');
});

async function runUpdaterCli(args = ['--target', TARGET, '--url', `${mockBase}/download/plugin.tar.gz`]) {
  // 必须异步拉起：mock 服务和本测试在同一个进程里，spawnSync 会把事件循环卡死
  const child = spawn(process.execPath, [updaterScript, ...args], {
    cwd: temp,
    env: { ...process.env, ...testEnv() },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error(`updater CLI 超时\n${stdout}\n${stderr}`)); }, 60000);
    child.once('close', (value) => { clearTimeout(timer); resolve(value); });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
  });
  return { code, stdout, stderr };
}

test('独立升级进程同样拒绝旧版 activeRun 中的运行任务，不触发下载或安装', async () => {
  resetState();
  seedOldInstall();
  const activeRun = { runId: 'run-manual', status: 'running', pid: process.pid };
  fs.writeFileSync(path.join(stateHome, 'antigravity-kimi-status.json'), JSON.stringify({ activeRun }));
  const { code, stderr } = await runUpdaterCli();
  assert.equal(code, 1);
  assert.match(stderr, /Kimi 任务正在运行/);
  assert.equal(plugin.readUpdateStatus(stateHome).status, 'failed');
  assert.equal(JSON.parse(installMarker()).version, CURRENT);
  assert.deepEqual(mockState.hits, []);
  assert.deepEqual(agyCalls(), []);
});

test('另一个独立 CLI 查询版本失败时不得解除安装中的互斥标记', async () => {
  resetState();
  plugin.patchUpdateStatus({ status: 'running', stage: 'installing', pid: process.pid }, stateHome);
  const { code } = await runUpdaterCli([]);
  assert.notEqual(code, 0);
  const current = plugin.readUpdateStatus(stateHome);
  assert.equal(current.stage, 'installing');
  assert.equal(plugin.isUpdateRunning(current), true);
  assert.equal(current.pid, process.pid);
});

test('update-plugin.mjs 作为独立 CLI 进程跑完整升级（server 用 detached 拉起的就是它）', async () => {
  resetState();
  seedOldInstall();
  mockState.files.set('/download/plugin.tar.gz', buildArchive(TARGET));
  const { code, stdout, stderr } = await runUpdaterCli();
  assert.equal(code, 0, `${stdout}\n${stderr}`);
  const state = plugin.readUpdateStatus(stateHome);
  assert.equal(state.status, 'done');
  assert.equal(state.targetVersion, TARGET);
  assert.equal(JSON.parse(installMarker()).version, TARGET);
});

// ---------------------------------------------------------------------------
// 6. 控制台接口
// ---------------------------------------------------------------------------

test('/api/update：返回当前版本、最新版本、更新说明与缓存标记；force=1 强刷', async () => {
  resetState();
  mockState.releases = [{ tag_name: `v${TARGET}`, body: '接口测试说明', html_url: `${mockBase}/${REPO}/releases/tag/v${TARGET}` }];
  const cached = await api('/api/update');
  assert.equal(cached.status, 200);
  assert.equal(cached.data.ok, true);
  assert.equal(cached.data.currentVersion, CURRENT);
  assert.equal(cached.data.latestVersion, TARGET);
  assert.equal(cached.data.hasUpdate, true);
  assert.equal(cached.data.notes, '接口测试说明');
  assert.equal(cached.data.fromCache, false);
  assert.equal(cached.data.error, '');
  assert.equal(cached.data.updateState.status, 'idle');

  const again = await api('/api/update');
  assert.equal(again.data.fromCache, true, '不带 force 时走 24 小时缓存');
  const forced = await api('/api/update?force=1');
  assert.equal(forced.data.fromCache, false);
});

test('/api/update/start：有 Kimi 任务在跑时返回 409；已有升级进程时直接返回当前状态', async () => {
  resetState();
  mockState.releases = [{ tag_name: `v${TARGET}`, body: '' }];
  const statusFile = path.join(stateHome, 'antigravity-kimi-status.json');
  const liveRun = {
    runId: 'run-busy', convId: 'conv-regression', workspace: temp, status: 'running', step: '运行中',
    pid: process.pid, pgid: process.pid, supervisorPid: process.pid, startedAt: Date.now(), updatedAt: Date.now(), logs: [], steps: [], git: {},
  };
  fs.writeFileSync(statusFile, JSON.stringify({ schemaVersion: 1, updatedAt: Date.now(), workspaceDefaults: {}, conversations: {}, runs: { 'run-busy': liveRun }, activeRun: liveRun, lastRun: null, cliCapabilities: null }));
  const blocked = await api('/api/update/start', { targetVersion: TARGET });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.ok, false);
  assert.match(blocked.data.error, /当前有 Kimi 任务正在运行，请等待完成或停止后再升级/);
  assert.equal(plugin.readUpdateStatus(stateHome).status, 'idle', '被拦截时不能启动升级进程');

  // 监督进程已退出，独立进程组中的任务仍在执行。
  liveRun.supervisorPid = 999999;
  fs.writeFileSync(statusFile, JSON.stringify({ runs: { 'run-busy': liveRun }, activeRun: liveRun }));
  assert.equal((await api('/api/update/start', { targetVersion: TARGET })).status, 409);
  assert.equal(plugin.readUpdateStatus(stateHome).status, 'idle');

  // 任务收掉之后：换一个「已有存活升级进程」的场景
  fs.writeFileSync(statusFile, JSON.stringify({ schemaVersion: 1, updatedAt: Date.now(), workspaceDefaults: {}, conversations: {}, runs: {}, activeRun: null, lastRun: null, cliCapabilities: null }));
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  try {
    plugin.patchUpdateStatus({ status: 'running', stage: 'downloading', pid: holder.pid, fromVersion: CURRENT, targetVersion: TARGET, startedAt: Date.now() }, stateHome);
    const running = await api('/api/update/start', { targetVersion: TARGET });
    assert.equal(running.status, 200);
    assert.equal(running.data.alreadyRunning, true);
    assert.equal(running.data.state.pid, holder.pid);
  } finally {
    holder.kill();
    await new Promise((resolve) => holder.once('exit', resolve));
  }
});

test('/api/update/start + /api/update/status：脱离进程组启动升级并轮询到完成', async () => {
  resetState();
  seedOldInstall();
  mockState.files.set(`/${REPO}/archive/refs/tags/v${TARGET}.tar.gz`, buildArchive(TARGET));
  mockState.releases = [{ tag_name: `v${TARGET}`, body: '一键升级' }];

  const [started, second] = await Promise.all([api('/api/update/start', {}), api('/api/update/start', {})]);
  assert.equal(started.status, 200, JSON.stringify(started.data));
  assert.equal(started.data.ok, true);
  assert.equal(started.data.state.status, 'running');
  assert.equal(started.data.state.targetVersion, TARGET);
  assert.ok(started.data.state.pid > 0);
  assert.equal(second.data.state.pid, started.data.state.pid, '同时收到两次升级请求也只应启动一个进程');

  let state = started.data.state;
  for (let i = 0; i < 200 && state.status === 'running'; i += 1) {
    await wait(100);
    const polled = await api('/api/update/status');
    assert.equal(polled.status, 200);
    assert.equal(polled.data.currentVersion, CURRENT);
    state = polled.data.state;
  }
  assert.equal(state.status, 'done', state.error);
  assert.equal(state.stage, 'done');
  assert.equal(JSON.parse(installMarker()).version, TARGET);
  assert.deepEqual(agyCalls().map((args) => args.slice(0, 2).join(' ')), ['plugin validate', 'plugin install', 'plugin validate', 'plugin enable']);

  // 目标版本低于当前版本：直接拒绝，不启动进程
  const rejected = await api('/api/update/start', { targetVersion: '0.1.0' });
  assert.equal(rejected.data.ok, false);
  assert.match(rejected.data.error, /不高于当前版本/);
});

test('/api/update/status：记录的升级进程已异常退出时自动收口为 failed', async () => {
  resetState();
  plugin.patchUpdateStatus({ status: 'running', stage: 'installing', pid: 999999, fromVersion: CURRENT, targetVersion: TARGET }, stateHome);
  const result = await api('/api/update/status');
  assert.equal(result.status, 200);
  assert.equal(result.data.state.status, 'failed');
  assert.equal(result.data.state.stage, 'failed');
  assert.match(result.data.state.error, /异常退出/);
  assert.equal(plugin.readUpdateStatus(stateHome).status, 'failed');
});

test('控制台页面模板带版本号按钮与更新弹窗，且不改动 plugin.json 的版本', async () => {
  const html = await (await fetch(`${base}/`)).text();
  assert.match(html, /id="versionTrigger"/);
  assert.match(html, /id="updateDialog"/);
  assert.ok(html.includes(`v${CURRENT}`), '顶栏按钮显示真实版本号');
  assert.doesNotMatch(html, /__PLUGIN_VERSION__/, '版本占位符必须被服务端替换掉');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8')).version, CURRENT);
});

test('控制台升级只能使用刚查到的版本资产和校验文件', async () => {
  resetState();
  mockState.releases = [{ tag_name: 'v' + TARGET, body: '本轮版本' }];
  for (const key of ['downloadUrl', 'sha256Url']) {
    const response = await api('/api/update/start', { targetVersion: TARGET, [key]: mockBase + '/unrelated' });
    assert.equal(response.status, 400);
    assert.match(response.data.error, /版本资产/);
    assert.equal(plugin.readUpdateStatus(stateHome).status, 'idle');
  }
});

test('下载过程中出现其他安装或原插件变化时，禁止覆盖新版及回滚到旧状态', async () => {
  for (const existed of [false, true]) {
    resetState();
    if (existed) seedOldInstall();
    const archive = buildArchive(TARGET);
    const result = await plugin.runUpdate({
      env: testEnv(), stateHome, targetVersion: TARGET, downloadUrl: mockBase + '/download/plugin.tar.gz',
      fetchImpl: async () => {
        fs.mkdirSync(installDir, { recursive: true });
        fs.writeFileSync(path.join(installDir, 'plugin.json'), JSON.stringify({ name: 'kimi-collaborator', version: '1.0.0' }));
        fs.writeFileSync(path.join(installDir, 'new-marker'), 'keep');
        return new Response(archive);
      },
    });
    assert.equal(result.status, 'failed');
    assert.match(result.error, /安装目录已变化/);
    assert.equal(fs.readFileSync(path.join(installDir, 'new-marker'), 'utf8'), 'keep');
    assert(!agyCalls().some(args => args.includes('install')));
  }
});

test('更新包重定向每跳重新校验，跨出允许范围时不发出下一次请求', async () => {
  resetState();
  seedOldInstall();
  const calls = [];
  const result = await plugin.runUpdate({
    env: testEnv(), stateHome, targetVersion: TARGET, downloadUrl: mockBase + '/start',
    fetchImpl: async (url, options) => {
      calls.push([String(url), options.redirect]);
      return Response.redirect(calls.length === 1 ? mockBase + '/next' : 'https://other.invalid/test');
    },
  });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /跳转/);
  assert.deepEqual(calls, [[mockBase + '/start', 'manual'], [mockBase + '/next', 'manual']]);
  assert.equal(agyCalls().length, 0);
});
