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
let server = http.createServer(async (req, res) => {
  if (req.url != '/v1/chat/completions') return res.writeHead(404).end();
  let s = '';
  for await (let c of req) s += c;
  let p = JSON.parse(s);
  requests.push(p);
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
    const live = await until((t) => t.tasks.filter((x) => x.status === 'running').length === 2);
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
  console.log('PASS question flow and single child stop');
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
  const beforeBudget = requests.length;
  answer = () => (requests.length === beforeBudget + 1 ? batch() : { content: 'budget' });
  const limited = await run('run', '--new-session', '--budget', '1', '-p', 'budget');
  assert.match(limited.run.apiError.message, /预算/);
  console.log('PASS budget stop');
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
} finally {
  server.closeAllConnections();
  server.close();
  execFileSync('trash', [base]);
}
