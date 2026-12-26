import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runner = path.join(root, 'skills/kimi/scripts/run-kimi.mjs');
const SUPPORTED = 'kimi-code/k3';
const UNSUPPORTED = 'MiniMax/MiniMax-M4';

let temp, home, state, workspace, configPath, env;
// Fake CLI diagnostics live in its allowed log directory, never beside the workspace.
const fixtureLog = (name, dir = home) => path.join(dir, 'logs', name);

const CONFIG = `# 回归夹具：注释与其它字段必须原样保留
default_model = "${SUPPORTED}"
default_permission_mode = "auto"

[thinking]
enabled = true
effort = "high"   # 全局当前档位

[providers.kimi-code]
type = "kimi"
base_url = "https://example.invalid"

[models."${SUPPORTED}"]
provider = "kimi-code"
model = "k3"
support_efforts = ["low", "high", "max"]
default_effort = "high"

[models."${UNSUPPORTED}"]
provider = "kimi-code"
model = "m4"
`;

before(() => {
  temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-run-regression-')));
  home = path.join(temp, 'home');
  state = path.join(temp, 'state');
  workspace = path.join(temp, 'workspace');
  for (const dir of [home, state, workspace]) fs.mkdirSync(dir, { recursive: true });
  configPath = path.join(home, 'config.toml');
  fs.writeFileSync(configPath, CONFIG);
  fs.writeFileSync(path.join(temp, 'sessions.json'), '[]');
  const fake = path.join(temp, 'fake-kimi');
  fs.writeFileSync(
    fake,
    String.raw`#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === 'session' && args[1] === 'list') { console.log(fs.readFileSync(process.env.FAKE_SESSIONS, 'utf8')); process.exit(0); }
if (args.includes('--version')) { console.log(process.env.FAKE_VERSION || '2.9.0'); process.exit(0); }
if (args.includes('--help')) { console.log('--yolo --auto'); process.exit(0); }
if (args[0] === 'doctor') { console.log('OK'); process.exit(0); }
if (args.includes('__kimi_collaborator_probe__')) { process.stderr.write(process.env.FAKE_NO_FLAGS ? 'Cannot combine --prompt with --yolo.\n' : 'unknown model __kimi_collaborator_probe__\n'); process.exit(1); }
// 派活时记录配置和子进程档位，证明每个任务独立且共享配置未改变
if (process.env.FAKE_PROFILE_LOG) {
 const home = require('node:path').dirname(fs.realpathSync(process.env.KIMI_CODE_HOME + '/config.toml'));
 const cfg = home + '/config.toml';
 fs.appendFileSync(process.env.FAKE_PROFILE_LOG, JSON.stringify({
   home, profile:fs.readFileSync(cfg,'utf8'), uidOnly:(fs.statSync(cfg).mode & 0o077) === 0 && (fs.statSync(home).mode & 0o077) === 0,
   sessions:fs.realpathSync(home+'/sessions'),locks:fs.realpathSync(home+'/locks'),
   args, envEffort:process.env.KIMI_MODEL_THINKING_EFFORT || null,
 }) + '\n');
 if(process.env.FAKE_FAILED) process.exit(1);
}
if (process.env.FAKE_RUN_LOG) fs.appendFileSync(process.env.FAKE_RUN_LOG, JSON.stringify({ argv: args, config: fs.readFileSync(process.env.FAKE_CONFIG, 'utf8'), effort: process.env.KIMI_MODEL_THINKING_EFFORT || null }) + '\n');
if (process.env.FAKE_DELAY_MS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_DELAY_MS));
if (process.env.FAKE_GIT_COMMIT) {
  const git = (...args) => require('node:child_process').execFileSync('git', args);
  fs.writeFileSync('committed.txt', 'committed');
  git('add', 'committed.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'task commit');
  if (process.env.FAKE_GIT_DIRTY) fs.writeFileSync('dirty.txt', 'not committed');
}
if (process.env.FAKE_REBIND) require('node:child_process').execFileSync(process.execPath, JSON.parse(process.env.FAKE_REBIND));
if (process.env.FAKE_LATE_ERROR) { process.stderr.write('warning: retrying\nerror: fixture unavailable\n'); process.exitCode = 1; return; }
console.log(JSON.stringify({ role: 'meta', type: 'system.version', version: 'fake 1.0' }));
console.log(JSON.stringify({ role: 'assistant', content: '已完成' }));
console.log(JSON.stringify({ role: 'meta', type: 'session.resume_hint', session_id: 'session_fake' }));
`,
    { mode: 0o755 },
  );
  env = {
    ...process.env,
    KIMI_CODE_HOME: home,
    KIMI_COLLABORATOR_STATE_HOME: state,
    KIMI_BIN: fake,
    FAKE_SESSIONS: path.join(temp, 'sessions.json'),
    FAKE_CONFIG: configPath,
  };
});

after(() => {
  if (temp) {
    if (spawnSync('trash', [temp]).status !== 0) console.error('temporary fixtures retained', temp);
  }
});

function run(args, extraEnv = {}) {
  const proc = spawnSync(process.execPath, [runner, ...args], { env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 60000 });
  let data = null;
  try {
    data = JSON.parse(proc.stdout);
  } catch {
    throw new Error(`run-kimi 未返回 JSON：${proc.stdout}\n${proc.stderr}`);
  }
  return { status: proc.status, data, stderr: proc.stderr };
}
const readState = () => JSON.parse(fs.readFileSync(path.join(state, 'antigravity-kimi-status.json'), 'utf8'));

test('bind 保存思考档位到绑定与项目记忆，且不改动 config.toml', () => {
  const before = fs.readFileSync(configPath, 'utf8');
  const result = run(['bind', '--conv-id', 'conv-run-test', workspace, '--model', SUPPORTED, '--permission', 'auto', '--effort', 'low']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.data.effort, 'low');
  assert.deepEqual(result.data.effortInfo, {
    requested: 'low',
    effective: 'low',
    supportEfforts: ['low', 'high', 'max'],
    defaultEffort: 'high',
    configSynced: false,
  });
  assert.equal(result.data.binding.effort, 'low');
  const state = readState();
  assert.equal(state.conversations['conv-run-test'].effort, 'low');
  assert.equal(Object.values(state.workspaceDefaults)[0].effort, 'low');
  assert.equal(fs.readFileSync(configPath, 'utf8'), before, 'bind 只写记录，不改 config.toml');
});

test('run 仅对子进程设置档位，且写回绑定', () => {
  const log = fixtureLog('run-supported.log');
  const result = run(['run', workspace, '--conv-id', 'conv-run-test', '--model', SUPPORTED, '--permission', 'auto', '--effort', 'max', '--prompt', '回归测试'], { FAKE_RUN_LOG: log });
  assert.equal(result.status, 0, `${result.stderr}\n${JSON.stringify(result.data.run?.warnings)}`);
  assert.equal(result.data.run.status, 'done');
  assert.equal(result.data.run.effort, 'max');
  assert.equal(result.data.run.effortSynced, true);

  const text = fs.readFileSync(configPath, 'utf8');
  assert.equal(text, CONFIG, '共享配置未修改');
  // 子进程收到所选档位，共享配置保持原样
  const launched = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n')[0]);
  assert.equal(launched.config, CONFIG);
  assert.equal(launched.effort, 'max');
  assert.ok(launched.argv.includes('--auto'));

  const state = readState();
  assert.equal(state.conversations['conv-run-test'].effort, 'max');
  assert.equal(Object.values(state.workspaceDefaults)[0].effort, 'max');
  assert.equal(fs.existsSync(`${configPath}.lock`), false);
});

test('不支持思考档位的模型：忽略 --effort 且不改 config.toml', () => {
  const before = fs.readFileSync(configPath, 'utf8');
  const log = fixtureLog('run-unsupported.log');
  const result = run(['run', workspace, '--conv-id', 'conv-run-test', '--new-session', '--model', UNSUPPORTED, '--permission', 'auto', '--effort', 'high', '--prompt', '回归测试'], { FAKE_RUN_LOG: log });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.data.run.effort, null);
  assert.equal(result.data.run.effortSynced, false);
  assert.ok(result.data.run.warnings.some((w) => w.includes('不支持切换思考档位')), JSON.stringify(result.data.run.warnings));
  assert.equal(fs.readFileSync(configPath, 'utf8'), before);

  // 绑定记录里的档位也一并置空
  const state = readState();
  assert.equal('effort' in state.conversations['conv-run-test'], false);
  assert.equal('effort' in Object.values(state.workspaceDefaults)[0], false);

  // bind 侧同样忽略
  const bind = run(['bind', '--conv-id', 'conv-run-test', workspace, '--model', UNSUPPORTED, '--permission', 'auto', '--effort', 'max']);
  assert.equal(bind.status, 0, bind.stderr);
  assert.equal(bind.data.effort, null);
  assert.ok(bind.data.warnings.some((w) => w.includes('不支持切换思考档位')));
  assert.equal(fs.readFileSync(configPath, 'utf8'), before);
});

test('非法档位被忽略并给出提示，不会阻断派活', () => {
  const log = fixtureLog('run-invalid.log');
  const result = run(['run', workspace, '--model', SUPPORTED, '--permission', 'auto', '--effort', 'ultra', '--prompt', '回归测试'], { FAKE_RUN_LOG: log });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.data.run.effort, null);
  assert.ok(result.data.run.warnings.some((w) => w.includes('ultra')), JSON.stringify(result.data.run.warnings));
});


