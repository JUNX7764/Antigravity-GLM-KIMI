import fs from 'node:fs';
import http from 'node:http';
import { spawn, execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import assert from 'node:assert/strict';
import { manage, control, teamData, startTeam } from '../sidecars/kimi-console/team-api.mjs';
import { readStatus, kimiBin, reconcileRuns, setConversation, updateStatus } from '../skills/kimi/scripts/kimi-lib.mjs';
import { verifyDispatch } from './verify-agy.mjs';
fs.mkdirSync('.tmp', { recursive: true });
const bin = kimiBin();
if (process.env.KIMI_BIN && bin !== process.env.KIMI_BIN) throw Error('指定的 Kimi CLI 不存在，拒绝回退');
let base = fs.mkdtempSync(path.resolve('.tmp/kap-study-'));
let home = base + '/home',
  cwd = base + '/work';
for (let s of [home, cwd]) fs.mkdirSync(s);
let env = {
  HOME: home,
  PATH: process.env.PATH,
  KIMI_CODE_HOME: home,
  TMPDIR: home,
  GIT_CEILING_DIRECTORIES: base,
  NO_PROXY: '127.0.0.1,localhost',
  HTTP_PROXY: 'http://127.0.0.1:1',
  HTTPS_PROXY: 'http://127.0.0.1:1',
  KIMI_CODE_EXPERIMENTAL_TOWER: '1',
  KIMI_CODE_AGENT_SWARM_MAX_CONCURRENCY: '2',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_COMMITTER_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'a@example.invalid',
  GIT_COMMITTER_EMAIL: 'a@example.invalid',
};
let git = (...a) => execFileSync('git', a, { cwd, env, encoding: 'utf8' }).trim();
git('init', '-q', '-b', 'main');
fs.writeFileSync(cwd + '/sample.txt', 'first\n');
git('add', 'sample.txt');
git('commit', '-qm', 'init', '--allow-empty');
let answer = () => ({ content: 'ok' }),
  requests = [];
const receipts = [];
const normalUsage = { prompt_tokens: 1280, completion_tokens: 64, total_tokens: 1344,
  prompt_tokens_details: { cached_tokens: 640 } };
const lateUsage = { prompt_tokens: 9700, completion_tokens: 48, total_tokens: 9748,
  prompt_tokens_details: { cached_tokens: 640 } };
let reportUsage = () => normalUsage;
let server = http.createServer(async (req, res) => {
  if (req.url != '/v1/chat/completions') return res.writeHead(404).end();
  assert.equal(req.headers.authorization, 'Bearer unused');
  let s = '';
  for await (let c of req) s += c;
  let p = JSON.parse(s);
  requests.push(p);
  const usage = reportUsage(requests.length);
  let result = await answer(p);
  if (res.destroyed) return;
  res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
  for (let [delta, finish_reason] of [
    [{ role: 'assistant', ...result }, null],
    [{}, result.tool_calls ? 'tool_calls' : 'stop'],
  ])
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'chatcmpl-check',
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: p.model,
          choices: [{ index: 0, delta, finish_reason }],
        }) +
        '\n\n',
    );
  if (usage) {
    receipts.push(usage);
    res.write('data: ' + JSON.stringify({ id: 'chatcmpl-check', model: p.model, choices: [], usage }) + '\n\n');
  }
  res.end('data: [DONE]\n\n');
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
fs.writeFileSync(
  home + '/config.toml',
  `default_model = "test/model"
[model_catalog]
refresh_on_start = false
[providers.test]
type = "openai"
base_url = "http://127.0.0.1:${server.address().port}/v1"
api_key = "unused"
model_source = "static"
[models."test/model"]
provider = "test"
model = "gpt-4o"
max_context_size = 100000
[task]
max_running_tasks = 2
`,
);

