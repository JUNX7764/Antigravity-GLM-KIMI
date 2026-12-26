import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { settings, recommendation, Usage, instructions, finalItems } from '../skills/kimi/scripts/collaboration.mjs';
import {
  readStreamLog,
  setConversation,
  syncRunBinding,
  emptyStatus,
  pruneRuns,
} from '../skills/kimi/scripts/kimi-lib.mjs';
import { settled, missionsOf, inspectBase } from '../skills/kimi/scripts/tower-workspace.mjs';

test('主控最终回复已实时送达时，补读历史只恢复工具，早期进度不能覆盖结论', () => {
  const message = (text) => ({ type: 'assistant_message', text, status: 'ended' });
  const turn = (time, ...items) => ({ started_at: new Date(time).toISOString(), items });
  const tool = { type: 'tool_call', status: 'ended' };
  const final = message('已整合');
  const turns = [
    turn(300, final, message(' '), { ...message('草稿'), status: 'running' }),
    turn(100, tool, message('上一轮')),
    turn(200, tool, message('等待 Worker')),
  ];
  const replay = finalItems(turns, 200);
  assert.deepEqual(replay, [tool, final]);
  assert.deepEqual(replay.filter((item) => item !== final), [tool]);
  assert.deepEqual(finalItems(turns, 400), []);
});