test('默认 auto；绑定或项目记忆中的 yolo 必须确认，单次允许不放宽后续权限', () => {
  const isolated = path.join(temp, 'permission-state');
  fs.mkdirSync(isolated);
  const extra = { KIMI_COLLABORATOR_STATE_HOME: isolated, FAKE_NO_FLAGS: '1', FAKE_RUN_LOG: fixtureLog('permission.log') };
  const command = ['run', workspace, '--model', SUPPORTED, '--prompt', '权限测试'];
  const status = run(['status', workspace], extra);
  assert.equal(status.data.workspaceDefault.permissionMode, 'auto');
  const fresh = run(command, extra);
  assert.equal(fresh.status, 0, JSON.stringify(fresh.data));
  assert.equal(fresh.data.run.effectivePermissionMode, 'auto');
  let launched = fs.readFileSync(extra.FAKE_RUN_LOG, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(!launched.at(-1).argv.includes('--auto') && !launched.at(-1).argv.includes('--yolo'));

  const bound = run(['bind', '--conv-id', 'conv-legacy', workspace, '--model', SUPPORTED, '--permission', 'yolo'], extra);
  assert.equal(bound.status, 0);
  assert.match(bound.data.warnings.join(''), /派活会被拦截/);
  const inherited = ['run', workspace, '--conv-id', 'conv-legacy', '--prompt', '继承权限'];
  assert.equal(run(inherited, extra).data.blocked.code, 'PERMISSION_UNSUPPORTED');
  assert.equal(run(command, extra).data.blocked.code, 'PERMISSION_UNSUPPORTED');
  assert.equal(run([...inherited, '--permission', 'auto'], extra).data.blocked.code, 'PERMISSION_CHANGED');
  assert.equal(run([...command, '--permission', 'auto'], extra).data.blocked.code, 'PERMISSION_CHANGED');
  assert.equal(fs.readFileSync(extra.FAKE_RUN_LOG, 'utf8').trim().split('\n').length, 1);
  const single = run([...inherited, '--allow-auto'], extra);
  assert.equal(single.status, 0, single.stderr);
  assert.equal(single.data.run.effectivePermissionMode, 'auto');
  assert.equal(run(inherited, extra).data.blocked.code, 'PERMISSION_UNSUPPORTED');
  const saved = JSON.parse(fs.readFileSync(path.join(isolated, 'antigravity-kimi-status.json'), 'utf8'));
  assert.equal(saved.conversations['conv-legacy'].permissionMode, 'yolo');
  assert.equal(Object.values(saved.workspaceDefaults)[0].permissionMode, 'yolo');

  const blocked = run([...command, '--permission', 'yolo'], extra);
  assert.equal(blocked.data.blocked.code, 'PERMISSION_UNSUPPORTED');
  const allowed = run([...command, '--permission', 'yolo', '--allow-auto'], extra);
  assert.equal(allowed.status, 0, JSON.stringify(allowed.data));
  assert.equal(allowed.data.run.permissionMode, 'yolo');
  assert.equal(allowed.data.run.effectivePermissionMode, 'auto');
  assert.equal(allowed.data.run.permissionDowngraded, true);

  const rebound = run(['bind', '--conv-id', 'conv-rebind', workspace, '--model', SUPPORTED], extra);
  assert.equal(rebound.data.binding.permissionMode, 'yolo');
  assert.match(rebound.data.warnings.join(''), /派活会被拦截/);
  const confirmed = run(['bind', '--conv-id', 'conv-rebind', workspace, '--model', SUPPORTED, '--permission', 'auto'], extra);
  assert.equal(confirmed.data.binding.permissionMode, 'auto');
  assert.equal(run([...command, '--conv-id', 'conv-rebind'], extra).status, 0);
});

test('支持权限参数的 CLI 保留显式 yolo', () => {
  const isolated = path.join(temp, 'supported-permission-state'); fs.mkdirSync(isolated);
  const log = fixtureLog('yolo-supported.log');
  const result = run(['run', workspace, '--model', SUPPORTED, '--permission', 'yolo', '--prompt', '权限测试'], { KIMI_COLLABORATOR_STATE_HOME: isolated, FAKE_RUN_LOG: log });
  assert.equal(result.status, 0, JSON.stringify(result.data));
  assert.equal(result.data.run.effectivePermissionMode, 'yolo');
  assert.ok(JSON.parse(fs.readFileSync(log, 'utf8').trim()).argv.includes('--yolo'));
});

test('任务期间重新绑定后，旧任务完成不会改回旧模型和会话', () => {
  const extra = { KIMI_COLLABORATOR_STATE_HOME: fixtureLog('rebind') };
  const bind = ['bind', workspace, '--conv-id', 'switch', '--model'];
  assert.equal(run([...bind, SUPPORTED], extra).status, 0);
  const task = run(['run', workspace, '--conv-id', 'switch', '--prompt', '切换测试'], {
    ...extra, FAKE_REBIND: JSON.stringify([runner, ...bind, UNSUPPORTED]),
  });
  assert.equal(task.status, 0, task.stderr);
  const latest = run(['status', workspace, '--conv-id', 'switch'], extra).data;
  assert.equal(latest.binding.model, UNSUPPORTED);
  assert.equal(latest.binding.sessionId, null);
  assert.equal(latest.workspaceDefault.model, UNSUPPORTED);
  assert.equal(latest.lastRun.model, SUPPORTED);
});

// Record both status publications. A fast CLI can already be writing logs
// while the last durable status is still "starting", without a PID.
function recordLaunch(dir, snapshot) {
  const hook = path.join(dir, 'capture.cjs');
  fs.writeFileSync(hook, `const fs = require('node:fs');
const rename = fs.renameSync;
fs.renameSync = function (src, dest) {
  const result = rename.call(this, src, dest);
  if (dest === process.env.CAPTURE_STATUS) {
    const data = fs.readFileSync(dest);
    const phase = JSON.parse(data).activeRun?.status;
    if (phase === 'starting' || phase === 'running') {
      const name = process.env.CAPTURE_FILE + (phase === 'starting' ? '.starting' : '');
      if (!fs.existsSync(name)) fs.writeFileSync(name, data);
    }
  }
  return result;
};`);
  return { NODE_OPTIONS: '--require=' + JSON.stringify(hook),
    CAPTURE_STATUS: path.join(dir, 'antigravity-kimi-status.json'), CAPTURE_FILE: snapshot };
}

test('监督结束后按日志恢复新会话，下一次派活续聊且不覆盖新绑定', () => {
  const dir = path.join(temp, 'recover-session');
  fs.mkdirSync(dir);
  const file = path.join(dir, 'antigravity-kimi-status.json');
  const snapshot = fixtureLog(path.basename(dir) + '-running.json');
  const sessions = path.join(dir, 'sessions.json');
  fs.writeFileSync(sessions, JSON.stringify([{ id: 'session_fake', workDir: workspace }]));
  const extra = { KIMI_COLLABORATOR_STATE_HOME: dir, FAKE_SESSIONS: sessions };
  const agent = path.join(home, 'sessions', 'recovery', 'session_fake', 'agents', 'main');
  fs.mkdirSync(agent, { recursive: true });
  fs.writeFileSync(path.join(agent, 'wire.jsonl'), JSON.stringify({ type: 'profile.bind', modelAlias: SUPPORTED }) + '\n');
  const scope = [workspace, '--conv-id', 'recover'];
  const bind = ['bind', ...scope, '--model', SUPPORTED];
  const status = () => run(['status', ...scope], extra).data;
  assert.equal(run(bind, extra).status, 0);
  const first = run(['run', ...scope, '--prompt', '新开任务'], { ...extra, ...recordLaunch(dir, snapshot) });
  assert.equal(first.status, 0, first.stderr);

  // 保留真实任务日志，重放监督进程退出前的状态；不依赖信号及后台进程的退出时序。
  const replay = () => fs.copyFileSync(snapshot, file);
  fs.copyFileSync(snapshot + '.starting', file);
  const early = status();
  assert.equal(early.lastRun.status, 'done');
  assert.equal(early.binding.sessionId, 'session_fake');
  fs.copyFileSync(snapshot + '.starting', file);
  const switched = run(bind, extra).data.binding;
  assert.equal(switched.sessionId, null);
  assert.deepEqual(status().binding, switched);
  replay();
  const recovered = status();
  assert.deepEqual(recovered.reconciled, [first.data.run.runId]);
  assert.equal(recovered.lastRun.status, 'done');
  assert.equal(recovered.lastRun.sessionId, 'session_fake');
  assert.equal(recovered.binding.sessionId, 'session_fake');
  const log = fixtureLog(path.basename(dir) + '-resume.log');
  const next = run(['run', ...scope, '--prompt', '继续'], { ...extra, FAKE_RUN_LOG: log });
  assert.equal(next.status, 0, next.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(log, 'utf8')).argv.slice(0, 2), ['-S', 'session_fake']);

  // 即使工作区、模型完全一样，用户重新选了「新开会话」也不能恢复旧会话。
  replay();
  const rebound = run(bind, extra).data.binding;
  assert.equal(rebound.sessionId, null);
  assert.deepEqual(status().binding, rebound);
  replay();
  assert.equal(run(['bind', '--conv-id', 'recover', '--clear'], extra).status, 0);
  assert.equal(status().binding, null);

  const legacy = JSON.parse(fs.readFileSync(snapshot, 'utf8'));
  delete legacy.runs[first.data.run.runId].bindingRevision;
  fs.writeFileSync(file, JSON.stringify(legacy));
  assert.equal(status().binding.sessionId, null);
});

test('命令行 status 和 stop 尊重明确指定的对话 ID', () => {
  const isolated = path.join(temp, 'scoped');
  fs.mkdirSync(isolated);
  const extra = { KIMI_COLLABORATOR_STATE_HOME: isolated };
  const file = path.join(isolated, 'antigravity-kimi-status.json');
  const make = (runId, convId, finishedAt) => ({
    runId, convId, workspace, finishedAt, status: finishedAt ? 'done' : 'starting',
    supervisorPid: process.pid, startedAt: Date.now(),
  });
  const runs = { liveB: make('liveB', 'conv-b'), doneA: make('doneA', 'conv-a', 10), doneB: make('doneB', 'conv-b', 20) };
  fs.writeFileSync(file, JSON.stringify({ runs, lastRun: runs.doneB }));
  const status = run(['status', workspace, '--conv-id', 'a'], extra).data;
  assert.deepEqual(status.active, []);
  assert.equal(status.lastRun.runId, 'doneA');
  const stop = run(['stop', workspace, '--conv-id', 'a', '--run-id', 'liveB'], extra).data;
  assert.deepEqual(stop.stopped, []);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).runs.liveB.stopRequested, undefined);
});

