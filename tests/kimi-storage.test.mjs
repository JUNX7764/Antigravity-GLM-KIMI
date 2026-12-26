import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as lib from '../skills/kimi/scripts/kimi-lib.mjs';
import { storageSummary } from '../sidecars/kimi-console/storage.mjs';
import { buildHandoff } from '../sidecars/kimi-console/handoff.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const temporary = path.join(root, '.tmp');
fs.mkdirSync(temporary, { recursive: true });
const temp = fs.realpathSync(fs.mkdtempSync(path.join(temporary, 'storage-')));
const state = path.join(temp, 'state'), bin = path.join(temp, 'bin');
const home = path.join(temp, 'home'), recycle = path.join(temp, 'trash');
const model = 'kimi-code/k3.1-pro';
const runner = path.join(root, 'skills/kimi/scripts/run-kimi.mjs');
let env, server, url;

before(async () => {
  for (const dir of [state, home, bin, recycle]) fs.mkdirSync(dir);
  process.env.KIMI_COLLABORATOR_STATE_HOME = state;
  process.env.KIMI_CODE_HOME = home;
  fs.writeFileSync(path.join(home, 'config.toml'), [
    '[providers.kimi-code]', 'type = "kimi"', 'base_url = "https://example.invalid"',
    '[models."' + model + '"]', 'provider = "kimi-code"', 'model = "fixture"',
  ].join('\n'));
  const fake = path.join(bin, 'fixture-kimi');
  fs.writeFileSync(fake, `#!/usr/bin/env node
if(process.argv.includes('--version')) console.log('2.9.0');
else if(process.argv.includes('--help')) console.log('--yolo --auto');
else if(process.argv[2]==='session') console.log('[]');
else process.exit(1);
`, { mode: 0o755 });
  // Simulate an OS recycle bin that can block or refuse a request. Only fixture
  // directories can be moved, even if a regression were to pass the wrong path.
  fs.writeFileSync(path.join(bin, 'trash'), `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const src = process.argv[2], dest = process.env.RECYCLE;
const id = path.basename(src), kind = path.basename(path.dirname(src));
if (!['antigravity-teams', 'antigravity-tower'].includes(kind) || !id.startsWith('run-') ||
    fs.realpathSync(src) !== path.join(process.env.KIMI_COLLABORATOR_STATE_HOME, kind, id)) process.exit(3);
if (id === 'run-fail') process.exit(1);
if (id === 'run-slow') {
  fs.writeFileSync(dest + '/entered', '');
  const deadline = Date.now() + 15000;
  while(!fs.existsSync(dest + '/release') && Date.now() < deadline)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
}
fs.renameSync(src, path.join(dest, kind + '-' + id));
`, { mode: 0o755 });
  const socket = net.createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  env = { ...process.env, HOME: home, KIMI_CONSOLE_STANDALONE: '1', KIMI_UPDATE_CHECK: '0',
    GIT_CEILING_DIRECTORIES: temp, PATH: bin + path.delimiter + process.env.PATH,
    KIMI_BIN: fake, RECYCLE: recycle, PORT: String(port) };
  for (const key of Object.keys(env)) if (key.startsWith('ANTIGRAVITY_')) delete env[key];
  url = 'http://127.0.0.1:' + port;
  server = spawn(process.execPath, [path.join(root, 'sidecars/kimi-console/server.mjs')], { env, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(url + '/healthz')).ok) return; } catch {}
    await wait(50);
  }
  throw Error('启动隔离服务失败');
});
after(async () => {
  if (server && server.exitCode === null) { server.kill(); await once(server, 'exit'); }
  // CI without a system trash command discards its disposable checkout.
  spawnSync('trash', [temp], { stdio: 'ignore' });
});
async function api(route, body) {
  const res = await fetch(url + route, { method: 'POST', headers: {
    'Content-Type': 'application/json', 'X-Kimi-Console-Request': '1',
  }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
  return res.json();
}
function create(name, options = {}) {
  const workspace = path.join(temp, options.workspace || name);
  fs.mkdirSync(workspace, { recursive: true });
  const runId = 'run-' + name, convId = 'conv-' + (options.conv || name);
  const startedAt = Date.now() - 60000, finishedAt = Date.now();
  const run = { execution: options.tower ? 'tower' : 'swarm', runId, convId, workspace,
    status: 'done', startedAt, finishedAt, ...(options.tower ? { towerKey: runId } : {}) };
  const dir = lib.teamStorage(runId, true);
  const team = { ...run, tasks: [], interactions: [], missions: [] };
  if (options.legacy) { delete team.workspace; delete team.convId; }
  fs.writeFileSync(path.join(dir, 'team.json'), JSON.stringify(team));
  fs.writeFileSync(path.join(dir, 'sent-cmd-abcd.json'), '{}');
  fs.writeFileSync(path.join(dir, 'ack-abcd'), '{"ok":true}');
  if (options.tower) {
    const copy = lib.towerRepoPath(runId);
    fs.mkdirSync(copy, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'kimi-integration'], { cwd: copy, env });
    fs.writeFileSync(path.join(copy, 'sample'), 'fixture');
  }
  if (!options.archived) lib.updateStatus(s => { s.runs[runId] = run; });
  const p = { workspace, convId, runId, bindingRevision: 'none' };
  return { p, dir, run };
}
const summary = p => api('/api/storage', p);
const clean = (p, digest) => api('/api/storage/clean', { ...p, digest, confirm: p.runId });
const towerTrash = (p, digest) => api('/api/team/manage', { ...p, digest, confirm: p.runId, action: 'trash' });

test('存储仅列出对应项目和对话，独立计算记录、指令和回执，支持索引已淘汰的新记录', async () => {
  const { p, dir } = create('scope', { legacy: true });
  const archived = create('archived', { conv: 'scope', workspace: 'scope', archived: true });
  const unknown = create('unassigned', { archived: true, legacy: true });
  create('private', { workspace: 'scope' });
  create('other', { conv: 'scope' });
  const { rows, totals, unattributed } = await summary(p);
  assert.equal(rows.length, 2);
  assert.deepEqual(new Set(rows.map(x => x.runId)), new Set([p.runId, archived.run.runId]));
  assert.equal(unattributed, 1);
  assert.equal(totals.receipts, 26);
  assert.equal(totals.records, [dir, archived.dir].reduce((n, d) => n + fs.statSync(path.join(d, 'team.json')).size, 0));
  assert.equal(totals.bytes, totals.receipts + totals.records);
  assert.equal(totals.towers, 0);
  const digest = rows.find(x => x.runId === p.runId).digest;
  for (const mismatch of [{ workspace: temp }, { convId: 'conv-private' }, { bindingRevision: 'old' },
    { runId: '../run-scope' }, { runId: unknown.run.runId }])
    assert.equal((await clean({ ...p, ...mismatch }, digest)).ok, false);
  assert(fs.existsSync(dir) && fs.existsSync(unknown.dir));
  assert.equal((await clean(archived.p, rows.find(x => x.runId === archived.p.runId).digest)).ok, true);
  assert.equal((await summary(p)).rows.length, 1);
});

test('快照过期、任务活跃、缺失确认、文件异常和回收失败均保留原数据', async () => {
  const { p, dir } = create('checks');
  const digest = (await summary(p)).rows[0].digest;
  assert.equal((await api('/api/storage/clean', { ...p, digest })).ok, false);
  fs.writeFileSync(path.join(dir, 'ack-cafe'), '{}');
  assert.match((await clean(p, digest)).error, /已变化/);
  lib.updateStatus(s => { s.runs[p.runId].status = 'running'; });
  assert.equal((await summary(p)).rows[0].digest, undefined);
  assert.match((await clean(p, digest)).error, /仍有任务/);
  lib.updateStatus(s => { s.runs[p.runId].status = 'done'; });
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'must not move');
  assert.equal((await summary(p)).rows[0].digest, undefined);
  const link = create('link');
  fs.symlinkSync(path.join(dir, 'notes.txt'), path.join(link.dir, 'ack-dead'));
  assert.equal((await summary(link.p)).rows[0].digest, undefined);
  const fail = create('fail');
  const result = await clean(fail.p, (await summary(fail.p)).rows[0].digest);
  assert.match(result.error, /废纸篓/);
  assert(fs.existsSync(fail.dir) && fs.existsSync(dir) && fs.existsSync(link.dir));
  assert.deepEqual(lib.readStatus().workspaceOperations, {});
});