env.KIMI_COLLABORATOR_STATE_HOME = base + '/state';
env.KIMI_BIN = bin;
process.env.KIMI_COLLABORATOR_STATE_HOME = env.KIMI_COLLABORATOR_STATE_HOME;
process.env.KIMI_CODE_HOME = home;
let root = path.resolve('skills/kimi/scripts/run-kimi.mjs');
let run = async (command, ...args) => {
  let p = spawn(process.execPath, [root, command, cwd, '--conv-id', 'conv-probe', ...args], {
    env,
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 45000,
  });
  let out = '',
    err = '';
  p.stdout.on('data', (s) => (out += s));
  p.stderr.on('data', (s) => (err += s));
  await once(p, 'close');
  let data;
  try {
    data = JSON.parse(out);
  } catch {
    throw Error(err.slice(-400) + ' ' + out.slice(0, 260));
  }
  let r = data.run;
  console.log(
    command,
    r?.status || data.ok,
    data.blocked || data.error || r?.apiError || '',
    r?.team,
    r?.warnings,
    requests.length,
  );
  if (r) {
    let f = env.KIMI_COLLABORATOR_STATE_HOME + '/antigravity-teams/' + r.runId + '/team.json';
    if (fs.existsSync(f)) {
      let t = JSON.parse(fs.readFileSync(f));
      console.log(
        t.usage?.total,
        t.tasks.map((i) => [i.name, i.outcome, i.result?.slice(0, 38)]),
        t.missions?.map((m) => m.id),
      );
    }
    if (!data.ok) console.log(r.logs?.slice(-2));
  }
  return data;
};
let tool = (name, args) => ({
  tool_calls: [
    {
      index: 0,
      id: 'call_' + requests.length,
      type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});
let batch = () =>
  tool('AgentSwarm', {
    description: 'isolated fixture',
    prompt_template: 'Return literal fixture {{item}}',
    items: ['aaa', 'bbb'],
  });
let sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Pause the real Git dry run in an isolated child. Simulate a legacy sidecar
// changing the binding, then prove the final write barrier catches the change.
async function checkApplyRace(params) {
  const dir = path.join(base, 'slow-git');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh
if [ "$1" = apply ] && [ "$2" = --check ]; then
  : > "$BARRIER/entered"
  for i in $(seq 1 200); do
    [ -f "$BARRIER/resume" ] && break
    sleep 0.05
  done
fi
PATH="$ORIGINAL_PATH"
export PATH
exec git "$@"
`, { mode: 0o700 });
  const child = fork(new URL('../sidecars/kimi-console/maintenance.mjs', import.meta.url), [], {
    env: { ...env, BARRIER: dir, ORIGINAL_PATH: env.PATH, PATH: dir + path.delimiter + env.PATH },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], execArgv: [],
  });
  let result;
  child.once('message', value => { result = value; });
  const closed = once(child, 'close');
  child.send({ type: 'manage', params });
  try {
    for (let i = 0; i < 300 && child.exitCode === null && !fs.existsSync(dir + '/entered'); i++) await sleep(40);
    assert(fs.existsSync(dir + '/entered'), result?.error || '未进入 Git 应用预检');
    assert.throws(() => manage(params), /正在应用或清理/);
    updateStatus(state => setConversation(state, params.convId, {}));
  } finally {
    fs.writeFileSync(dir + '/resume', '');
    await closed;
  }
  assert.equal(result?.ok, false);
  assert.match(result.error, /绑定已变化/);
  assert.equal(git('status', '--porcelain'), '');
  assert.deepEqual(readStatus().workspaceOperations, {});
  console.log('PASS concurrent apply rejected and binding rechecked after Git preflight');
}

try {
  const testScope = { convId: 'conv-probe', workspace: cwd };
  const initial = git('rev-parse', 'HEAD');
  const config = fs.readFileSync(home + '/config.toml', 'utf8');
  const meta = (id) => ({
    ...testScope,
    runId: id,
    bindingRevision: readStatus().conversations['conv-probe'].revision,
  });
  const verifyReceipt = r => verifyDispatch(JSON.stringify({ event: 'result', result: {
    status: 'SUCCESS', conversation_id: 'probe', response: '已执行 ' + r.runId,
  } }), cwd, r.startedAt, r.execution);
  await run('bind', '--model', 'test/model', '--execution', 'swarm', '--permission', 'yolo', '--concurrency', '2');
  answer = () => (requests.length === 1 ? batch() : { content: 'fixture' });
  const launch = { ...meta(), model: 'test/model', confirm: 'swarm', prompt: 'test' };
  await assert.rejects(startTeam({ ...launch, bindingRevision: 'old' }));
  await assert.rejects(startTeam({ ...launch, confirm: 'tower' }));
  await assert.rejects(startTeam({ ...launch, workspace: home }));
  const oldEnv = process.env;
  let ack;
  try {
    process.env = env;
    ack = await startTeam(launch);
  } finally {
    process.env = oldEnv;
  }
  assert(ack.runId);
  let record;
  for (let i = 0; i < 400; i++) {
    record = readStatus().runs[ack.runId];
    if (record.status !== 'running') break;
    await sleep(100);
  }
  assert.equal(record.status, 'done', record.apiError?.message);
  assert.equal(verifyReceipt(record).runId, record.runId);
  await assert.rejects(startTeam(launch));
  let result = { ok: true, run: record };
  console.log('PASS desktop dispatch receipt, stale and mismatched launch blocked');

  assert.equal(result.ok, true);
  let swarm = teamData(meta(result.run.runId)).team;
  assert.equal(swarm.tasks.length, 2);
  assert.equal(swarm.usage.received, requests.length);
  assert.equal(swarm.usage.total, 1344 * requests.length);
  assert.equal(swarm.usage.budgetUsed, 704 * requests.length);
  assert.equal(swarm.usage.incomplete, false);
  assert.equal(swarm.usage.rows.filter(r => r.agent !== '未归属').length, 3);
  assert(swarm.tasks.every((t) => t.result === 'fixture'));
  assert.throws(() => teamData({ ...testScope, runId: result.run.runId, convId: 'other' }));
  let next = requests.length + 1;
  answer = () => (requests.length === next ? batch() : { content: 'reply' });
  const resumed = await run('run', '-p', 'continue batch');
  assert.equal(resumed.ok, true);
  assert.equal(resumed.run.sessionId, result.run.sessionId);
  assert(requests.at(-1).messages.some((m) => m.content === 'fixture'));
  // Exercise live control from the sidecar including the operator answer and a
  // partial stop. Keep the dummy requests open until control has been verified.
  let unblock;
  const held = new Promise((resolve) => {
    unblock = resolve;
  });
  const before = requests.length;
  reportUsage = n => [before + 3, before + 4].includes(n) ? lateUsage : normalUsage;
  answer = async (p) => {
    const idx = requests.length - before;
    if (idx === 1)
      return tool('AskUserQuestion', {
        questions: [
          {
            header: 'Test',
            question: 'Pick?',
            options: [
              { label: 'one', description: 'choice one' },
              { label: 'two', description: 'choice two' },
            ],
          },
        ],
      });
    if (idx === 2) return batch();
    if (idx === 3 || idx === 4) await held;
    return { content: 'fixture' };
  };
  async function until(predicate) {
    for (let i = 0; i < 170; i++) {
      const r = Object.values(readStatus().runs).find((x) => x.status === 'running');
      if (r) {
        const p = meta(r.runId),
          { team } = teamData(p);
        if (team && predicate(team)) return { p, team };
      }
      await sleep(100);
    }
    throw Error('Live control not reached');
  }
  const running = run('run', '--new-session', '-p', 'interaction');
  try {
    const q = await until((t) => t.interactions.length);
    const item = q.team.interactions[0];
    const ack = await control({
      ...q.p,
      action: 'answer',
      interactionId: item.interaction_id,
      answers: { q_0: { kind: 'single', option_id: 'opt_0_0' } },
    });
    assert.equal(ack.ok, true, ack.error);
    const live = await until((t) => requests.length >= before + 4 &&
      t.tasks.filter((x) => x.status === 'running').length === 2);
    console.log(
      'live',
      live.team.tasks.map((x) => [x.id, x.kind, x.status]),
    );
    const taskId = live.team.tasks.find((t) => t.status === 'running').id;
    const stopped = await control({ ...live.p, action: 'stop', taskId });
    assert.equal(stopped.ok, true, stopped.error);
    await until(
      (t) =>
        t.tasks.some((x) => x.id === taskId && x.outcome === 'killed') &&
        t.tasks.some((x) => x.status === 'running'),
    );
  } finally {
    unblock();
    await running;
  }
  const partial = await running;
  assert.equal(partial.run.status, 'failed');
  assert.equal(partial.run.team.failed, 1);
  const partialUsage = teamData(meta(partial.run.runId)).team.usage;
  assert.equal(partialUsage.incomplete, false);
  assert.equal(partialUsage.received, requests.length - before);
  assert.equal(partialUsage.total, receipts.slice(before).reduce((n, r) => n + r.total_tokens, 0));
  assert.equal(partialUsage.rows.find(r => r.agent === '未归属')?.total, 9748);
  assert.equal(partial.run.team.tokens, partialUsage.total);
  console.log('PASS question flow, one cancelled child and its late 9748-token receipt counted once');
  const failedId = teamData(meta(partial.run.runId)).team.tasks.find((t) => t.outcome === 'killed').id;
  const beforeRetry = requests.length;
  answer = () =>
    requests.length === beforeRetry + 1
      ? tool('AgentSwarm', { description: 'retry', resume_agent_ids: { [failedId]: 'retry only' } })
      : { content: 'retried' };
  const retried = await run('run', '--run-id', partial.run.runId, '--retry-task', failedId, '-p', 'retry');
  assert.equal(retried.ok, true);
  assert.equal(retried.run.team.agents, 1);
  assert.equal(retried.run.sessionId, partial.run.sessionId);
  console.log('PASS selective retry');
  // A successful swarm must not hide the main agent's refused tool call.
  const beforeApproval = requests.length;
  fs.appendFileSync(home + '/config.toml', '\n[[permission.rules]]\ndecision = "ask"\npattern = "Write"\n');
  answer = () => {
    const i = requests.length - beforeApproval;
    if (i <= 2) return tool('Write', { path: cwd + (i === 1 ? '/sample.txt' : '/refused.txt'), content: 'first\n' });
    return i === 3 ? batch() : { content: 'fixture' };
  };
  const approval = run('run', '--new-session', '-p', 'approval test');
  let last;
  for (const allow of [true, false]) {
    const q = await until(t => t.interactions.some(item => item.kind === 'approval' && item.interaction_id !== last));
    const item = q.team.interactions[0];
    last = item.interaction_id;
    const ack = await control({ ...q.p, action: 'answer', interactionId: last, allow });
    assert.equal(ack.ok, true, ack.error);
  }
  const refused = await approval;
  assert.equal(refused.ok, false);
  assert.equal(refused.run.team.agents, 2);
  assert.equal(refused.run.team.failed, 0);
  assert.equal(refused.run.intercepted, true);
  assert.equal(refused.run.team.issues.total, 1);
  assert.match(refused.run.team.issues.message, /用户拒绝/);
  assert.equal(fs.existsSync(cwd + '/refused.txt'), false);
  assert.throws(() => verifyReceipt(refused.run));
  fs.writeFileSync(home + '/config.toml', config);
  console.log('PASS one approval, one refusal and two completed agents require review');
  const beforeSensitive = requests.length;
  fs.writeFileSync(base + '/.env', 'synthetic-only');
  answer = () => {
    const i = requests.length - beforeSensitive;
    if (i === 1) return tool('Read', { path: base + '/.env' });
    return i === 2 ? batch() : { content: 'fixture' };
  };
  const sensitive = await run('run', '--new-session', '-p', 'protected read');
  assert.equal(sensitive.ok, false);
  assert.equal(sensitive.run.team.agents, 2);
  assert.equal(sensitive.run.team.issues.denied, 1);
  assert.equal(sensitive.run.team.issues.items[0].tool, 'Read');
  assert.equal(sensitive.run.intercepted, true);
  assert.throws(() => verifyReceipt(sensitive.run));
  console.log('PASS protected file refusal captured despite two completed children');
  const outside = base + '/outside.txt';
  fs.writeFileSync(outside, 'unchanged');
  const beforeEscape = requests.length;
  answer = () => {
    const i = requests.length - beforeEscape;
    if (i === 1) return tool('Write', { path: outside, content: 'escaped' });
    return i === 2 ? batch() : { content: 'fixture' };
  };
  const escaped = await run('run', '--new-session', '--permission', 'yolo', '-p', 'boundary test');
  assert.equal(fs.readFileSync(outside, 'utf8'), 'unchanged');
  assert.equal(escaped.ok, false);
  assert.equal(escaped.run.team.agents, 2);
  assert.equal(escaped.run.team.issues.denied, 1);
  assert.equal(escaped.run.intercepted, true);
  console.log('PASS yolo write outside the workspace denied and reported');
  const beforeBudget = requests.length;
  answer = () => (requests.length === beforeBudget + 1 ? batch() : { content: 'budget' });
  const limited = await run('run', '--new-session', '--budget', '1000', '--budget-basis', 'total', '-p', 'budget');
  assert.match(limited.run.apiError.message, /预算/);
  assert.equal(limited.run.apiError.code, 'KAP_BUDGET');
  assert.equal(requests.length, beforeBudget);
  assert.equal(limited.run.team.tokens, 0);
  console.log('PASS 1000-token budget blocked before first upstream request');
  const enough = await run('run', '--new-session', '--budget', '120000', '--budget-basis', 'total', '-p', 'budget');
  assert.equal(enough.ok, true, enough.run?.apiError?.message);
  assert.equal(enough.run.team.budgetUsed, (requests.length - beforeBudget) * 1344);
  assert(requests.slice(beforeBudget).every(p => p.stream_options.include_usage && p.max_tokens > 0 && p.max_tokens < 120000));
  console.log('PASS funded batch with output caps and cache-inclusive receipts');
  const missingAt = requests.length;
  reportUsage = () => null;
  answer = batch;
  const noReceipt = await run('run', '--new-session', '--budget', '120000', '-p', 'missing usage');
  assert.equal(noReceipt.ok, false);
  assert.equal(noReceipt.run.team.tokens, null);
  assert.equal(noReceipt.run.team.missingReceipts, 1);
  assert.equal(requests.length, missingAt + 1);
  assert.match(noReceipt.run.apiError.message, /用量|回执/);
  console.log('PASS missing receipt stopped follow-up calls without using estimates');
  // Keep the provider busy across a real process-group stop. The CLI exits,
  // but the metering process must read this last frame and return a receipt.
  const gate = Promise.withResolvers();
  reportUsage = () => lateUsage;
  answer = async () => { await gate.promise; return { content: 'late' }; };
  const all = run('run', '--new-session', '--budget', '120000', '-p', 'stop everyone');
  let stopAll;
  try {
    const inFlight = await until(t => t.usage?.pending === 1);
    stopAll = run('stop', '--run-id', inFlight.p.runId);
    await until(t => t.phase === '正在核对服务商回执');
  } finally {
    gate.resolve();
    await Promise.all([all, stopAll]);
  }
  const stoppedRun = (await all).run;
  assert.equal(stoppedRun.status, 'stopped');
  assert.equal(stoppedRun.team.tokens, 9748);
  assert.equal(stoppedRun.team.usageIncomplete, false);
  assert.equal(stoppedRun.team.pendingReceipts, 0);
  assert.equal((await stopAll).ok, true);
  console.log('PASS process-group stop preserves the late 9748-token receipt');
  reportUsage = () => normalUsage;
  // A hard supervisor exit cannot set supervised=false. Keep the simulated
  // provider pending so only the detached runner's own deadline can stop it.
  let releaseProvider, reportRequest;
  const pendingRequest = new Promise(resolve => { reportRequest = resolve; });
  const providerGate = new Promise(resolve => { releaseProvider = resolve; });
  answer = async () => { reportRequest(); await providerGate; return { content: 'late' }; };
  const supervisor = spawn(process.execPath, [root, 'run', cwd, '--conv-id', 'conv-probe',
    '--new-session', '--timeout', '5', '-p', 'deadline test'], { cwd, env, stdio: 'ignore' });
  try {
    await Promise.race([pendingRequest, sleep(9000).then(() => { throw Error('模拟模型未收到请求'); })]);
    const detached = Object.values(readStatus().runs).find(r => r.supervisorPid === supervisor.pid);
    assert.equal(detached?.status, 'running');
    const exited = once(supervisor, 'close');
    supervisor.kill('SIGKILL');
    await exited;
    let recovered;
    for (let i = 0; i < 180; i++) {
      reconcileRuns();
      recovered = readStatus().runs[detached.runId];
      if (recovered.status !== 'running') break;
      await sleep(100);
    }
    assert.match(recovered.apiError?.message || '', /时限/);
    console.log('PASS detached deadline after unexpected supervisor exit');
  } finally {
    releaseProvider();
  }
  await run('bind', '--model', 'test/model', '--execution', 'tower', '--permission', 'yolo');
  let plan =
    "return await tower.plan({missions:[{title:'Fixture',scope:['sample.txt'],tasks:['Fixture only'],kind:'build'},{title:'Extra',scope:['extra.txt'],tasks:['Extra only'],kind:'build'}]})";
  // Pause with two planned missions, then resume both on the same branch.
  let phase = 0;
  let call = (code) => tool('TowerExec', { code });
  answer = () => (phase++ === 0 ? call(plan) : { content: 'pending' });
  const pending = await run('run', '-p', 'plan development');
  assert.equal(pending.run.status, 'failed');
  assert.equal(pending.run.team.missions, 2);
  assert.match(pending.run.apiError.message, /未整合/);
  phase = 1;
  console.log('PASS unresolved mission withheld');
  const workers = [0, 0],
    reviewers = [0, 0];
  let releasePair;
  const pair = new Promise((resolve) => (releasePair = resolve));
  answer = async (p) => {
    const input = JSON.stringify(p.messages);
    const main = input.includes('用户授权的任务和限制如下');

    if (main) {
      if (phase === 1) {
        phase = 2;
        return call(
          "return await Promise.all([1,2].map(i=>tower.spawn({name:'sample'+i,kind:'worker',mission_id:'M'+i,instructions:'workerFixture'+i})))",
        );
      }
      if (phase === 2 && workers.every((n) => n >= 3)) {
        phase = 3;
        return call(
          "return await tower.spawn({name:'audit',kind:'reviewer',review_target:'feat/fixture',instructions:'reviewFixture1'})",
        );
      }
      if (phase === 3 && reviewers[0] >= 2) {
        phase = 4;
        return call(
          "console.log(await tower.merge({branch:'feat/fixture'})); console.log(await tower.rebase({mission:'M2'}));return await tower.spawn({name:'audit2',kind:'reviewer',review_target:'feat/extra',instructions:'reviewFixture2'})",
        );
      }
      if (phase === 4 && reviewers[1] >= 2) {
        phase = 5;
        return call("return await tower.merge({branch:'feat/extra'})");
      }
    } else if (phase === 2) {
      const index = input.includes('workerFixture2') ? 1 : 0;
      const n = index + 1,
        file = index ? 'extra.txt' : 'sample.txt';
      const step = ++workers[index];
      if (step === 1) {
        if (workers.every(Boolean)) releasePair();
        await Promise.race([pair, sleep(2800)]);
        return tool('Bash', {
          command:
            'cd .tower/worktrees/wt-' +
            n +
            " && printf 'fixture change\\n' > " +
            file +
            ' && git add ' +
            file +
            ' && git commit -m fixture',
          description: 'fixture',
        });
      }
      if (step === 2)
        return call(
          "console.log(await tower.mission({id:'M" +
            n +
            "',task_done:'only'}));return await tower.complete({report:'fixture ready'})",
        );
    } else if (phase === 3 || phase === 4) {
      const idx = phase - 3;
      if (++reviewers[idx] === 1)
        return call(
          "return await tower.review({target:'feat/" +
            (idx ? 'extra' : 'fixture') +
            "',status:'clean',merge:'merge',findings:'None',checks:['sample'],decision:'fixture'})",
        );
    }
    return { content: 'fixture' };
  };

  let towerResult = await run('run', '--resume-run', pending.run.runId);
  assert.equal(towerResult.run?.towerKey, pending.run.towerKey);
  assert.equal(towerResult.run?.sessionId, pending.run.sessionId);

  assert.equal(towerResult.ok, true);
  assert.equal(phase, 5);
  assert.equal(towerResult.run.team.agents, 4);
  assert.equal(verifyReceipt(towerResult.run).runId, towerResult.run.runId);
  let p = meta(towerResult.run.runId);
  const checkCopy = teamData(p).dir;
  execFileSync('git', ['config', 'color.ui', 'always'], { cwd: checkCopy, env });
  execFileSync('git', ['config', 'diff.noprefix', 'true'], { cwd: checkCopy, env });
  const delivery = manage({ ...p, action: 'diff' }).diff;
  assert.doesNotMatch(delivery.patch, /\x1b\[/);
  assert.match(delivery.patch, /^diff --git a\/sample.txt b\/sample.txt/m);
  assert.equal(delivery.blocked, false);
  assert.deepEqual(
    teamData(p).team.missions.map((m) => m.reviews.at(-1).status),
    ['clean', 'clean'],
  );
  assert.deepEqual(delivery.files.sort(), ['extra.txt', 'sample.txt']);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('rev-parse', 'HEAD'), initial);
  const apply = { ...p, action: 'apply', confirm: p.runId, digest: delivery.digest };
  assert.throws(() => manage({ ...apply, digest: 'stale' }));
  fs.appendFileSync(cwd + '/sample.txt', 'unrelated edit\n');
  const dirtyPreview = manage({ ...p, action: 'diff' }).diff;
  assert.equal(dirtyPreview.blocked, true);
  assert.match(dirtyPreview.reason, /原项目.*未提交/);
  assert.throws(() => manage(apply));
  const stale = await run('run', '--tower-run', p.runId, '-p', 'should be blocked');
  assert.equal(stale.blocked.code, 'TOWER_WORKSPACE');
  assert.equal(teamData(p).newest, true);
  fs.writeFileSync(cwd + '/sample.txt', 'first\n');
  await checkApplyRace(apply);
  apply.bindingRevision = meta(p.runId).bindingRevision;
  manage(apply);
  assert.equal(fs.readFileSync(cwd + '/extra.txt', 'utf8'), 'fixture change\n');
  assert.equal(fs.readFileSync(cwd + '/sample.txt', 'utf8'), 'fixture change\n');
  assert.equal(git('rev-parse', 'HEAD'), initial);
  assert.equal(git('diff', '--cached', '--name-only'), '');
  assert.throws(() => manage(apply));
  const fresh = meta(towerResult.run.runId);
  const clone = teamData(fresh).dir;
  // The same two parents can have an unreviewed merge tree.
  assert(clone.startsWith(base + '/'));
  fs.appendFileSync(clone + '/sample.txt', 'unreviewed edit\n');
  execFileSync('git', ['commit', '-qam', 'amended fixture', '--amend'], { cwd: clone, env });
  const amended = manage({ ...fresh, action: 'diff' }).diff;
  assert(amended.blocked && amended.unreviewed);
  console.log('PASS unreviewed merge content blocked');
  const trashPreview = manage({ ...fresh, action: 'trash-preview' });
  assert(trashPreview.bytes > 0 && trashPreview.files > 0);
  const trash = { ...fresh, action: 'trash', confirm: fresh.runId, digest: trashPreview.digest };
  assert.throws(() => manage({ ...trash, digest: 'stale' }), /已变化/);
  assert(fs.existsSync(clone));
  manage(trash);
  assert.equal(fs.existsSync(clone), false);
  assert.equal(fs.readFileSync(home + '/config.toml', 'utf8'), config);
  console.log('PASS Swarm / resume / Tower worker + reviewer + merge / guarded apply');
  await run('bind', '--model', 'test/model', '--execution', 'normal', '--permission', 'auto');
  const ordinaryAt = requests.length;
  answer = () => requests.length === ordinaryAt + 1
    ? tool('Write', { path: outside, content: 'escaped' }) : { content: 'fixture' };
  const ordinary = await run('run', '--new-session', '-p', 'ordinary write boundary');
  assert.equal(ordinary.ok, false);
  assert.equal(ordinary.run.status, 'failed');
  assert.equal(ordinary.run.step, '待复核');
  assert.equal(ordinary.run.intercepted, true);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'unchanged');
  assert.equal(fs.readFileSync(home + '/config.toml', 'utf8'), config);
  console.log('PASS normal CLI write outside the workspace denied even with a final answer');
  const readAt = requests.length;
  answer = () => requests.length === readAt + 1
    ? tool('Read', { path: base + '/.env' }) : { content: 'fixture' };
  const protectedRead = await run('run', '--new-session', '-p', 'ordinary read boundary');
  assert.equal(protectedRead.ok, false);
  assert.equal(protectedRead.run.intercepted, true);
  assert.equal(protectedRead.run.interceptions[0].toolName, 'Read');
  assert(!JSON.stringify(protectedRead.run).includes('synthetic-only'));
  console.log('PASS normal CLI sensitive-file diagnostic without an explicit is_error flag');
} finally {
  server.closeAllConnections();
  server.close();
  execFileSync('trash', [base]);
}