test('配置文件不可用时仍能解除已有绑定', () => {
  const extra = { KIMI_COLLABORATOR_STATE_HOME: path.join(temp, 'clear') };
  assert.equal(run(['bind', workspace, '--conv-id', 'clear', '--model', SUPPORTED], extra).status, 0);
  const clear = run(['bind', '--clear', '--conv-id', 'clear'], { ...extra, KIMI_CODE_HOME: path.join(temp, 'missing') });
  assert.equal(clear.status, 0, JSON.stringify(clear.data));
  assert.equal(clear.data.cleared, true);
});

test('子命令 --help 不执行停止操作', () => {
  const isolated = path.join(temp, 'help-only');
  fs.mkdirSync(isolated);
  const file = path.join(isolated, 'antigravity-kimi-status.json');
  const snapshot = JSON.stringify({ runs: { launch: {
    runId: 'launch', workspace, status: 'starting', startedAt: Date.now(), supervisorPid: process.pid,
  } } });
  fs.writeFileSync(file, snapshot);
  const result = spawnSync(process.execPath, [runner, 'stop', '--help'], { env: { ...env, KIMI_COLLABORATOR_STATE_HOME: isolated }, encoding: 'utf8' });
  assert.equal(fs.readFileSync(file, 'utf8'), snapshot);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /用法/);
});

test('最后一次进度写入不会把任务结束状态覆盖为生成回复', () => {
  const result = run(['run', workspace, '--model', UNSUPPORTED, '--prompt', '测试最终状态']);
  assert.equal(result.status, 0);
  const saved = readState().runs[result.data.run.runId];
  assert.equal(saved.step, '已完成');
  assert.equal(saved.elapsedS, saved.durationS);
});

test('锁内发现工作区已被占用时不会提前改写思考档位', () => {
  const isolated = path.join(temp, 'occupied');
  fs.mkdirSync(isolated);
  const rival = { runId: 'rival', workspace, status: 'starting', startedAt: Date.now(), supervisorPid: process.pid };
  fs.writeFileSync(path.join(isolated, 'antigravity-kimi-status.json'), JSON.stringify({ runs: { rival } }));
  const before = fs.readFileSync(configPath, 'utf8');
  const result = run(['run', workspace, '--model', SUPPORTED, '--effort', 'low', '--prompt', '并发测试'], { KIMI_COLLABORATOR_STATE_HOME: isolated });
  assert.equal(result.data.blocked.code, 'CONCURRENT_KIMI');
  assert.equal(fs.readFileSync(configPath, 'utf8'), before);
});

test('在启动阶段确认停止后不再派活', async () => {
  const isolated = path.join(temp, 'stop-starting');
  fs.mkdirSync(isolated);
  const hook = path.join(isolated, 'gate.cjs');
  fs.writeFileSync(hook, `const fs = require('fs');
const cp = require('child_process');
const open = fs.openSync;
let called = false;
fs.openSync = function(file, ...args) {
  if (!called && String(file).endsWith('.stream.jsonl')) {
    called = true;
    const state = JSON.parse(fs.readFileSync(process.env.GATE_STATE, 'utf8'));
    const result = cp.spawnSync(process.execPath, [process.env.GATE_RUNNER, 'stop', '--run-id', state.activeRun.runId], { env: { ...process.env, NODE_OPTIONS: '' }, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr);
  }
  return open.call(this, file, ...args);
};
`);
  const extra = { KIMI_COLLABORATOR_STATE_HOME: isolated, FAKE_RUN_LOG: fixtureLog(path.basename(isolated) + '-launch.log'), NODE_OPTIONS: `--require=${hook}`, GATE_RUNNER: runner, GATE_STATE: path.join(isolated, 'antigravity-kimi-status.json') };
  const result = run(['run', workspace, '--model', SUPPORTED, '--effort', 'low', '--prompt', '测试启动时停止'], extra);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(fs.existsSync(extra.FAKE_RUN_LOG), false);
  assert.equal(JSON.parse(fs.readFileSync(extra.GATE_STATE, 'utf8')).lastRun.status, 'stopped');
});

test('stop 必须指定明确范围，非法输入在任何状态写入前拒绝', () => {
  const isolated = path.join(temp, 'stop-usage');
  fs.mkdirSync(isolated);
  const file = path.join(isolated, 'antigravity-kimi-status.json');
  const original = JSON.stringify({ runs: { pending: { runId: 'pending', status: 'starting', startedAt: Date.now(), workspace } } });
  fs.writeFileSync(file, original);
  const extra = { KIMI_COLLABORATOR_STATE_HOME: isolated };
  for (const args of [[], ['--conv-id', ''], ['--run-id', '  '], ['--workspace', ''], ['--all', '--run-id', 'pending'], [workspace, '--workspace', workspace], ['--model', SUPPORTED]]) {
    const result = run(['stop', ...args], extra);
    assert.equal(result.status, 2, JSON.stringify(args));
    assert.equal(fs.readFileSync(file, 'utf8'), original, JSON.stringify(args));
  }
  assert.equal(run(['stop', '--all'], extra).status, 0);
});

test('不受支持的版本或禁用思考时明确拦截，普通模型不继承外部档位', () => {
  const isolated = path.join(temp, 'isolation-old');
  const log = fixtureLog('isolation-old.log');
  const extra = { KIMI_COLLABORATOR_STATE_HOME: isolated, FAKE_RUN_LOG: log };
  const old = run(['run', workspace, '--model', SUPPORTED, '--effort', 'low', '--prompt', '旧版'], { ...extra, FAKE_VERSION: '2.8.9' });
  assert.equal(old.data.blocked.code, 'EFFORT_ISOLATION_UNSUPPORTED');
  assert.equal(fs.existsSync(log), false);
  const plain = run(['run', workspace, '--model', UNSUPPORTED, '--prompt', '普通模型'], { ...extra, KIMI_MODEL_THINKING_EFFORT: 'max' });
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(JSON.parse(fs.readFileSync(log, 'utf8').trim()).effort, null);
  for (const [name, replacement] of [['disabled', 'enabled = false'], ['off', 'effort = "off"']]) {
    const dir = path.join(temp, `config-${name}`);
    fs.mkdirSync(dir);
    const altered = name === 'disabled' ? CONFIG.replace('enabled = true', replacement) : CONFIG.replace('effort = "high"', replacement);
    fs.writeFileSync(path.join(dir, 'config.toml'), altered);
    const result = run(['run', workspace, '--model', SUPPORTED, '--effort', 'low', '--prompt', '测试'], { ...extra, KIMI_CODE_HOME: dir, KIMI_COLLABORATOR_STATE_HOME: path.join(dir, 'state') });
    assert.equal(result.data.blocked.code, 'EFFORT_ISOLATION_UNSUPPORTED', name);
  }
});

test('不同项目并行使用各自档位，真实配置保持原样', async () => {
  const isolated = path.join(temp, 'parallel');
  const other = path.join(isolated, 'other');
  const log = fixtureLog(path.basename(isolated) + '-launch.log');
  fs.mkdirSync(other, { recursive: true });
  const extra = { ...env, KIMI_COLLABORATOR_STATE_HOME: isolated, FAKE_RUN_LOG: log, FAKE_DELAY_MS: '500' };
  const start = (ws, effort) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [runner, 'run', ws, '--model', SUPPORTED, '--effort', effort, '--prompt', '并发'], { env: extra });
    let stdout = '', stderr = '';
    child.stdout.on('data', (x) => stdout += x); child.stderr.on('data', (x) => stderr += x);
    child.on('error', reject); child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  const results = await Promise.all([start(workspace, 'low'), start(other, 'max')]);
  for (const result of results) assert.equal(result.code, 0, result.stderr);
  const records = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(records.map((x) => x.effort).sort(), ['low', 'max']);
  assert.ok(records.every((x) => x.config === CONFIG));
  assert.equal(fs.readFileSync(configPath, 'utf8'), CONFIG);
});