test('慢速 Tower 清理不占用全局锁，同项目互斥，其他项目可写，拒绝过期确认', async t => {
  const { p, run } = create('slow', { tower: true });
  const fast = create('fast', { tower: true });
  const initial = await summary(p);
  const details = initial.rows.find(x => x.kind === 'details');
  assert(!details.digest && details.reason.includes('副本'));
  assert(initial.totals.towers > 0);
  const copy = lib.towerRepoPath(run.towerKey);
  fs.writeFileSync(path.join(copy, 'new'), 'after preview');
  assert.match((await towerTrash(p, initial.rows.find(x => x.kind === 'tower').digest)).error, /已变化/);
  assert(fs.existsSync(copy));
  const { digest } = await api('/api/team/manage', { ...p, action: 'trash-preview' });
  const otherDigest = (await summary(fast.p)).rows.find(x => x.kind === 'tower').digest;
  const pending = towerTrash(p, digest);
  try {
    for (let i = 0; i < 200 && !fs.existsSync(recycle + '/entered'); i++) await wait(25);
    assert(fs.existsSync(recycle + '/entered'));
    const began = Date.now();
    const s = lib.readStatus();
    assert.equal(lib.activeOperations(s).length, 1);
    assert.equal(lib.projectBusy(s, { workspace: p.workspace + '/child' }), true);
    assert.equal(lib.projectBusy(s, fast.p), false);
    assert.equal(lib.projectBusy(s, { convId: p.convId, workspace: fast.p.workspace }), true);
    assert(lib.overlapsProject({ base: { common: 'same' } }, { base: { common: 'same' } }));
    lib.updateStatus(current => { current.workspaceDefaults.unrelated = { model }; });
    assert.match((await towerTrash(p, digest)).error, /正在应用或清理/);
    assert.match((await api('/api/handoff', { ...p, sessionId: '' })).error, /仍在执行/);
    assert.match((await api('/api/update/start', { targetVersion: '0.0.0' })).error, /应用或清理/);
    const cli = args => {
      const result = spawnSync(process.execPath, [runner, ...args], { env, encoding: 'utf8', timeout: 8000 });
      assert.equal(result.status, 3, result.stderr + result.stdout);
      return JSON.parse(result.stdout).blocked.code;
    };
    assert.equal(cli(['bind', '--conv-id', p.convId, '--clear']), 'TEAM_BUSY');
    assert.equal(cli(['run', p.workspace, '--conv-id', 'conv-override', '--model', model,
      '--allow-concurrent', '--prompt', 'fixture']), 'PROJECT_BUSY');
    const concurrent = await towerTrash(fast.p, otherDigest);
    assert.equal(concurrent.ok, true, concurrent.error);
    const elapsed = Date.now() - began;
    await wait(Math.max(0, 3250 - elapsed));
    assert(fs.existsSync(copy), '应当在第一个回收操作尚未完成时办完另一项目的请求');
    assert(!fs.existsSync(lib.towerRepoPath(fast.run.towerKey)));
    assert.equal(lib.readStatus().runs[fast.p.runId].cleanedAt > 0, true);
    t.diagnostic('另一项目写入、回收和冲突检查共 ' + elapsed + ' ms，第一项目保持忙碌 ' + (Date.now() - began) + ' ms');
  } finally {
    fs.writeFileSync(recycle + '/release', '');
    await pending;
  }
  assert.equal((await pending).ok, true);
  const final = lib.readStatus();
  assert(final.runs[p.runId].cleanedAt && final.runs[fast.p.runId].cleanedAt);
  assert.equal(final.workspaceDefaults.unrelated.model, model);
  assert.deepEqual(final.workspaceOperations, {});
  const remaining = (await summary(p)).rows;
  assert.equal(remaining.length, 1);
  assert.equal((await clean(p, remaining[0].digest)).ok, true);
  assert.equal((await summary(p)).totals.bytes, 0);
});