const model = {
  alias: 'test/fast',
  provider: 'test',
  model: 'fast',
  providerType: 'openai',
  baseUrl: 'http://localhost:7000',
  isLocal: true,
};
const config = { models: [model], secondaryModel: { models: { 'test/fast': 'test' } } };
function fixture(t) {
  fs.mkdirSync('.tmp', { recursive: true });
  const dir = fs.mkdtempSync(path.resolve('.tmp/check-team-'));
  t.after(() => {
    if (process.platform === 'darwin') execFileSync('trash', [dir]);
    else if (process.platform === 'linux') {
      // CI may have no desktop trash service. These paths stay under ignored .tmp.
      try {
        execFileSync('trash', [dir], { stdio: 'ignore' });
      } catch {}
    }
  });
  return dir;
}
test('模式建议不改变执行授权，普通为默认，子模型按已配置线路校验', () => {
  assert.equal(recommendation('重构前后端并独立审查').execution, 'tower');
  assert.equal(recommendation('批量逐份核对数据').execution, 'swarm');
  assert.equal(recommendation('修复按钮').execution, 'normal');
  assert.equal(settings({}, null, config).execution, 'normal');
  if (typeof WebSocket === 'undefined') return;
  const b = settings(
    { execution: 'swarm', concurrency: '3', budget: '8000', 'worker-model': 'test/fast' },
    null,
    config,
  );
  assert.equal(b.workerModel, 'test/fast');
  assert.equal(b.concurrency, 3);
  assert.equal(b.budget, 8000);
  assert.equal(b.budgetBasis, 'net');
  const prior = { ...b, budgetBasis: undefined };
  assert.equal(settings({}, prior, config).budgetBasis, 'total');
  assert.equal(settings({ 'budget-basis': 'net' }, prior, config).budgetBasis, 'net');
  assert.throws(() => settings({ 'budget-basis': 'other' }, prior, config));
  assert.throws(() => settings({ execution: 'tower', concurrency: '0' }, null, config));
  assert.throws(() => settings({ execution: 'swarm', 'worker-model': 'another' }, null, config));
  assert.throws(() => settings({}, b, { ...config, models: [{ ...model, baseUrl: 'https://other.invalid' }] }));
  assert.throws(() => settings({ execution: 'false' }, b, config));
});
test('多 Agent 用量按运行起点、代理、模型、来源统计，重复读取和半条记录不重复计费', (t) => {
  const dir = fixture(t),
    usage = new Usage(100);
  for (const id of ['main', 'agent-0']) {
    const dest = path.join(dir, 'agents', id);
    fs.mkdirSync(dest, { recursive: true });
    const entry = {
      type: 'usage.record',
      time: 200,
      model: 'm',
      usageScope: 'turn',
      usage: {
        source: id === 'main' ? 'estimated' : 'provider',
        inputOther: 3,
        inputCacheRead: 2,
        inputCacheCreation: 1,
        output: 4,
      },
    };
    fs.writeFileSync(
      path.join(dest, 'wire.jsonl'),
      [{ ...entry, time: 50 }, { ...entry, usageScope: 'session' }, entry, entry].map(JSON.stringify).join('\n'),
    );
  }
  assert.equal(usage.data().total, null);
  usage.read(dir);
  usage.read(dir);
  assert.equal(usage.data().total, 20);
  assert.equal(usage.data().cacheRead, 4);
  assert.equal(usage.data().budgetUsed, 16);
  assert.equal(usage.data('total').budgetUsed, 20);
  assert.equal(usage.data().rows.length, 2);
  fs.appendFileSync(path.join(dir, 'agents/main/wire.jsonl'), '\n');
  usage.read(dir);
  usage.read(dir);
  assert.equal(usage.data().total, 30);
});
test('只有运行进度不能被补采为成功，模式切换后不把副本 session 写回普通绑定', (t) => {
  const f = path.join(fixture(t), 'events');
  fs.writeFileSync(
    f,
    JSON.stringify({ type: 'team.progress', session_id: 'session_test', summary: { phase: '运行中' } }) + '\n',
  );
  assert.equal(readStreamLog(f).completed, false);
  fs.appendFileSync(f, JSON.stringify({ type: 'session.resume_hint', session_id: 'session_test' }) + '\n');
  assert.equal(readStreamLog(f).completed, true);
  const s = emptyStatus(),
    b = setConversation(s, 'conv-a', { execution: 'tower' });
  const run = {
    towerKey: 'run-a',
    sessionId: 'session_test',
    bindingRevision: b.revision,
    convId: 'conv-a',
    runId: 'run-a',
  };
  syncRunBinding(s, run);
  assert.equal(s.conversations['conv-a'].towerRunId, 'run-a');
  assert.equal(s.conversations['conv-a'].sessionId, undefined);
  s.runs = { 'run-a': run, 'run-b': { finishedAt: 3, status: 'done' } };
  pruneRuns(s, 1);
  assert(s.runs['run-a']);
});
test('Tower 任务没有整合、存在阻塞或全部放弃时不能完成，审查归属按分支和任务核验', () => {
  const m = { id: 'M1', branch: 'feat/m', status: 'merged' };
  assert(!settled([]));
  assert(!settled([{ status: 'abandoned' }]));
  assert(!settled([m, { status: 'completed' }]));
  assert(settled([m]));
  const agents = [
    { agentId: 'a', kind: 'worker', missionId: 'M1' },
    { agentId: 'b', kind: 'reviewer', reviewTarget: m.branch },
  ];
  const [item] = missionsOf({ missions: [m], roster: { agents } }, [
    { target: m.branch, mission: 'M2' },
    { target: m.branch, mission: 'M1' },
  ]);
  assert.equal(item.agents.length, 2);
  assert.equal(item.reviews.length, 1);
});
test('Tower 拒绝非仓库、脏工作区及子目录，不替用户自动建库或提交', (t) => {
  const dir = fixture(t);
  assert.throws(() => inspectBase(dir), /不是 Git 工作区|仓库根目录/);
  assert.equal(fs.existsSync(path.join(dir, '.git')), false);
  const git = (...args) => execFileSync('git', args, { cwd: dir });
  git('init', '-q', '-b', 'main');
  assert.throws(() => inspectBase(dir), /还没有提交/);
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'commit.gpgSign=false',
    'commit',
    '-qm',
    'empty',
    '--allow-empty',
  );
  assert.equal(inspectBase(dir).ref, 'main');
  fs.mkdirSync(path.join(dir, 'sub'));
  assert.throws(() => inspectBase(path.join(dir, 'sub')), /仓库根目录/);
  git('switch', '-q', '--detach');
  assert.throws(() => inspectBase(dir), /HEAD 已分离/);
  git('switch', '-q', 'main');
  fs.writeFileSync(path.join(dir, 'draft'), 'draft');
  assert.throws(() => inspectBase(dir), /未提交/);
  assert.equal(fs.readFileSync(path.join(dir, 'draft'), 'utf8'), 'draft');
});
test('Tower 明确传递副本路径、独立命令与审查要求', () => {
  const task = instructions({ execution: 'tower', concurrency: 2 }, 'sample', '/example/demo with spaces');
  assert.match(task, /git -C "<工作树绝对路径>" commit/);
  assert.match(task, /demo with spaces/);
  assert.match(task, /禁止尝试跳过/);
  assert.doesNotMatch(instructions({ execution: 'swarm' }, 'sample'), /git -C/);
});
test('宿主 SUCCESS 不能代替 Kimi 回执，拒绝授权、旧编号、其他项目和未完成一律拦截', async () => {
  const { verifyDispatch } = await import('../scripts/verify-agy.mjs');
  const now = Date.now(),
    r = {
      convId: 'conv-q',
      workspace: process.cwd(),
      startedAt: now,
      runId: 'run-one',
      sessionId: 's',
      status: 'done',
      execution: 'swarm',
    };
  const receipt = { ...r, finishedAt: now + 10, tasks: [{ kind: 'subagent', status: 'ended', index: 1, outcome: 'completed' }] };
  const check = (patch = {}, run = r) =>
    verifyDispatch(
      JSON.stringify({
        event: 'result',
        result: { status: 'SUCCESS', conversation_id: 'q', response: 'run-one', ...patch },
      }),
      process.cwd(),
      now,
      'swarm',
      { runs: { a: run } },
      () => receipt,
    );
  assert.equal(check().runId, 'run-one');
  assert.throws(() => check({ denied_actions: [{ action: 'command' }] }), /拒绝/);
  assert.throws(() => check({ response: '已成功' }));
  assert.throws(() => check({}, { ...r, workspace: '..' }));
  assert.throws(() => check({}, { ...r, startedAt: now - 1 }));
  assert.throws(() => check({}, { ...r, status: 'running' }));
});