test('跨模型续聊确认仅匹配指定绑定，成功派活后一次失效，被拦截时保留', () => {
  const isolated = path.join(temp, 'resume-approval');
  const sessionDir = path.join(home, 'sessions', 'fixture', 'session_resume');
  fs.mkdirSync(path.join(sessionDir, 'agents/main'), { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'agents/main/wire.jsonl'), JSON.stringify({ type: 'turn.ended', replyModel: { model: 'k3', provider: 'kimi' } }) + '\n');
  const sessionsFile = path.join(isolated, 'sessions.json');
  fs.mkdirSync(isolated);
  fs.writeFileSync(sessionsFile, JSON.stringify([{ id: 'session_resume', workDir: workspace, sessionDir }]));
  const log = fixtureLog(path.basename(isolated) + '-launch.log');
  const extra = { KIMI_COLLABORATOR_STATE_HOME: isolated, FAKE_SESSIONS: sessionsFile, FAKE_RUN_LOG: log };
  const bindArgs = ['bind', workspace, '--conv-id', 'approval', '--model', UNSUPPORTED, '--session', 'session_resume', '--force-resume'];
  const bound = run(bindArgs, extra);
  assert.equal(bound.status, 0, bound.stderr);
  assert.equal(bound.data.binding.forceResumeApproval.sessionId, 'session_resume');
  const stopped = run(['run', workspace, '--conv-id', 'approval', '--model', UNSUPPORTED, '--prompt', ''], extra);
  assert.equal(stopped.status, 2);
  const first = run(['run', workspace, '--conv-id', 'approval', '--force-resume', '--prompt', '使用授权'], extra);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n')[0]).argv.includes('-S'), true);
  const second = run(['run', workspace, '--conv-id', 'approval', '--model', UNSUPPORTED, '--session', 'session_resume', '--prompt', '不能复用'], extra);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n')[1]).argv.includes('-S'), false);
  assert.equal(run(bindArgs, extra).status, 0);
  assert.equal(run(['bind', workspace, '--conv-id', 'approval', '--model', UNSUPPORTED], extra).status, 0);
  const rebound = run(['run', workspace, '--conv-id', 'approval', '--session', 'session_resume', '--prompt', '重新绑定'], extra);
  assert.equal(rebound.status, 0, rebound.stderr);
  assert.equal(JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n')[2]).argv.includes('-S'), false);
  assert.equal(run(bindArgs, extra).status, 0);
  assert.equal(run(['bind', '--clear', '--conv-id', 'approval'], extra).status, 0);
  const cleared = run(['run', workspace, '--conv-id', 'approval', '--model', UNSUPPORTED, '--session', 'session_resume', '--prompt', '解除绑定'], extra);
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.equal(JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n')[3]).argv.includes('-S'), false);
});

test('一次性续聊授权并发争用时只能启动一次，改绑发生在启动前则拒绝旧授权', async () => {
  const isolated = path.join(temp, 'resume-race');
  fs.mkdirSync(isolated);
  const sessionDir = path.join(home, 'sessions', 'fixture', 'session_race');
  fs.mkdirSync(path.join(sessionDir, 'agents/main'), { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'agents/main/wire.jsonl'), JSON.stringify({ type: 'turn.ended', replyModel: { model: 'k3', provider: 'kimi' } }) + '\n');
  const sessionsFile = path.join(isolated, 'sessions.json');
  fs.writeFileSync(sessionsFile, JSON.stringify([{ id: 'session_race', workDir: workspace, sessionDir }]));
  const log = fixtureLog(path.basename(isolated) + '-launch.log');
  const extra = { KIMI_COLLABORATOR_STATE_HOME: isolated, FAKE_SESSIONS: sessionsFile, FAKE_RUN_LOG: log, FAKE_DELAY_MS: '500' };
  const bindArgs = ['bind', workspace, '--conv-id', 'race', '--model', UNSUPPORTED, '--session', 'session_race', '--force-resume'];
  assert.equal(run(bindArgs, extra).status, 0);
  const args = ['run', workspace, '--conv-id', 'race', '--allow-concurrent', '--prompt', '并发续聊'];
  const start = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [runner, ...args], { env: { ...env, ...extra } });
    let stdout = ''; child.stdout.on('data', (x) => stdout += x);
    child.on('error', reject); child.on('close', (code) => resolve({ code, data: JSON.parse(stdout) }));
  });
  const results = await Promise.all([start(), start()]);
  assert.ok(results.every((x) => x.code === 0 || x.data.blocked?.code === 'RESUME_APPROVAL_CHANGED'));
  const launches = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(launches.filter((x) => x.argv.includes('-S')).length, 1);
  assert.equal(run(bindArgs, extra).status, 0);
  const hook = path.join(isolated, 'rebind.cjs');
  fs.writeFileSync(hook, `const fs = require('fs'); const cp = require('child_process'); const open = fs.openSync; let called = false;\nfs.openSync = function(file, ...args) { if (!called && String(file).endsWith('.stream.jsonl')) { called = true; const result = cp.spawnSync(process.execPath, JSON.parse(process.env.GATE_REBIND), {env: {...process.env, NODE_OPTIONS: ''}, encoding: 'utf8'}); if (result.status !== 0) throw new Error(result.stderr); } return open.call(this, file, ...args); };\n`);
  const before = fs.readFileSync(log, 'utf8');
  const raced = run(args, { ...extra, NODE_OPTIONS: `--require=${hook}`, GATE_REBIND: JSON.stringify([runner, 'bind', '--clear', '--conv-id', 'race']) });
  assert.equal(raced.data.blocked.code, 'RESUME_APPROVAL_CHANGED');
  assert.equal(fs.readFileSync(log, 'utf8'), before);
});

test('有档位的续聊验证历史状态，off 拦截，default 使用会话原设置', () => {
  const isolated = path.join(temp, 'session-effort');
  fs.mkdirSync(isolated);
  const sessionDir = path.join(home, 'sessions', 'fixture', 'session_effort');
  fs.mkdirSync(path.join(sessionDir, 'agents/main'), { recursive: true });
  const wire = path.join(sessionDir, 'agents/main/wire.jsonl');
  const sessionsFile = path.join(isolated, 'sessions.json');
  fs.writeFileSync(sessionsFile, JSON.stringify([{ id: 'session_effort', workDir: workspace, sessionDir }]));
  const extra = { KIMI_COLLABORATOR_STATE_HOME: isolated, FAKE_SESSIONS: sessionsFile, FAKE_RUN_LOG: fixtureLog(path.basename(isolated) + '-launch.log') };
  const args = ['run', workspace, '--model', SUPPORTED, '--session', 'session_effort', '--effort', 'low', '--prompt', '续聊'];
  fs.writeFileSync(wire, JSON.stringify({ type: 'profile.bind', modelAlias: SUPPORTED, thinkingEffort: 'high' }) + '\n');
  const ok = run(args, extra);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(fs.readFileSync(extra.FAKE_RUN_LOG, 'utf8').trim()).effort, 'low');
  fs.appendFileSync(wire, JSON.stringify({ type: 'profile.bind', modelAlias: SUPPORTED, thinkingEffort: 'off' }) + '\n');
  const off = run(args, extra);
  assert.equal(off.data.blocked.code, 'EFFORT_ISOLATION_UNSUPPORTED');
  const defaultArgs = args.map((x) => x === 'low' ? 'default' : x);
  const defaultRun = run(defaultArgs, { ...extra, KIMI_MODEL_THINKING_EFFORT: 'max' });
  assert.equal(defaultRun.status, 0, defaultRun.stderr);
  const launches = fs.readFileSync(extra.FAKE_RUN_LOG, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(launches[1].effort, null);
});

test('按对话与工作区停止时不包括未归属对话的手动任务', () => {
  const isolated = path.join(temp, 'stop-conversation-manual');
  fs.mkdirSync(isolated);
  const file = path.join(isolated, 'antigravity-kimi-status.json');
  const manual = { runId: 'manual', status: 'starting', startedAt: Date.now(), workspace, supervisorPid: process.pid };
  fs.writeFileSync(file, JSON.stringify({ runs: { manual } }));
  const result = run(['stop', workspace, '--conv-id', 'a'], { KIMI_COLLABORATOR_STATE_HOME: isolated });
  assert.equal(result.status, 0);
  assert.deepEqual(result.data.stopped, []);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).runs.manual.stopRequested, undefined);
});

test('旧记忆在关闭思考后自动回退，显式设置被拦截，default 可清除记忆', () => {
  const isolated = path.join(temp, 'legacy-effort');
  const customHome = path.join(isolated, 'home');
  fs.mkdirSync(customHome, { recursive: true });
  const customConfig = path.join(customHome, 'config.toml');
  fs.writeFileSync(customConfig, CONFIG);
  const extra = { KIMI_CODE_HOME: customHome, KIMI_COLLABORATOR_STATE_HOME: path.join(isolated, 'state'), FAKE_RUN_LOG: fixtureLog('launch.log', customHome) };
  assert.equal(run(['bind', workspace, '--conv-id', 'legacy-effort', '--model', SUPPORTED, '--effort', 'low'], extra).status, 0);
  fs.writeFileSync(customConfig, CONFIG.replace('enabled = true', 'enabled = false'));
  const blockedBind = run(['bind', workspace, '--conv-id', 'legacy-effort', '--model', SUPPORTED, '--effort', 'low'], extra);
  assert.equal(blockedBind.data.blocked.code, 'EFFORT_ISOLATION_UNSUPPORTED');
  const blockedRun = run(['run', workspace, '--conv-id', 'legacy-effort', '--effort', 'low', '--prompt', '明确'], extra);
  assert.equal(blockedRun.data.blocked.code, 'EFFORT_ISOLATION_UNSUPPORTED');
  const inherited = run(['run', workspace, '--conv-id', 'legacy-effort', '--prompt', '沿用'], { ...extra, KIMI_MODEL_THINKING_EFFORT: 'max' });
  assert.equal(inherited.status, 0, inherited.stderr);
  assert.ok(inherited.data.run.warnings.some((warning) => warning.includes('已忽略继承的档位')));
  assert.equal(JSON.parse(fs.readFileSync(extra.FAKE_RUN_LOG, 'utf8').trim()).effort, null);
  const defaultBind = run(['bind', workspace, '--conv-id', 'legacy-effort', '--model', SUPPORTED, '--effort', 'default'], extra);
  assert.equal(defaultBind.status, 0, defaultBind.stderr);
  assert.equal(defaultBind.data.effort, null);
  assert.equal('effort' in defaultBind.data.binding, false);
});

test('新开会话启动会使旧续聊确认失效，不影响之后新绑定', () => {
  const isolated = path.join(temp, 'resume-new-session');
  fs.mkdirSync(isolated);
  const sessionDir = path.join(home, 'sessions', 'fixture', 'session_new_target');
  fs.mkdirSync(path.join(sessionDir, 'agents/main'), { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'agents/main/wire.jsonl'), JSON.stringify({ type: 'turn.ended', replyModel: { model: 'k3', provider: 'kimi' } }) + '\n');
  const sessionsFile = path.join(isolated, 'sessions.json');
  fs.writeFileSync(sessionsFile, JSON.stringify([{ id: 'session_new_target', workDir: workspace, sessionDir }]));
  const extra = { KIMI_COLLABORATOR_STATE_HOME: isolated, FAKE_SESSIONS: sessionsFile, FAKE_RUN_LOG: fixtureLog(path.basename(isolated) + '-launch.log') };
  const bindArgs = ['bind', workspace, '--conv-id', 'new-target', '--model', UNSUPPORTED, '--session', 'session_new_target', '--force-resume'];
  assert.equal(run(bindArgs, extra).status, 0);
  const fresh = run(['run', workspace, '--conv-id', 'new-target', '--new-session', '--prompt', '新会话'], extra);
  assert.equal(fresh.status, 0, fresh.stderr);
  const file = path.join(isolated, 'antigravity-kimi-status.json');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).conversations['conv-new-target'].forceResumeApproval, null);
  const second = run(['run', workspace, '--conv-id', 'new-target', '--session', 'session_new_target', '--prompt', '原会话'], extra);
  assert.equal(second.status, 0, second.stderr);
  const launches = fs.readFileSync(extra.FAKE_RUN_LOG, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(launches.every((item) => !item.argv.includes('-S')));
});

function openAIContext(id) {
  const dir = path.join(temp, id),
    data = path.join(dir, 'home');
  fs.mkdirSync(data, { recursive: true });
  const source = CONFIG.replace('type = "kimi"', 'type = "openai"');
  const cfg = path.join(data, 'config.toml'),
    log = fixtureLog('profiles', data);
  fs.writeFileSync(cfg, source);
  const extra = { KIMI_CODE_HOME: data, KIMI_COLLABORATOR_STATE_HOME: path.join(dir, 'state'), FAKE_PROFILE_LOG: log };
  return {
    data,
    cfg,
    dir,
    source,
    log,
    extra,
    profiles: () => fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse),
  };
}