test('已退出进程的登记可恢复，保留进行中操作所需的旧索引和绑定', () => {
  const { p } = create('retention');
  const current = lib.updateStatus(s => {
    s.conversations[p.convId] = { updatedAt: 1 };
    s.workspaceOperations.stale = { ...p, pid: 2147483647 };
    return s;
  });
  assert.equal(lib.projectBusy(current, p), false);
  lib.updateStatus(s => assert.deepEqual(s.workspaceOperations, {}));
  current.workspaceOperations.live = { ...p, pid: process.pid };
  lib.pruneRuns(current, 0);
  lib.pruneConversations(current, 0);
  assert(current.runs[p.runId] && current.conversations[p.convId]);
  assert.equal(storageSummary(p).rows[0].reason, '');
});

test('快照必须属于指定对话、项目和副本。手动清理后交接保留摘要，避免误报文件异常', async () => {
  const { p, run, dir } = create('identity');
  assert(lib.readTeamSnapshot(p.runId, run));
  const original = fs.readFileSync(path.join(dir, 'team.json'), 'utf8');
  for (const mismatch of [{ workspace: temp }, { convId: 'conv-wrong' }, { towerKey: 'run-wrong' }]) {
    fs.writeFileSync(path.join(dir, 'team.json'), JSON.stringify({ ...JSON.parse(original), ...mismatch }));
    assert.equal(lib.readTeamSnapshot(p.runId, run), null);
    assert.equal(storageSummary(p).rows[0].digest, undefined);
    assert.match(buildHandoff(null, null, p.workspace, null, run).text, /协作详情缺失/);
  }
  fs.writeFileSync(path.join(dir, 'team.json'), original);
  lib.updateStatus(s => { s.runs[p.runId].finalMessage = '保留这一条摘要'; });
  assert.equal((await clean(p, storageSummary(p).rows[0].digest)).ok, true);
  const retained = lib.readStatus().runs[p.runId];
  const text = buildHandoff(null, null, p.workspace, null, retained).text;
  assert.doesNotMatch(text, /协作详情缺失/);
  assert.match(text, /已按确认移入废纸篓/);
  assert.match(text, /保留这一条摘要/);
});