test('验收必须精确匹配编号，单个成功任务不能掩盖失败、缺失终态或未整合计划', async () => {
  const { verifyDispatch } = await import('../scripts/verify-agy.mjs');
  const now = Date.now(), runId = 'run-20261226-131900-abc1';
  const task = { kind: 'subagent', status: 'ended', index: 1, outcome: 'completed' };
  const check = (tasks, response = runId, extras = {}) => {
    const r = { convId: 'conv-one', workspace: process.cwd(), runId, sessionId: 's', startedAt: now,
      status: 'done', execution: 'swarm', ...extras };
    const log = JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'one', response } });
    return verifyDispatch(log, r.workspace, now, r.execution, { runs: { [runId]: r } },
      () => ({ ...r, tasks, finishedAt: now + 1 }));
  };
  assert.equal(check([task], '运行编号「' + runId + '」').ok, true);
  assert.throws(() => check([task], runId + '9'));
  for (const other of [{ ...task, outcome: 'killed' }, { ...task, status: 'running' }, { ...task, status: 'unknown' }])
    assert.throws(() => check([task, other]));
  const tower = { execution: 'tower', delivery: { tip: 'abc', blocked: false }, missions: [{ status: 'merged' }] };
  assert.equal(check([task], runId, tower).ok, true);
  assert.throws(() => check([task], runId, { ...tower, missions: [...tower.missions, { status: 'planned' }] }));
});