test('OpenAI 兼容模型使用私有配置，项目并发、普通退出和失败均不影响源文件', async () => {
  const { data, cfg, dir, source, extra, profiles } = openAIContext('project-isolation');
  const other = path.join(dir, 'other');
  fs.mkdirSync(other);
  const bind = run(['bind', workspace, '--conv-id', 'openai', '--model', SUPPORTED, '--effort', 'max'], extra);
  assert.equal(bind.data.effortMode, 'config');
  const launch = (cwd, args) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [runner, 'run', cwd, '--prompt', 'test', ...args], {
        env: { ...env, ...extra, FAKE_DELAY_MS: '300', KIMI_MODEL_THINKING_EFFORT: 'stale' },
      });
      let out = '';
      child.stdout.on('data', (chunk) => (out += chunk));
      child.once('error', reject);
      child.once('close', () => resolve(JSON.parse(out)));
    });
  const outcomes = await Promise.all([
    launch(workspace, ['--conv-id', 'openai']),
    launch(other, ['--model', SUPPORTED, '--effort', 'low']),
  ]);
  for (const result of outcomes) assert.equal(result.run?.status, 'done', JSON.stringify(result));
  const failed = run(['run', workspace, '--model', SUPPORTED, '--effort', 'low', '--prompt', 'fail'], {
    ...extra,
    FAKE_FAILED: '1',
  });
  assert.equal(failed.status, 1);
  const records = profiles();
  assert.deepEqual(records.map((p) => p.profile.match(/\neffort = "(\w+)"/)[1]).sort(), ['low', 'low', 'max']);
  assert.equal(new Set(records.map((p) => p.home)).size, 3);
  for (const p of records) {
    assert.notEqual(p.home, data);
    assert.equal(p.uidOnly, true);
    assert.equal(p.sessions, fs.realpathSync(path.join(data, 'sessions')));
    assert.equal(p.locks, fs.realpathSync(path.join(data, 'locks')));
    assert.equal(p.envEffort, null);
    if (fs.existsSync(p.home)) assert.equal(fs.readFileSync(path.join(p.home, 'config.toml'), 'utf8'), '');
  }
  assert.equal(fs.readFileSync(cfg, 'utf8'), source);
});

test('历史会话沿用相同档位，切换时等待明确选择，未匹配不发送任务', () => {
  const { data, dir, extra, log } = openAIContext('pinned-profile');
  const sessionDir = path.join(data, 'sessions', 'test', 'session_old');
  fs.mkdirSync(path.join(sessionDir, 'agents/main'), { recursive: true });
  fs.mkdirSync(path.join(data, 'locks'));
  const wire = path.join(sessionDir, 'agents/main/wire.jsonl');
  fs.writeFileSync(wire, JSON.stringify({ type: 'profile.bind', modelAlias: SUPPORTED, thinkingEffort: 'high' }) + '\n');
  extra.FAKE_SESSIONS = path.join(dir, 'list');
  fs.writeFileSync(extra.FAKE_SESSIONS, JSON.stringify([{ id: 'session_old', workDir: workspace, sessionDir }]));
  const args = [workspace, '--model', SUPPORTED, '--session', 'session_old', '--conv-id', 'keep-me'];
  const bind = run(['bind', ...args, '--effort', 'high'], extra);
  assert.equal(bind.data.effortMode, 'session');
  const previous = bind.data.binding.revision;
  for (const op of ['bind', 'run']) {
    const bad = run([op, ...args, '--effort', 'low', ...(op === 'run' ? ['--prompt', 'test'] : [])], extra);
    assert.equal(bad.data.blocked.details.sessionConflict, true);
    assert.match(bad.data.blocked.message, /high/);
  }
  assert.equal(fs.existsSync(log), false);
  assert.equal(run(['bind', '--conv-id', 'keep-me'], extra).data.binding.revision, previous);
  const keep = run(['run', ...args, '--effort', 'default', '--prompt', 'test'], extra);
  assert.equal(keep.data.run.effortMode, 'default');
  const fresh = run(['run', ...args, '--effort', 'low', '--new-session', '--prompt', 'test'], extra);
  assert.equal(fresh.data.run.effortMode, 'config');
  assert.equal(fresh.data.run.resumedSession, false);
});

test('CLI 更换后二次检测原生参数，参数通过 -p 校验后不再创建独立配置', () => {
  const { data, dir, extra, profiles } = openAIContext('flag-discovery');
  const upgraded = path.join(dir, 'kimi');
  const old = fs.readFileSync(env.KIMI_BIN, 'utf8');
  fs.writeFileSync(upgraded, old, { mode: 0o755 });
  extra.KIMI_BIN = upgraded;
  const args = ['run', workspace, '--model', SUPPORTED, '--effort', 'low', '--prompt', 'test'];
  assert.equal(run(args, extra).data.run.effortMode, 'config');
  const advertised = old.replace('--yolo --auto', '--effort <level> --auto');
  fs.writeFileSync(
    upgraded,
    advertised.replace(
      'const args = process.argv.slice(2);',
      "const args = process.argv.slice(2); if(args.includes('--effort')) {process.stderr.write('Cannot combine --prompt with --effort');process.exit(1)}"
    )
  );
  assert.equal(run(args, extra).data.run.effortMode, 'config');
  fs.writeFileSync(upgraded, advertised);
  assert.equal(run(args, extra).data.run.effortMode, 'flag');
  const last = profiles().at(-1);
  assert.equal(last.home, data);
  assert.equal(last.args[last.args.indexOf('--effort') + 1], 'low');
});

test('OpenAI 独立配置模式保留 AGENTS.md、rules、device_id、region 并把 logs 落回真实 home', () => {
  const { data, dir, extra } = openAIContext('config-home-links');
  fs.writeFileSync(path.join(data, 'AGENTS.md'), 'team rules');
  fs.mkdirSync(path.join(data, 'rules'));
  fs.writeFileSync(path.join(data, 'rules', 'base.md'), 'rule body');
  fs.writeFileSync(path.join(data, 'device_id'), 'dev-123');
  fs.writeFileSync(path.join(data, 'region'), 'cn');
  const bin = path.join(dir, 'kimi');
  const check = String.raw`
if (args.includes('test/model') || args.includes('kimi-code/k3')) {
  const root = process.env.KIMI_CODE_HOME;
  const assert = require('node:assert/strict');
  assert.equal(fs.readFileSync(root + '/AGENTS.md', 'utf8'), 'team rules');
  assert.equal(fs.readFileSync(root + '/rules/base.md', 'utf8'), 'rule body');
  assert.equal(fs.readFileSync(root + '/device_id', 'utf8'), 'dev-123');
  assert.equal(fs.readFileSync(root + '/region', 'utf8'), 'cn');
  fs.mkdirSync(root + '/logs', { recursive: true });
  fs.writeFileSync(root + '/logs/config-mode.log', 'written');
  console.log(JSON.stringify({ role: 'meta', type: 'session.resume_hint', session_id: 'session_links' }));
  return;
}
`;
  const script = fs.readFileSync(env.KIMI_BIN, 'utf8').replace('const args = process.argv.slice(2);', (m) => m + check);
  fs.writeFileSync(bin, script, { mode: 0o755 });
  extra.KIMI_BIN = bin;
  const result = run(['run', workspace, '--model', SUPPORTED, '--effort', 'low', '--prompt', 'links'], extra);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.data.run.effortMode, 'config');
  assert.equal(fs.readFileSync(path.join(data, 'logs', 'config-mode.log'), 'utf8'), 'written');
});

test('OpenAI 线路实测新会话和续聊分别能否换档，复用缓存并在 CLI 更新时重新检测', () => {
  const { data, dir, extra, profiles } = openAIContext('openai-probe');
  const bin = path.join(dir, 'kimi');
  const original = fs.readFileSync(env.KIMI_BIN, 'utf8').replace('--yolo --auto', '--prompt --output-format');
  const injected = String.raw`
if (args.includes('test/model')) {
  const cfg = fs.readFileSync(process.env.KIMI_CODE_HOME + '/config.toml', 'utf8');
  const endpoint = cfg.match(/base_url = "(http:\/\/127\.0\.0\.1:\d+\/v1)"/)?.[1];
  if (!endpoint || process.env.FAKE_PROFILE_LOG || process.env.FAKE_CONFIG || !cfg.includes('api_key = "unused"')) process.exit(2);
  fs.appendFileSync(__filename + '.calls', args.includes('-S') ? 'R' : 'N');
  const level = EFFORT_EXPRESSION;
  fetch(endpoint + '/chat/completions', {
    method: 'POST', body: JSON.stringify({ model: 'o3-mini', reasoning_effort: level }),
  }).then(async res => {
    const body = await res.text();
    if (body.includes('[DONE]')) console.log(JSON.stringify({ type: 'session.resume_hint', session_id: 'session_probe' }));
  });
  return;
}
`;
  function install(expression) {
    const script = original.replace(
      'const args = process.argv.slice(2);',
      (match) => match + injected.replace('EFFORT_EXPRESSION', expression)
    );
    fs.writeFileSync(bin, script, { mode: 0o755 });
  }
  extra.KIMI_BIN = bin;
  const args = ['run', workspace, '--model', SUPPORTED, '--effort', 'low', '--prompt', 'test'];
  const calls = () => fs.readFileSync(bin + '.calls', 'utf8');
  const capabilities = () =>
    JSON.parse(fs.readFileSync(path.join(extra.KIMI_COLLABORATOR_STATE_HOME, 'antigravity-kimi-status.json'), 'utf8'))
      .cliCapabilities.openAIEffort;
  install("'high'");
  assert.equal(run(args, extra).data.run.effortMode, 'config');
  assert.deepEqual(capabilities(), { fresh: false, resume: false });
  assert.equal(run(args, extra).data.run.effortMode, 'config');
  assert.equal(calls(), 'N');
  install("args.includes('-S') ? 'low' : process.env.KIMI_MODEL_THINKING_EFFORT");
  assert.equal(run(args, extra).data.run.effortMode, 'env');
  assert.deepEqual(capabilities(), { fresh: true, resume: false });
  assert.equal(profiles().at(-1).home, data);
  assert.equal(profiles().at(-1).envEffort, 'low');
  install('process.env.KIMI_MODEL_THINKING_EFFORT');
  assert.equal(run(args, extra).data.run.effortMode, 'env');
  assert.deepEqual(capabilities(), { fresh: true, resume: true });
  assert.equal(calls(), 'NNRNR');
});