test('状态根目录可以使用别名，指向其他目录的副本和快照均不可清理', async () => {
  const { p, run, dir } = create('alias', { tower: true });
  const actual = lib.towerRepoPath(run.towerKey);
  const alias = path.join(temp, 'state-alias');
  fs.symlinkSync(state, alias, 'dir');
  process.env.KIMI_COLLABORATOR_STATE_HOME = alias;
  try {
    assert.equal(lib.towerRepoPath(run.towerKey), path.join(alias, 'antigravity-tower', run.towerKey));
    assert.equal(lib.normalizeWorkspace(lib.towerRepoPath(run.towerKey)), actual);
    assert.equal(lib.teamStorage(run.runId), dir);
    assert(storageSummary(p).rows.find(x => x.kind === 'tower').digest);
  } finally { process.env.KIMI_COLLABORATOR_STATE_HOME = state; }
  for (const folder of [actual, dir]) {
    fs.renameSync(folder, folder + '-original');
    fs.symlinkSync(p.workspace, folder, 'dir');
  }
  const result = await summary(p);
  assert.equal(result.totals.unknown, 2);
  assert(result.rows.every(x => !x.digest));
  assert.equal((await towerTrash(p, 'stale')).ok, false);
  assert(fs.statSync(p.workspace).isDirectory());
});

