import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const runner = path.join(root, 'skills/kimi/scripts/run-kimi.mjs');
const server = path.join(root, 'sidecars/kimi-console/server.mjs');

async function waitUntil(check) {
  const until = Date.now() + 8000;
  while (Date.now() < until) {
    if (await check()) return;
    await delay(25);
  }
  assert.fail('等待夹具超时');
}

// 独立 HOME、模拟 ps / lsof。所有信号仅针对本用例实际启动的子进程。
function fixture(t) {
  fs.mkdirSync(path.join(root, '.tmp'), { recursive: true });
  const base = fs.realpathSync(fs.mkdtempSync(path.join(root, '.tmp/kimi-stop-')));
  // The fake CLI writes signal markers in the project. Its Kimi profile, like
  // the real user's, must never be a descendant of that project.
  const dir = path.join(base, 'project'), home = path.join(base, 'profile');
  for (const folder of [dir, home]) fs.mkdirSync(folder);
  const file = name => path.join(dir, name);
  const write = (name, text) => fs.writeFileSync(file(name), text, { mode: 0o700 });
  const env = {
    HOME: dir, TMPDIR: dir, KIMI_CODE_HOME: home, KIMI_COLLABORATOR_STATE_HOME: dir,
    KIMI_BIN: file('kimi'), STATUS: file('antigravity-kimi-status.json'), KIMI_UPDATE_CHECK: '0',
    PATH: [dir, path.dirname(process.execPath), '/bin', '/usr/bin'].join(path.delimiter),
  };
  const read = () => JSON.parse(fs.readFileSync(env.STATUS, 'utf8'));
  fs.writeFileSync(path.join(home, 'config.toml'), `default_model = "test/k3"
[providers.test]
type = "kimi"
base_url = "https://example.invalid"
[models."test/k3"]
provider = "test"
model = "k3"
`);
  write('git', '#!/bin/sh\nexit 1\n');
  write('ps', `#!/usr/bin/env node
const fs = require('fs');
const run = JSON.parse(fs.readFileSync(process.env.STATUS)).activeRun;
if (!run?.pid) process.exit(0);
const mode = fs.readFileSync(process.env.HOME + '/mode', 'utf8');
if (mode === 'failed') process.exit(1);
if (mode === 'finish') {
  fs.writeFileSync(process.env.HOME + '/finish', '1');
  setTimeout(() => process.exit(0), 300);
}
console.log(run.pid, mode === 'parent' ? 999999 : run.supervisorPid || 1,
  mode === 'group' ? 999999 : run.pgid, 'kimi-code');`);
  write('lsof', '#!/bin/sh\necho "n$HOME/actual.stream.jsonl"\n');
  write('mode', 'ok');
  write('kimi', `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.10.1'); process.exit(0); }
if (args.includes('--help')) process.exit(0);
if (args.includes('__kimi_collaborator_probe__')) { console.error('Cannot combine --prompt with --yolo.'); process.exit(1); }
const mark = name => fs.writeFileSync(process.env.HOME + '/' + name, String(process.pid));
if (process.env.IGNORE_STOP) process.on('SIGTERM', () => mark('got-term'));
if (process.env.SLOW_STOP) process.on('SIGTERM', () => {
  fs.writeFileSync(process.env.HOME + '/mode', 'failed');
  mark('got-term');
  setTimeout(() => process.exit(143), 3500);
});
if (process.env.REFUSE_STOP) process.on('SIGTERM', () => {
  fs.writeFileSync(process.env.HOME + '/mode', 'parent');
  mark('got-term');
});
mark('ready');
const finish = () => {
  console.log(JSON.stringify({ type:'session.resume_hint', session_id:'finished' }));
  process.exit(0);
};
if (process.env.REFUSE_STOP) setInterval(() => {
  if (fs.existsSync(process.env.HOME + '/finish')) finish();
}, 30);
setTimeout(finish, 15000);`);
  const launch = (args, extra = {}, options = {}) => {
    const child = spawn(process.execPath, args, { cwd: dir, env: { ...env, ...extra }, ...options });
    const exited = once(child, 'close');
    t.after(async () => {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
      await exited;
    });
    return { child, exited };
  };
  const cli = (args, extra) => {
    const { child, exited } = launch([runner, ...args], extra);
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    return exited.then(([code]) => ({ code, data: JSON.parse(output || '{}') }));
  };
  const run = (timeout, extra) => cli(['run', dir, '--model', 'test/k3', '--conv-id', 'stop-test',
    '--timeout', String(timeout), '--prompt', 'offline'], extra);
  const stop = id => cli(['stop', '--run-id', id]);
  const ready = () => waitUntil(() => fs.existsSync(file('ready')));
  t.after(() => {
    const result = spawnSync('trash', [base], { stdio: 'ignore' });
    if (result.status !== 0) t.diagnostic('临时夹具保留于 ' + base);
  });
  return { dir, file, write, read, run, stop, launch, ready };
}

test('进程查询失败不误报停止，超时仍生效且无需同步等待强杀', async t => {
  const f = fixture(t);
  const task = f.run(2);
  await f.ready();
  const id = f.read().activeRun.runId;
  f.write('mode', 'failed');
  const result = await f.stop(id);
  assert.equal(result.code, 1);
  assert.equal(result.data.error.code, 'STOP_UNCONFIRMED');
  assert.deepEqual(result.data.stopped, []);
  const live = f.read().runs[id];
  assert.equal(live.status, 'running');
  assert.equal(live.stopRequested, false);
  assert.equal(live.stopSignaledAt, undefined);
  const { data: { run } } = await task;
  assert.equal(run.status, 'timeout');
  assert.equal(run.timeoutReason, 'total');
  assert.ok(run.finishedAt - run.deadlineAt < 3000, '子进程正常响应 SIGTERM，应在强杀前完成收口');
});