test('异常退出后只回收已结束任务的独立配置，保留仍在运行的任务和被替换的文件', () => {
  const { cfg, dir, source, extra } = openAIContext('orphan-config');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'trash'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const withoutTrash = { ...extra, PATH: `${bin}:${process.env.PATH}` };
  const script = `
    import { parseKimiConfig } from '${new URL('../skills/kimi/scripts/kimi-lib.mjs', import.meta.url)}';
    import { createTaskHome } from '${new URL('../skills/kimi/scripts/effort.mjs', import.meta.url)}';
    const config = parseKimiConfig();
    const make = () => createTaskHome(config, config.models[0], 'low');
    const ended = make(), live = make(), changed = make();
    live.mark(process.ppid);
    console.log(JSON.stringify([ended.dir, live.dir, changed.dir]));
  `;
  const owner = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...env, ...withoutTrash },
    encoding: 'utf8',
  });
  assert.equal(owner.status, 0, owner.stderr);
  const [ended, live, changed] = JSON.parse(owner.stdout).map((dir) => path.join(dir, 'config.toml'));
  fs.renameSync(changed, changed + '.previous');
  fs.writeFileSync(changed, 'replacement');
  assert.notEqual(run(['stop'], withoutTrash).status, 0);
  assert.match(fs.readFileSync(ended, 'utf8'), /effort = "low"/);
  assert.equal(run(['status', workspace], withoutTrash).status, 0);
  assert.equal(fs.existsSync(path.dirname(ended)), false, 'trash 不可用时应直接回收已清理的私有目录');
  if (fs.existsSync(ended)) assert.equal(fs.readFileSync(ended, 'utf8'), '');
  assert.match(fs.readFileSync(live, 'utf8'), /effort = "low"/);
  assert.equal(fs.readFileSync(changed, 'utf8'), 'replacement');
  assert.equal(fs.readFileSync(cfg, 'utf8'), source);
});

test('日志轮换按普通任务日志计数，忽略其他文件、同名目录和链接', () => {
  const dir = path.join(temp, 'prune-logs-types');
  const bin = path.join(dir, 'bin'), logs = path.join(dir, 'antigravity-kimi-logs');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(logs, { recursive: true });
  const calls = path.join(dir, 'trash-candidates');
  fs.writeFileSync(path.join(bin, 'trash'), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$RECORD_TRASH"\n', { mode: 0o755 });
  for (let i = 0; i <= 90; i++) {
    const file = path.join(logs, `run-test-${i}.stderr.log`);
    fs.writeFileSync(file, '');
    const time = new Date(1700000000000 + i * 1000);
    fs.utimesSync(file, time, time);
  }
  const folder = path.join(logs, 'run-original.patches.json');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'notes'), 'keep');
  fs.utimesSync(folder, 1600000000, 1600000000);
  fs.symlinkSync(folder, path.join(logs, 'run-link.stream.jsonl'));
  fs.writeFileSync(path.join(logs, 'notes.md'), 'manual');
  const result = run(['run', workspace, '--conv-id', 'conv-logs-types', '--model', UNSUPPORTED, '--permission', 'auto', '--prompt', '日志'], {
    KIMI_COLLABORATOR_STATE_HOME: dir, RECORD_TRASH: calls, PATH: `${bin}:${process.env.PATH}`,
  });
  assert.equal(result.status, 0, result.stderr);
  const retired = fs.readFileSync(calls, 'utf8').trim().split('\n');
  assert.deepEqual(retired.filter(f => path.dirname(f) === logs), [path.join(logs, 'run-test-0.stderr.log')]);
  for (const f of retired.filter(f => path.dirname(f) !== logs)) {
    assert.equal(path.dirname(f), path.join(dir, '.tmp'));
    assert.match(path.basename(f), /^kimi-run-[\w-]+$/);
  }
});

test('trash 不可用时保留超龄任务日志并提示，不影响本次任务', () => {
  const dir = path.join(temp, 'prune-logs');
  const bin = path.join(dir, 'bin');
  const logs = path.join(dir, 'antigravity-kimi-logs');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(bin, 'trash'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  for (let i = 0; i <= 90; i++) {
    const file = path.join(logs, `run-old-${i}.stream.jsonl`);
    fs.writeFileSync(file, '');
    const time = new Date(1700000000000 + i * 1000);
    fs.utimesSync(file, time, time);
  }
  const result = run(['run', workspace, '--conv-id', 'conv-prune-logs', '--model', UNSUPPORTED, '--permission', 'auto', '--prompt', '清理日志'], {
    KIMI_COLLABORATOR_STATE_HOME: dir,
    PATH: `${bin}:${process.env.PATH}`,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(path.join(logs, 'run-old-0.stream.jsonl')), true);
  assert.match(JSON.stringify(result), /旧日志已移入废纸篓/);
  assert.equal(fs.existsSync(path.join(logs, 'run-old-90.stream.jsonl')), true);
});

test('run Git 摘要包含任务内已提交和未提交的文件，只统计当前工作区', () => {
  const repo = fs.mkdtempSync(path.join(temp, 'git-run-'));
  const project = path.join(repo, 'project');
  fs.mkdirSync(project);
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'outside.txt'), 'outside');
  fs.writeFileSync(path.join(project, 'before.txt'), 'baseline');
  git('add', '.');
  git('commit', '-qm', 'baseline');
  const initialHead = git('rev-parse', 'HEAD');
  // An already-dirty file outside this workspace should not appear in the task.
  fs.appendFileSync(path.join(repo, 'outside.txt'), 'unrelated');
  const nested = run(['run', project, '--conv-id', 'conv-git-nested', '--model', UNSUPPORTED, '--permission', 'yolo', '--prompt', '子目录写入边界'], {
    FAKE_GIT_COMMIT: '1',
  });
  assert.equal(nested.status, 1);
  assert.equal(git('rev-parse', 'HEAD'), initialHead);
  assert.equal(git('diff', '--cached', '--name-only'), '');
  assert.deepEqual(nested.data.run.git.changedFiles, ['committed.txt']);
  assert.doesNotMatch(nested.data.run.git.status, /outside\.txt/);
  const result = run(['run', repo, '--conv-id', 'conv-git-committed', '--model', UNSUPPORTED, '--permission', 'auto', '--prompt', '检查 Git 摘要'], {
    FAKE_GIT_COMMIT: '1', FAKE_GIT_DIRTY: '1',
  });
  assert.equal(result.status, 0, JSON.stringify(result.data));
  assert.notEqual(git('rev-parse', 'HEAD'), initialHead);
  assert.deepEqual(result.data.run.git.changedFiles.sort(), ['committed.txt', 'dirty.txt']);
  assert.match(result.data.run.git.status, /dirty\.txt/);
  assert.doesNotMatch(result.data.run.git.status, /(?:^|\s)committed\.txt/);
});

test('超时后仅原绑定可安全续跑，不重复派活、不切换到同名的新端点', () => {
  const dir = path.join(temp, 'safe-resume');
  const wd = path.join(dir, 'workspace');
  const kh = path.join(dir, 'home');
  const agent = path.join(kh, 'sessions', 'test', 'session_resume_safe', 'agents', 'main');
  for (const folder of [wd,agent]) fs.mkdirSync(folder, { recursive: true });
  const cfg = path.join(kh, 'config.toml');
  fs.writeFileSync(cfg, CONFIG);
  const extra = { KIMI_CODE_HOME: kh, KIMI_COLLABORATOR_STATE_HOME: dir,
    FAKE_SESSIONS: path.join(dir, 'sessions.json'), FAKE_RUN_LOG: fixtureLog('calls', kh) };
  fs.writeFileSync(extra.FAKE_SESSIONS, JSON.stringify([{ id: 'session_resume_safe', workDir: wd }]));
  fs.writeFileSync(path.join(agent, 'wire.jsonl'), JSON.stringify({ type: 'profile.bind', modelAlias: SUPPORTED }));
  const scope = [wd, '--conv-id', 'safe-resume'];
  assert.equal(run(['bind', ...scope, '--model', SUPPORTED, '--session', 'session_resume_safe'], extra).status, 0);
  const timeout = run(['run', ...scope, '--prompt', '原任务', '--timeout', '30', '--idle-timeout', '1'], { ...extra, FAKE_DELAY_MS: '5000' });
  assert.equal(timeout.data.run?.status, 'timeout', timeout.stderr);
  assert.equal(timeout.data.run.timeoutReason, 'idle');
  const args = ['run', ...scope, '--resume-run', timeout.data.run.runId];
  for (const bad of [[...args, '--new-session'], [...args, '--prompt', '改任务'], [...args, '--allow-concurrent'],
    [...args, '--conv-id', 'other'], [...args, '--force-resume']]) {
    assert.equal(run(bad, extra).data.blocked.code, 'CONTINUATION_CHANGED');
  }
  fs.writeFileSync(cfg, CONFIG.replace('example.invalid','other.invalid'));
  assert.equal(run(args, extra).data.blocked.code, 'CONTINUATION_CHANGED');
  assert.equal(run(['run', ...scope, '--prompt','不能串线'], extra).data.blocked.code, 'MODEL_ROUTE_CHANGED');
  fs.writeFileSync(cfg, CONFIG);
  const next = run(args, extra);
  assert.equal(next.status, 0, next.stderr);
  assert.equal(next.data.run.continuedFrom, timeout.data.run.runId);
  assert.equal(next.data.run.resumedSession, true);
  assert.equal(run(args, extra).data.blocked.code, 'CONTINUATION_CHANGED');
  assert.equal(fs.readFileSync(extra.FAKE_RUN_LOG, 'utf8').trim().split('\n').length, 2);
});