test('窄屏协作存储能够预览、取消、拦截过期确认并回收选定记录，暗色与浅色均不溢出',
  { skip: !(process.env.PLAYWRIGHT_CORE && process.env.CHROME_PATH) }, async t => {
    const options = { workspace: '示例项目', conv: 'storage-ui' };
    const { p, dir } = create('sample', options);
    const tower = create('review', { ...options, tower: true });
    const { chromium } = await import(process.env.PLAYWRIGHT_CORE);
    const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 375, height: 820 } });
    page.setDefaultTimeout(7000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(({ workspace, convId }) => {
      window.sidecar = { conversationId: convId, getWorkspaceUris: async () => [workspace],
        fetch: window.fetch.bind(window), agent: { sendMessage: async () => {} } };
    }, p);
    await page.route('**/api/health', route => route.fulfill({ json: { ok: true, cli: true, config: true, local: true } }));
    lib.updateStatus(s => { s.workspaceOperations.held = { ...p, id: 'held', pid: process.pid, action: 'trash' }; });
    await page.goto(url);
    await page.locator('#lock').filter({ hasText: '清理中' }).waitFor();
    assert(await page.locator('#apply').isDisabled() && await page.locator('#handoff').isDisabled());
    lib.updateStatus(s => { delete s.workspaceOperations.held; });
    await page.reload();
    await page.locator('#lock').filter({ hasText: '未锁定' }).waitFor();
    await page.click('#tab-task');
    await page.click('#teamStorage');
    const dialog = page.locator('#teamDialog');
    const rows = dialog.locator('.storage-row');
    await rows.nth(2).waitFor();
    assert.equal(await rows.count(), 3);
    assert.match(await dialog.innerText(), /指令与回执/);
    assert.match(await dialog.innerText(), /先核对并清理独立副本/);
    for (const [width, colorScheme] of [[375, 'light'], [320, 'dark']]) {
      await page.setViewportSize({ width, height: 820 });
      await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
      assert(await dialog.evaluate(el => [el, ...el.querySelectorAll('.dialog-body,.storage-row,.storage-totals')]
        .every(node => node.scrollWidth <= node.clientWidth + 1)));
      if (process.env.STORAGE_SHOT)
        await dialog.screenshot({ path: process.env.STORAGE_SHOT + '-' + colorScheme + '.png' });
    }
    const select = dialog.getByRole('button', { name: /清理Swarm/ });
    const accept = dialog.getByRole('button', { name: '确认移入废纸篓' });
    await select.click();
    assert.equal(await page.evaluate(() => document.activeElement.textContent), '返回');
    await dialog.getByRole('button', { name: '返回' }).click();
    await select.click();
    fs.writeFileSync(path.join(dir, 'ack-1234'), '{}');
    await accept.click();
    await dialog.getByText(/内容已变化/).waitFor();
    assert(fs.existsSync(dir));
    await dialog.getByRole('button', { name: '重新统计' }).click();
    await select.click();
    await accept.click();
    await dialog.waitFor({ state: 'hidden' });
    assert(!fs.existsSync(dir));
    assert(fs.existsSync(tower.dir));
    await page.click('#healthTrigger');
    await page.click('#healthStorage');
    await rows.nth(1).waitFor();
    assert.equal(await rows.count(), 2);
    assert.doesNotMatch(await dialog.innerText(), /Swarm/);
    await dialog.getByRole('button', { name: /清理Tower 独立副本/ }).click();
    assert.match(await dialog.innerText(), /尚未应用的成果/);
    await accept.click();
    await dialog.waitFor({ state: 'hidden' });
    assert(!fs.existsSync(lib.towerRepoPath(tower.run.towerKey)));
    assert(fs.existsSync(tower.dir));
    assert.deepEqual(errors, []);
  });