test('超时扫描进程时任务已正常完成，未送达的信号不改变结果', async t => {
  const f = fixture(t);
  const task = f.run(2, { REFUSE_STOP: '1' });
  await f.ready();
  f.write('mode', 'finish');
  const result = (await task).data.run;
  assert.equal(result.status, 'done');
  assert.equal(result.timeoutReason, undefined);
  assert.equal(fs.existsSync(f.file('got-term')), false);
});

test('停止可重试，等待期间能查状态，手动停止后慢退出跨过截止时间仍是手动停止', async t => {
  const f = fixture(t);
  const task = f.run(3, { SLOW_STOP: '1' });
  await f.ready();
  const runId = f.read().activeRun.runId;
  const socket = net.createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  f.launch([server], { KIMI_CONSOLE_STANDALONE: '1', PORT: String(port) });
  const base = 'http://127.0.0.1:' + port;
  await waitUntil(() => fetch(base + '/healthz').then(r => r.ok, () => false));
  const body = { workspace: f.dir, convId: 'conv-stop-test', runId };
  const requestStop = () => fetch(base + '/api/stop', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Kimi-Console-Request': '1' },
    body: JSON.stringify(body),
  });
  for (const mode of ['parent', 'group']) {
    f.write('mode', mode);
    const failure = await requestStop();
    assert.equal(failure.status, 400);
    assert.equal((await failure.json()).data.error.code, 'STOP_UNCONFIRMED');
    assert.equal(fs.existsSync(f.file('got-term')), false);
  }
  f.write('mode', 'ok');
  const stopping = requestStop();
  await waitUntil(() => fs.existsSync(f.file('got-term')));
  const status = await (await fetch(base + '/api/status?' + new URLSearchParams(body))).json();
  assert.equal(status.activeRun?.runId, runId, '停止等待期间应继续显示运行中的任务');
  assert.equal(status.activeRun.stopRequested, true);
  assert.equal((await stopping).status, 200);
  const result = (await task).data.run;
  assert.equal(result.status, 'stopped');
  assert.ok(result.stopSignaledAt < result.deadlineAt && result.deadlineAt < result.finishedAt);
  assert.equal(result.timeoutReason, undefined);
  assert.equal(result.exitCode, 143);
  assert.equal(f.read().activeRun, null);
});

test('收到停止信号后仍在运行，强杀前归属变化则拒绝，后续自然完成保留成功状态', async t => {
  const f = fixture(t);
  const task = f.run(0, { REFUSE_STOP: '1' });
  await f.ready();
  const id = f.read().activeRun.runId;
  const result = await f.stop(id);
  assert.equal(fs.existsSync(f.file('got-term')), true);
  assert.equal(result.data.error.code, 'STOP_UNCONFIRMED');
  assert.deepEqual(result.data.stopped, []);
  assert.equal(f.read().activeRun.runId, id);
  assert.equal(f.read().activeRun.stopSignaledAt, undefined);
  assert.equal(f.read().activeRun.stopRequested, false);
  f.write('finish', '1');
  assert.equal((await task).data.run.status, 'done');
});

test('进程忽略首次停止时，重新核验归属后结束实际 CLI 并等待退出', async t => {
  const f = fixture(t);
  // Linux must recognize the real bwrap command, not just the simulated title.
  if (process.platform === 'linux') f.write('ps', '#!/bin/sh\nexec /bin/ps "$@"\n');
  const task = f.run(0, { IGNORE_STOP: '1' });
  await f.ready();
  const { runId, pid } = f.read().activeRun;
  const actual = Number(fs.readFileSync(f.file('ready'), 'utf8'));
  if (process.platform === 'linux') assert.notEqual(pid, actual);
  const result = await f.stop(runId);
  assert.equal(result.code, 0, result.data.message);
  assert.equal(fs.readFileSync(f.file('got-term'), 'utf8'), String(actual));
  assert.equal((await task).data.run.status, 'stopped');
  assert.throws(() => process.kill(actual, 0), { code: 'ESRCH' });
  assert.equal(f.read().activeRun, null);
});

test('无人监督时核对任务日志身份，停止后按退出事实补采', async t => {
  const f = fixture(t);
  const out = fs.openSync(f.file('actual.stream.jsonl'), 'w');
  const { child, exited } = f.launch([f.file('kimi')], {}, { detached: true, stdio: ['ignore', out, 'ignore'] });
  fs.closeSync(out);
  await f.ready();
  const run = {
    runId: 'isolated-run', workspace: f.dir, supervised: false, status: 'running',
    pid: child.pid, pgid: child.pid, startedAt: Date.now(), logFile: f.file('other.stream.jsonl'),
  };
  const save = () => f.write('antigravity-kimi-status.json', JSON.stringify({ runs: { [run.runId]: run }, activeRun: run }));
  f.write('other.stream.jsonl', '');
  save();
  assert.equal((await f.stop(run.runId)).data.error.code, 'STOP_UNCONFIRMED');
  assert.equal(f.read().activeRun.status, 'running');
  run.logFile = f.file('actual.stream.jsonl');
  save();
  const result = await f.stop(run.runId);
  assert.equal(result.data.ok, true);
  assert.equal(result.data.stopped[0].exited, true);
  assert.equal((await exited)[1], 'SIGTERM');
  assert.equal(f.read().lastRun.status, 'stopped');
  assert.equal(f.read().activeRun, null);
});