test('输出可重置无进展时限，总时限独立；错误时限不派活', () => {
  const dir = path.join(temp, 'timers');
  fs.mkdirSync(dir);
  const fake = path.join(dir, 'test-timing');
  fs.writeFileSync(fake, fs.readFileSync(env.KIMI_BIN, 'utf8').replace('if (process.env.FAKE_DELAY_MS)', [
    'for(let i=0;i<5;i++){',
    ' console.log(JSON.stringify({ role: "tool", content: "tick" }));',
    ' Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,330);',
    '}',
    'if (process.env.FAKE_DELAY_MS)',
  ].join('\n')), { mode: 0o755 });
  const extra = { KIMI_BIN: fake, KIMI_COLLABORATOR_STATE_HOME: dir };
  const args = ['run', dir, '--model', SUPPORTED, '--prompt', '检查计时', '--idle-timeout', '1', '--timeout'];
  for (const bad of ['-1','abc','1.5','Infinity']) assert.equal(run([...args, bad], extra).status, 2);
  const ok = run([...args, '5'], extra);
  assert.equal(ok.data.run?.status, 'done', ok.stderr);
  const short = run([...args, '1'], extra);
  assert.equal(short.data.run?.timeoutReason, 'total', short.stderr);
});

test('手动延时在下一次心跳后保留，旧截止时间不再结束运行中的任务', async () => {
  const lib = await import('../skills/kimi/scripts/kimi-lib.mjs');
  const dir = path.join(temp, 'live-extension');
  fs.mkdirSync(dir);
  const child = spawn(process.execPath, [runner, 'run', dir, '--model', SUPPORTED, '--conv-id', 'extend-live',
    '--timeout', '2', '--idle-timeout','2', '--prompt','延时验证'], {
    env: { ...env, KIMI_COLLABORATOR_STATE_HOME: dir, FAKE_DELAY_MS:'3100' },
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  const finished = new Promise(resolve => child.once('close',resolve));
  const previous = process.env.KIMI_COLLABORATOR_STATE_HOME;
  try {
    process.env.KIMI_COLLABORATOR_STATE_HOME=dir;
    const until = Date.now()+8000;
    let live;
    while (!live?.pid && Date.now()<until) {
      await new Promise(resolve=>setTimeout(resolve,50));
      live=lib.readStatus().activeRun;
    }
    assert.ok(live?.pid);
    lib.updateStatus(s=>lib.extendDeadline(s,'conv-extend-live',dir,live.runId,live.deadlineAt));
    assert.equal(await finished,0,output);
    const result = JSON.parse(output).run;
    assert.equal(result.status,'done');
    assert.equal(result.deadlineAt,live.deadlineAt+900000);
  } finally {
    if (previous === undefined) delete process.env.KIMI_COLLABORATOR_STATE_HOME;
    else process.env.KIMI_COLLABORATOR_STATE_HOME=previous;
  }
});

test('未生成会话时也锁定项目和模型线路，不能用并发、新开或旧表单跳过', () => {
  const dir = path.join(temp, 'bound-target'), second = path.join(dir, 'other');
  fs.mkdirSync(second, { recursive: true });
  const config = path.join(dir, 'config.toml');
  fs.writeFileSync(config, CONFIG);
  const extra = { KIMI_CODE_HOME: dir, KIMI_COLLABORATOR_STATE_HOME: dir, FAKE_RUN_LOG: fixtureLog('called', dir) };
  const scope = ['--conv-id', 'new-target-lock'];
  const bindArgs = ['bind', workspace, ...scope, '--model', SUPPORTED];
  const bind = run([...bindArgs, '--binding-revision', 'none'], extra).data.binding;
  assert.equal(bind.sessionId, null);
  const command = ['run', workspace, ...scope, '--prompt', '不要串项目'];
  const wrong = ['run', second, ...scope, '--prompt', '意外目录', '--allow-concurrent', '--new-session'];
  assert.equal(run(wrong, extra).data.blocked.code, 'BINDING_WORKSPACE_MISMATCH');
  assert.equal(run([...command, '--model', UNSUPPORTED], extra).data.blocked.code, 'BINDING_MODEL_MISMATCH');
  assert.equal(run([...bindArgs, '--binding-revision', 'none'], extra).data.blocked.code, 'BINDING_CHANGED');
  fs.writeFileSync(config, CONFIG.replace('example.invalid', 'other.invalid'));
  for (const args of [command, [...command, '--new-session'], [...bindArgs, '--model-route', bind.route]]) {
    assert.equal(run(args, extra).data.blocked.code, 'MODEL_ROUTE_CHANGED');
  }
  assert.equal(fs.existsSync(extra.FAKE_RUN_LOG), false);
  assert.deepEqual(run(['bind', ...scope], extra).data.binding, bind);
  const rebound = run([...bindArgs, '--binding-revision', bind.revision], extra).data.binding;
  assert.notEqual(rebound.route, bind.route);
  assert.equal(run([...bindArgs, '--binding-revision', bind.revision], extra).data.blocked.code, 'BINDING_CHANGED');
  assert.equal(run(command, extra).status, 0);
});

test('普通任务登记后重查绑定、模型配置与 CLI，变动时不派活且无残留占用', () => {
  const dir = path.join(temp, 'launch-recheck');
  fs.mkdirSync(dir);
  const config = path.join(dir, 'config.toml');
  const hook = path.join(dir, 'gate.cjs');
  const bin = path.join(dir, 'fake-kimi');
  fs.copyFileSync(env.KIMI_BIN, bin);
  const extra = { KIMI_BIN: bin, KIMI_CODE_HOME: dir, KIMI_COLLABORATOR_STATE_HOME: dir, FAKE_RUN_LOG: fixtureLog('called', dir) };
  fs.writeFileSync(hook, `const fs = require('node:fs'), cp = require('node:child_process');
const open = fs.openSync;
let entered = false;
fs.openSync = function(file, ...args) {
  if (!entered && String(file).endsWith('.stream.jsonl')) {
    entered = true;
    if (process.env.CHANGE === 'route') {
      const cfg = process.env.KIMI_CODE_HOME + '/config.toml';
      fs.writeFileSync(cfg, fs.readFileSync(cfg, 'utf8').replace('example.invalid', 'other.invalid'));
    } else if (process.env.CHANGE === 'cli') {
      fs.appendFileSync(process.env.KIMI_BIN, '\\n');
    } else {
      cp.execFileSync(process.execPath, JSON.parse(process.env.CLEAR_ARGS), { env: { ...process.env, NODE_OPTIONS: '' } });
    }
  }
  return open.call(this, file, ...args);
};\n`);
  const scope = ['--conv-id', 'before-start'];
  for (const [change, code] of [['clear','BINDING_CHANGED'], ['route','MODEL_ROUTE_CHANGED'], ['cli','CLI_CHANGED']]) {
    fs.writeFileSync(config, CONFIG);
    const previous = run(['bind', workspace, ...scope, '--model', SUPPORTED], extra).data.binding;
    const result = run(['run', workspace, ...scope, '--prompt', '核对变动', '--effort', 'low'], {
      ...extra, NODE_OPTIONS: '--require=' + JSON.stringify(hook), CHANGE: change, CLEAR_ARGS: JSON.stringify([runner, 'bind', ...scope, '--clear']),
    });
    assert.equal(result.data.blocked?.code, code, result.stderr);
    const st = JSON.parse(fs.readFileSync(path.join(dir, 'antigravity-kimi-status.json')));
    assert.deepEqual(st.conversations['conv-before-start'], change === 'clear' ? undefined : previous);
    assert.deepEqual(st.runs, {});
    assert.equal(st.activeRun, null);
    assert.equal(fs.existsSync(extra.FAKE_RUN_LOG), false);
  }
});

test('绑定期间另一对话更改项目权限，旧默认值不能写回', () => {
  const dir = path.join(temp, 'default-race');
  fs.mkdirSync(dir);
  const extra = { KIMI_COLLABORATOR_STATE_HOME: dir };
  const change = ['bind', workspace, '--model', SUPPORTED, '--conv-id', 'first', '--permission'];
  assert.equal(run([...change, 'auto'], extra).status, 0);
  const hook = path.join(dir, 'gate.cjs');
  fs.writeFileSync(hook, `const fs = require('node:fs'), cp = require('node:child_process');
const open = fs.openSync;
fs.openSync = function(file, ...args) {
  if (String(file).endsWith('antigravity-kimi-status.json.lock')) {
    fs.openSync = open;
    cp.execFileSync(process.execPath, JSON.parse(process.env.SWITCH_DEFAULT), { env: { ...process.env, NODE_OPTIONS: '' } });
  }
  return open.call(this, file, ...args);
};`);
  const result = run(['bind', workspace, '--conv-id', 'second', '--model', SUPPORTED], {
    ...extra, NODE_OPTIONS: '--require=' + JSON.stringify(hook), SWITCH_DEFAULT: JSON.stringify([runner, ...change, 'yolo']),
  });
  assert.equal(result.data.blocked?.code, 'BINDING_CHANGED', JSON.stringify(result.data));
  assert.equal(run(['status', workspace], extra).data.workspaceDefault.permissionMode, 'yolo');
  assert.equal(run(['bind', '--conv-id', 'second'], extra).data.binding, null);
});

test('续聊核验完成后历史被另一客户端更新，拦截启动并保留原绑定', () => {
  const dir = path.join(temp, 'wire-race');
  const sessionDir = path.join(dir, 'sessions/group/session_wire');
  const wire = path.join(sessionDir, 'agents/main/wire.jsonl');
  fs.mkdirSync(path.dirname(wire), { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.toml'), CONFIG);
  fs.writeFileSync(wire, JSON.stringify({ type: 'profile.bind', modelAlias: SUPPORTED }) + '\n');
  const extra = { KIMI_CODE_HOME: dir, KIMI_COLLABORATOR_STATE_HOME: dir, FAKE_SESSIONS: path.join(dir, 'sessions.json'), FAKE_RUN_LOG: fixtureLog('called', dir) };
  fs.writeFileSync(extra.FAKE_SESSIONS, JSON.stringify([{ id: 'session_wire', sessionDir, workDir: workspace }]));
  const scope = ['--conv-id', 'wire'];
  const binding = run(['bind', workspace, ...scope, '--model', SUPPORTED, '--session', 'session_wire'], extra).data.binding;
  assert.equal(binding.sessionId, 'session_wire');
  const hook = path.join(dir, 'gate.cjs');
  fs.writeFileSync(hook, `const fs = require('node:fs'), open = fs.openSync;
fs.openSync = function(file, ...args) {
  if (String(file).endsWith('.stream.jsonl')) fs.appendFileSync(process.env.WIRE, process.env.CHANGE);
  return open.call(this, file, ...args);
};`);
  const result = run(['run', workspace, ...scope, '--prompt', '检查历史'], {
    ...extra, NODE_OPTIONS: '--require=' + JSON.stringify(hook), WIRE: wire, CHANGE: JSON.stringify({ type: 'profile.bind', modelAlias: UNSUPPORTED }),
  });
  assert.equal(result.data.blocked?.code, 'SESSION_CHANGED', JSON.stringify(result.data));
  assert.equal(fs.existsSync(extra.FAKE_RUN_LOG), false);
  assert.deepEqual(run(['bind', ...scope], extra).data.binding, binding);
});

test('升级安装与派活共用状态锁，下载、升级退出或失败后不误拦', () => {
  const dir = path.join(temp, 'upgrade-exclusion');
  fs.mkdirSync(dir);
  const extra = { KIMI_COLLABORATOR_STATE_HOME: dir, FAKE_RUN_LOG: fixtureLog('upgrade-called') };
  const command = ['run', workspace, '--model', SUPPORTED, '--prompt', '验证安装互斥', '--allow-concurrent'];
  const write = (stage, status = 'running', pid = process.pid) =>
    fs.writeFileSync(path.join(dir, 'antigravity-kimi-update-status.json'), JSON.stringify({ pid, status, stage }));
  write('installing');
  assert.equal(run(command, extra).data.blocked.code, 'UPDATE_IN_PROGRESS');
  assert.equal(fs.existsSync(extra.FAKE_RUN_LOG), false);
  for (const allowed of [['downloading'], ['failed', 'failed'], ['installing', 'running', 999999]]) {
    write(...allowed);
    const result = run(command, extra);
    assert.equal(result.status, 0, result.stderr);
  }
});

test('重用强制续聊授权只接受最新绑定的原始确认，不重签、不跨线路、不复活', () => {
  const dir = path.join(temp, 'approval-sync');
  const sessionDir = path.join(dir, 'sessions/group/session_grant');
  fs.mkdirSync(path.join(sessionDir, 'agents/main'), { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'agents/main/wire.jsonl'), JSON.stringify({ type: 'profile.bind', modelAlias: UNSUPPORTED }));
  const config = path.join(dir, 'config.toml');
  fs.writeFileSync(config, CONFIG);
  const extra = { KIMI_CODE_HOME: dir, KIMI_COLLABORATOR_STATE_HOME: dir, FAKE_SESSIONS: path.join(dir, 'sessions.json') };
  fs.writeFileSync(extra.FAKE_SESSIONS, JSON.stringify([{ id: 'session_grant', sessionDir, workDir: workspace }]));
  const scope = [workspace, '--conv-id', 'grant'];
  const args = ['bind', ...scope, '--model', SUPPORTED, '--session', 'session_grant'];
  const first = run([...args, '--force-resume'], extra).data.binding;
  const grant = first.forceResumeApproval;
  const sync = (binding, id = grant.id) => [...args, '--binding-revision', binding.revision, '--model-route', first.route, '--resume-approval-id', id];
  assert.equal(run(sync(first, 'not-the-id'), extra).data.blocked.code, 'RESUME_APPROVAL_CHANGED');
  assert.equal(run([...args, '--model-route', first.route], extra).data.blocked.code, 'SESSION_MODEL_MISMATCH');
  const second = run(sync(first), extra).data.binding;
  assert.deepEqual(second.forceResumeApproval, grant);
  assert.equal(run(sync(first), extra).data.blocked.code, 'BINDING_CHANGED');
  fs.writeFileSync(config, CONFIG.replace('example.invalid', 'other.invalid'));
  assert.equal(run(sync(second), extra).data.blocked.code, 'MODEL_ROUTE_CHANGED');
  fs.writeFileSync(config, CONFIG);
  const result = run(['run', ...scope, '--prompt', '只用一次'], extra);
  assert.equal(result.data.run.resumedSession, true);
  const after = run(['bind', '--conv-id', 'grant'], extra).data.binding;
  assert.equal(after.forceResumeApproval, null);
  assert.equal(run(sync(second), extra).data.blocked.code, 'BINDING_CHANGED');
  assert.equal(run(sync(after), extra).data.blocked.code, 'RESUME_APPROVAL_CHANGED');
});


test('status 能补采监督退出后落盘的 CLI 错误，但不会把普通工具输出当作失败', () => {
  const dir = path.join(temp, 'recover-stderr');
  fs.mkdirSync(dir);
  const file = path.join(dir, 'antigravity-kimi-status.json');
  const snapshot = fixtureLog(path.basename(dir) + '-running.json');
  const extra = { KIMI_COLLABORATOR_STATE_HOME: dir };
  const scope = [workspace, '--conv-id', 'late-error'];
  assert.equal(run(['bind', ...scope, '--model', SUPPORTED], extra).status, 0);
  const failed = run(['run', ...scope, '--prompt', '错误夹具'], {
    ...extra, ...recordLaunch(dir, snapshot), FAKE_LATE_ERROR: '1',
  });
  assert.equal(failed.data.run.status, 'failed');
  const replay = (change = {}, source = snapshot) => {
    const state = JSON.parse(fs.readFileSync(source, 'utf8'));
    Object.assign(state.runs[failed.data.run.runId], change);
    fs.writeFileSync(file, JSON.stringify(state));
    const result = run(['status', ...scope], extra);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.data.reconciled, [failed.data.run.runId]);
    return result.data.lastRun;
  };
  // 日志来自真实 runner 和临时 CLI；重放监督进程最后一次持久化的运行中状态。
  const early = replay({}, snapshot + '.starting');
  assert.equal(early.status, 'failed');
  assert.equal(early.cliErrorLine, 'error: fixture unavailable');
  const recovered = replay();
  assert.equal(recovered.status, 'failed');
  assert.equal(recovered.cliErrorLine, 'error: fixture unavailable');
  assert.equal(recovered.exitCode, null);
  assert.equal(replay({ stopSignaledAt: Date.now() }).status, 'stopped');
  assert.equal(replay({ timeoutSignaledAt: Date.now() }).status, 'timeout');
  fs.writeFileSync(recovered.logFile, JSON.stringify({ role: 'meta', type: 'session.resume_hint', session_id: 'session_fake' }));
  assert.equal(replay().status, 'done');
  fs.writeFileSync(recovered.logFile, '');
  fs.writeFileSync(recovered.stderrFile, 'normal tool output');
  assert.equal(replay().status, 'orphaned');
  fs.unlinkSync(recovered.stderrFile);
  assert.equal(replay().status, 'orphaned');
});
test('无法读取配置时区分宿主权限与配置语法错误', () => {
  const hook=path.join(temp,'config-permission.cjs');
  fs.writeFileSync(hook,`const fs=require('node:fs');const read=fs.readFileSync;
    fs.readFileSync=function(p,...args){if(String(p).endsWith('/config.toml')) throw Object.assign(Error('denied'),{code:process.env.TEST_DENIAL});return read.call(fs,p,...args)}`);
  for(const code of ['EPERM','EACCES']){
    const result=run(['run',workspace,'--model',SUPPORTED,'-p','test'],{NODE_OPTIONS:'--require='+JSON.stringify(hook),TEST_DENIAL:code});
    assert.equal(result.data.blocked.code,'KIMI_CONFIG_PERMISSION',result.stderr);
    assert.match(result.data.blocked.hint,/沙箱/);
    assert.doesNotMatch(result.data.blocked.hint,/语法错误/);
  }
});

test('重试时必须仍能沿用失败子任务所属会话，禁止静默降级到新会话', () => {
  const isolated = fs.mkdtempSync(path.join(temp, 'retry-'));
  const dir = path.join(isolated, 'sessions/group/session_retry');
  fs.mkdirSync(path.join(dir, 'agents/main'), { recursive: true });
  const wire = path.join(dir, 'agents/main/wire.jsonl');
  const sessions = path.join(isolated, 'sessions.json');
  const writeModel = modelAlias => fs.writeFileSync(wire, JSON.stringify({ type: 'profile.bind', modelAlias }) + '\n');
  writeModel(SUPPORTED);
  fs.writeFileSync(sessions, JSON.stringify([{ id: 'session_retry', workDir: workspace, sessionDir: dir }]));
  fs.writeFileSync(path.join(isolated, 'config.toml'), CONFIG);
  const extra = { KIMI_CODE_HOME: isolated, KIMI_COLLABORATOR_STATE_HOME: isolated, FAKE_SESSIONS: sessions };
  const args = [workspace, '--conv-id', 'conv-retry'];
  const binding = run(['bind', ...args, '--model', SUPPORTED, '--session', 'session_retry', '--execution', 'swarm'], extra).data.binding;
  assert.equal(binding.sessionId, 'session_retry');
  const statusFile = path.join(isolated, 'antigravity-kimi-status.json');
  const saved = JSON.parse(fs.readFileSync(statusFile));
  const runId = 'run-canceled';
  const source = { ...binding, runId, status: 'failed', startedAt: 100, finishedAt: 200 };
  saved.runs[runId] = source;
  fs.writeFileSync(statusFile, JSON.stringify(saved));
  const team = path.join(isolated, 'antigravity-teams', runId);
  fs.mkdirSync(team, { recursive: true });
  fs.writeFileSync(path.join(team, 'team.json'), JSON.stringify({ ...source,
    missions: [], interactions: [],
    tasks: [{ kind: 'subagent', id: 'agent-1', status: 'ended', outcome: 'killed' }] }));
  writeModel(UNSUPPORTED);
  const result = run(['run', ...args, '--run-id', runId, '--retry-task', 'agent-1', '-p', 'retry'], extra);
  assert.equal(result.data.blocked?.code, 'CONTINUATION_CHANGED');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(statusFile)).runs), [runId]);
});