test('空白预算不能把已保存的非零限制改成无限额', () => {
  for (const budget of ['', ' ', null]) {
    assert.throws(() => settings({ execution: 'swarm', budget }, { budget: 500 }, config), /预算/);
  }
  assert.equal(settings({ execution: 'swarm', budget: '0' }, { budget: 500 }, config).budget, 0);
});

test('协作重连按次退避，订阅失败可再次连接，但不重复提交任务', async () => {
  const { Kap } = await import('../skills/kimi/scripts/kap-client.mjs');
  const kap = new Kap({}, '.', () => {});
  const delays = [], failed = [];
  let attempts = 0;
  kap.submit = async () => assert.fail('重复派活');
  kap.connect = async () => {
    attempts++;
    const id = attempts;
    kap.socket = { close: () => failed.push(id) };
    if (attempts < 3) throw Error('断线');
  };
  await kap.reconnect(() => false, async ms => delays.push(ms));
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [300, 600, 900]);
  assert.deepEqual(failed, [1, 2]);
  kap.connect = async () => { throw Error('中断'); };
  await assert.rejects(kap.reconnect(() => false, async () => {}), /连接中断/);
  await assert.rejects(kap.reconnect(() => true, async () => {}), /停止/);
});

test('Swarm 退出时复核实际模式，不能把仍开启的会话报为已复原', async () => {
  const { Kap } = await import('../skills/kimi/scripts/kap-client.mjs');
  for (const swarm_mode of [true, false]) {
    const kap = new Kap({ execution: 'swarm' }, '.', () => {});
    kap.armed = true;
    kap.session = async () => ({ agent: { swarm_mode } });
    kap.child = { exitCode: null, kill() { this.exitCode = 0; } };
    kap.closed = Promise.resolve();
    await kap.close();
    assert.equal(!!kap.resetFailed, swarm_mode);
  }
  const kap = new Kap({ execution: 'swarm' }, '.', () => {});
  kap.armed = true;
  kap.child = { exitCode: 1 };
  await kap.close();
  assert.equal(kap.resetFailed, true);
});

test('Tower 预检拒绝被 Git 跳过变更检查的文件，保留本地内容', (t) => {
  const dir = fixture(t);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], { cwd: dir });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'existing'), 'base');
  git('add', 'existing');
  git('commit', '-qm', 'base');
  git('update-index', '--assume-unchanged', 'existing');
  fs.writeFileSync(path.join(dir, 'existing'), 'local draft');
  assert.equal(git('status', '--porcelain').length, 0);
  assert.throws(() => inspectBase(dir), /变更检查/);
  assert.equal(fs.readFileSync(path.join(dir, 'existing'), 'utf8'), 'local draft');
});

test('续跑跳过派活前的大段旧日志，日志轮转后仍计入新一轮用量', (t) => {
  const dir = fixture(t), agent = path.join(dir, 'agents/main');
  fs.mkdirSync(agent, { recursive: true });
  const wire = path.join(agent, 'wire.jsonl');
  const now = Date.now();
  const line = n => JSON.stringify({ type: 'usage.record', usageScope: 'turn', time: now + n,
    model: 'm', usage: { inputOther: n, output: 1, source: 'provider' } }) + '\n';
  fs.writeFileSync(wire, '');
  fs.truncateSync(wire, 17 * 1024 * 1024);
  fs.appendFileSync(wire, '\n');
  fs.utimesSync(wire, new Date(now - 1000), new Date(now - 1000));
  const usage = new Usage(now);
  usage.read(dir);
  fs.appendFileSync(wire, line(10));
  fs.utimesSync(wire, new Date(now + 10), new Date(now + 10));
  usage.read(dir);
  assert.equal(usage.data().total, 11);
  fs.renameSync(wire, wire + '.previous');
  fs.writeFileSync(wire, line(2));
  fs.utimesSync(wire, new Date(now + 20), new Date(now + 20));
  usage.read(dir);
  usage.read(dir);
  assert.equal(usage.data().total, 14);
  assert.equal(usage.data().rows[0].requests, 2);
});
