import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as lib from '../skills/kimi/scripts/kimi-lib.mjs';

let temp;
const savedEnv = { home: process.env.KIMI_CODE_HOME, state: process.env.KIMI_COLLABORATOR_STATE_HOME };

before(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-lib-regression-'));
  process.env.KIMI_CODE_HOME = path.join(temp, 'home');
  process.env.KIMI_COLLABORATOR_STATE_HOME = path.join(temp, 'state');
  fs.mkdirSync(process.env.KIMI_CODE_HOME, { recursive: true });
  fs.mkdirSync(process.env.KIMI_COLLABORATOR_STATE_HOME, { recursive: true });
});

after(() => {
  if (savedEnv.home === undefined) delete process.env.KIMI_CODE_HOME;
  else process.env.KIMI_CODE_HOME = savedEnv.home;
  if (savedEnv.state === undefined) delete process.env.KIMI_COLLABORATOR_STATE_HOME;
  else process.env.KIMI_COLLABORATOR_STATE_HOME = savedEnv.state;
  if (temp) {
    try { fs.rmSync(temp, { recursive: true, force: true }); }
    catch (error) { console.error(`temporary fixtures retained: ${temp} (${error.message})`); }
  }
});

const write = (name, text) => {
  const file = path.join(temp, name);
  fs.writeFileSync(file, text);
  return file;
};

// ---------------------------------------------------------------------------
// 1. 思考档位：解析 + 纯文本变换（不写共享配置）
// ---------------------------------------------------------------------------

const CONFIG = `# 回归夹具：注释必须原样保留
default_model = "kimi-code/k3"
default_permission_mode = "auto"

[thinking]
enabled = true
effort = "high"   # 全局当前档位

[providers.kimi-code]
base_url = "https://example.invalid"

[models."kimi-code/k3"]
provider = "kimi-code"
model = "k3"
support_efforts = ["low", "high", "max"]
default_effort = "high"

[models."MiniMax/MiniMax-M4"]
provider = "kimi-code"
model = "m4"
`;

test('parseKimiConfig 保留 [thinking].effort 读取能力', () => {
  const configPath = write('parse-config.toml', CONFIG);
  const config = lib.parseKimiConfig({ configPath });
  assert.equal(config.thinkingEffort, 'high');
  assert.deepEqual(config.thinking, { enabled: true, effort: 'high' });
  assert.equal(lib.readConfigThinkingEffort(configPath), 'high');
  assert.deepEqual(lib.findModel(config, 'kimi-code/k3').supportEfforts, ['low', 'high', 'max']);
  assert.equal(lib.findModel(config, 'kimi-code/k3').defaultEffort, 'high');
  assert.deepEqual(lib.findModel(config, 'MiniMax/MiniMax-M4').supportEfforts, []);
});

test('档位能力检查区分版本、线路及配置', () => {
  const config = { thinking: { enabled: true }, thinkingEffort: 'high' };
  const model = { providerType: 'kimi', supportEfforts: ['low', 'high'] };
  assert.equal(lib.effortIsolationReason({ config, model, version: '2.9.0' }), null);
  assert.ok(lib.effortIsolationReason({ config, model, version: '2.8.9' }));
  assert.equal(lib.effortIsolationReason({ config, model: { providerType: 'openai' }, version: '2.9.0' }), null);
  assert.ok(lib.effortIsolationReason({ config: { thinking: { enabled: false } }, model, version: '2.9.0' }));
  assert.equal(lib.setConfigThinkingEffort, undefined);
  assert.equal(lib.applyThinkingEffort, undefined);
});

test('思考档位拒绝非法或不支持值', () => {
  const model = { supportEfforts: ['low', 'high', 'max'] };
  for (const effort of ['', undefined, 'ultra', 'high" ]\neffort = "low']) assert.equal(lib.resolveEffort(effort, model), null);
  assert.equal(lib.resolveEffort('high', model), 'high');
});

test('工作区记忆与对话绑定支持保存 effort（缺省兼容、显式清除）', () => {
  const config = lib.parseKimiConfig({ configPath: write('memory-config.toml', CONFIG) });
  const status = lib.emptyStatus();
  const workspace = path.join(temp, 'ws');
  fs.mkdirSync(workspace, { recursive: true });

  // 缺省：不传 effort 时保留旧值
  lib.setWorkspaceDefault(status, workspace, { model: 'kimi-code/k3', permissionMode: 'auto', effort: 'max' });
  lib.setWorkspaceDefault(status, workspace, { model: 'kimi-code/k3', permissionMode: 'yolo' });
  assert.equal(lib.getWorkspaceDefault(status, workspace, config).effort, 'max');
  assert.equal(lib.getWorkspaceDefault(status, workspace, config).permissionMode, 'yolo');

  // 显式 null：清除
  lib.setWorkspaceDefault(status, workspace, { effort: null });
  assert.equal(lib.getWorkspaceDefault(status, workspace, config).effort, null);

  // 模型不支持档位时，即使记忆里有值也不生效
  lib.setWorkspaceDefault(status, workspace, { model: 'MiniMax/MiniMax-M4', effort: 'max' });
  assert.equal(lib.getWorkspaceDefault(status, workspace, config).effort, null);
  // 没有 config 可校验时只做格式校验
  assert.equal(lib.getWorkspaceDefault(status, workspace).effort, 'max');

  // 对话绑定
  lib.setConversation(status, 'conv-a', { workspace, model: 'kimi-code/k3', effort: 'low' });
  assert.equal(lib.getConversation(status, 'conv-a').effort, 'low');
  lib.setConversation(status, 'conv-a', { model: 'kimi-code/k3' });
  assert.equal(lib.getConversation(status, 'conv-a').effort, 'low', '缺省 effort 保留旧值');
  lib.setConversation(status, 'conv-a', { effort: '' });
  assert.equal('effort' in lib.getConversation(status, 'conv-a'), false, '空串清除 effort');
  assert.equal(lib.getConversation(status, 'conv-a').model, 'kimi-code/k3');
});

test('readFirstUserPrompt 跳过钩子注入块与系统提醒块，只取用户正文', () => {
  const dir = path.join(temp, 'hook-session');
  fs.mkdirSync(path.join(dir, 'agents/main'), { recursive: true });
  const hookPart = {
    type: 'text',
    text: '<hook_result hook_event="UserPromptSubmit">\ncodeguard：当前目录不是 git 仓库，提交门禁已跳过\n</hook_result>',
    meta: { contentType: 'text/xml', source: 'user prompt submit hook' },
  };
  const events = [
    // 第一轮只有钩子注入块：应整体跳过，继续找下一条真正的用户消息
    { type: 'turn.prompt', turnId: 1, time: 1, origin: { kind: 'user' }, input: [hookPart] },
    { type: 'context.append_loop_event', time: 2, event: { turnId: 1, type: 'content.part', part: { type: 'text', text: '助手回复' } } },
    {
      type: 'turn.prompt',
      turnId: 2,
      time: 3,
      origin: { kind: 'user' },
      input: [
        hookPart,
        { type: 'text', text: '把控制台历史会话列表的标题补全\n<system-reminder>今天的日期是 2026-12-09</system-reminder>第二行要求' },
      ],
    },
  ];
  fs.writeFileSync(path.join(dir, 'agents/main/wire.jsonl'), events.map(JSON.stringify).join('\n'));

  const summary = lib.readFirstUserPrompt(dir);
  assert.equal(summary, '把控制台历史会话列表的标题补全 第二行要求');
  for (const forbidden of ['<hook_result', 'hook_event', '</hook_result>', '<system-reminder>', 'codeguard']) {
    assert.ok(!summary.includes(forbidden), `摘要不应包含 ${forbidden}：${summary}`);
  }

  // readWireTurns 走同一套清洗：交接摘要里也不会带注入块
  const turns = lib.readWireTurns(dir, { maxTurns: 4 });
  const second = turns.find((turn) => String(turn.turnId) === '2');
  assert.equal(second.user, '把控制台历史会话列表的标题补全\n第二行要求');
  assert.ok(!JSON.stringify(turns).includes('hook_result'));
  assert.ok(!JSON.stringify(turns).includes('system-reminder'));
});

// ---------------------------------------------------------------------------
// 5. applyStreamEvent 不再把读源码误报为拦截
// ---------------------------------------------------------------------------

const toolCall = (id, name, args = '{}') => ({ role: 'assistant', tool_calls: [{ id, function: { name, arguments: args } }] });
const numberedSource = Array.from({ length: 40 }, (_, i) => `${i + 1}\tconst line = ${i}; // permission denied 权限拦截 was denied by permission policy`).join('\n');

test('读源码 / 长输出里的拒绝关键词不再误报 intercepted', () => {
  const progress = lib.createRunProgress();
  lib.applyStreamEvent(progress, toolCall('c1', 'Read', '{"path":"src/app.js"}'));
  lib.applyStreamEvent(progress, { role: 'tool', tool_call_id: 'c1', content: numberedSource });
  assert.equal(progress.intercepted, false);
  assert.deepEqual(progress.interceptions, []);

  // 只有 3 行、但带行号的文件内容同样不算拦截
  const short = lib.createRunProgress();
  lib.applyStreamEvent(short, toolCall('c2', 'Grep', '{"pattern":"denied"}'));
  lib.applyStreamEvent(short, { role: 'tool', tool_call_id: 'c2', content: '1\tpermission denied\n2\t权限拦截\n3\twas denied by permission policy' });
  assert.equal(short.intercepted, false);

  // 只读工具的短消息也不算（未标记错误时）
  const readOnly = lib.createRunProgress();
  lib.applyStreamEvent(readOnly, toolCall('c3', 'TodoList'));
  lib.applyStreamEvent(readOnly, { role: 'tool', tool_call_id: 'c3', content: 'Tool Read matches a sensitive-file pattern' });
  assert.equal(readOnly.intercepted, false);
  lib.applyStreamEvent(readOnly, toolCall('quoted', 'Read'));
  lib.applyStreamEvent(readOnly, { role: 'tool', tool_call_id: 'quoted',
    content: '1\tTool "Read" failed to resolve execution: "/test/.env" matches a sensitive-file pattern (env / credential / SSH key). Access is blocked to protect secrets.' });
  assert.equal(readOnly.intercepted, false);

  // 非只读工具的长输出（命令输出里含关键词）也不算
  const long = lib.createRunProgress();
  lib.applyStreamEvent(long, toolCall('c4', 'Bash', '{"command":"cat log"}'));
  lib.applyStreamEvent(long, { role: 'tool', tool_call_id: 'c4', content: `${'x'.repeat(600)} was denied by permission policy` });
  assert.equal(long.intercepted, false);
});

test('真正的权限拒绝仍然记录 intercepted', () => {
  const progress = lib.createRunProgress();
  lib.applyStreamEvent(progress, toolCall('b1', 'Bash', '{"command":"rm -rf /"}'));
  lib.applyStreamEvent(progress, { role: 'tool', tool_call_id: 'b1', content: 'Tool Bash needs approval, but nobody can approve it in a non-interactive run.' });
  assert.equal(progress.intercepted, true);
  assert.equal(progress.interceptions.length, 1);
  assert.equal(progress.interceptions[0].toolName, 'Bash');
  assert.equal(progress.interceptions[0].toolCallId, 'b1');

  // 事件明确标记错误时，即使内容很长、工具只读也算拦截
  const explicit = lib.createRunProgress();
  lib.applyStreamEvent(explicit, toolCall('r1', 'Read'));
  lib.applyStreamEvent(explicit, { role: 'tool', tool_call_id: 'r1', is_error: true, content: `${'y'.repeat(800)} was denied by permission policy` });
  assert.equal(explicit.intercepted, true);
  assert.equal(explicit.interceptions[0].toolName, 'Read');

  // 没有 tool_call_id 对应关系时，短消息 + 命中拒绝话术仍算拦截
  const orphan = lib.createRunProgress();
  lib.applyStreamEvent(orphan, { role: 'tool', tool_call_id: 'unknown', content: 'Nobody can answer questions in a non-interactive run.' });
  assert.equal(orphan.intercepted, true);
});

// ---------------------------------------------------------------------------
// 3. 状态文件锁：持锁进程存活不接管、解锁不误删他人锁
// ---------------------------------------------------------------------------

const ageLock = (lockPath, ms) => {
  const when = (Date.now() - ms) / 1000;
  fs.utimesSync(lockPath, when, when);
};

test('withFileLock 写入 <pid>:<token>，正常释放', () => {
  const lockPath = path.join(temp, 'normal.lock');
  let seen = '';
  const result = lib.withFileLock(lockPath, () => {
    seen = fs.readFileSync(lockPath, 'utf8');
    return 'done';
  });
  assert.equal(result, 'done');
  assert.match(seen, new RegExp(`^${process.pid}:\\S+\\n$`));
  assert.equal(fs.existsSync(lockPath), false);
});

test('withFileLock 持锁进程仍存活时不接管（哪怕已超过 staleMs）', () => {
  const lockPath = path.join(temp, 'alive.lock');
  const content = `${process.pid}:holder-token\n`;
  fs.writeFileSync(lockPath, content);
  ageLock(lockPath, 10000); // 超过 staleMs，但未超过硬上限 max(staleMs*6, 30000)
  let ran = false;
  assert.throws(
    () => lib.withFileLock(lockPath, () => { ran = true; }, { timeoutMs: 150, staleMs: 1000 }),
    (error) => error.code === 'LOCK_TIMEOUT',
  );
  assert.equal(ran, false);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), content, '活着的持有者的锁不能被删');
});

test('withFileLock 持有者已死时接管残留锁', () => {
  const deadPid = 999999;
  assert.equal(lib.isPidAlive(deadPid), false, '夹具 PID 必须确实不存在');
  const lockPath = path.join(temp, 'dead.lock');
  fs.writeFileSync(lockPath, `${deadPid}:dead-token\n`);
  ageLock(lockPath, 10000);
  let ran = false;
  const result = lib.withFileLock(lockPath, () => { ran = true; return 'took-over'; }, { timeoutMs: 500, staleMs: 1000 });
  assert.equal(result, 'took-over');
  assert.equal(ran, true);
  assert.equal(fs.existsSync(lockPath), false);
});

test('withFileLock 释放时不误删已被他人接管的锁', () => {
  const lockPath = path.join(temp, 'takeover.lock');
  lib.withFileLock(lockPath, () => {
    // 临界区内另一个进程接管了这把锁
    fs.writeFileSync(lockPath, '4242:other-token\n');
    return true;
  });
  assert.equal(fs.readFileSync(lockPath, 'utf8'), '4242:other-token\n');
  if (fs.existsSync(lockPath)) fs.renameSync(lockPath, `${lockPath}.retired`);
});

// ---------------------------------------------------------------------------
// 3.2 / 4. reconcileRuns：耗时计算在锁外，短锁合并写回
// ---------------------------------------------------------------------------

function seedRun(overrides = {}) {
  const runId = overrides.runId || `run-${Math.random().toString(16).slice(2, 8)}`;
  const status = lib.readStatus();
  status.runs[runId] = {
    runId,
    convId: null,
    workspace: path.join(temp, 'ws'),
    status: 'running',
    step: '运行中',
    pid: 999999,
    pgid: 999999,
    supervisorPid: 999998,
    startedAt: Date.now() - 5000,
    updatedAt: Date.now() - 1000,
    finishedAt: null,
    logFile: path.join(temp, `${runId}.stream.jsonl`),
    git: { isRepo: false, statusBefore: '', status: '', diffStat: '', changedFiles: [] },
    logs: [],
    steps: [],
    ...overrides,
  };
  lib.syncActiveRun(status);
  lib.writeStatusAtomic(status);
  return status.runs[runId];
}

test('补采时保留已记录的错误与实际送达的超时信号', () => {
  const run = { workspace: temp, stopSignaledAt: Date.now() };
  assert.equal(lib.finalizeOrphan({ ...run, cliErrorLine: 'error: offline' }).status, 'failed');
  assert.equal(lib.finalizeOrphan({ ...run, apiError: { message: 'offline' } }).status, 'failed');
  assert.equal(lib.finalizeOrphan({ workspace: temp, timeoutReason: 'total', timeoutSignaledAt: Date.now() }).status, 'timeout');
});

test('reconcileRuns 收口监督进程已退出的任务，且不会抢活着的锁', () => {
  const completedLog = path.join(temp, 'completed.stream.jsonl');
  fs.writeFileSync(completedLog, [
    JSON.stringify({ role: 'meta', type: 'system.version', version: 'fake 1.0' }),
    JSON.stringify({ role: 'assistant', content: '已完成' }),
    JSON.stringify({ role: 'meta', type: 'session.resume_hint', session_id: 'session_fake' }),
  ].join('\n'));
  const run = seedRun({ logFile: completedLog });

  const changed = lib.reconcileRuns();
  assert.deepEqual(changed.map((item) => item.runId), [run.runId]);
  const after = lib.readStatus();
  assert.equal(after.runs[run.runId].status, 'done');
  assert.equal(after.runs[run.runId].sessionId, 'session_fake');
  assert.equal(after.runs[run.runId].finalMessage, '已完成');
  assert.equal(after.activeRun, null);
  assert.equal(after.lastRun.runId, run.runId);
  assert.deepEqual(lib.reconcileRuns(), [], '已收口的任务不会重复收口');

  // 监督进程还活着：不动
  const alive = seedRun({ runId: 'run-alive', pid: process.pid, supervisorPid: process.pid, logFile: completedLog });
  assert.deepEqual(lib.reconcileRuns(), []);
  assert.equal(lib.readStatus().runs['run-alive'].status, 'running');
  assert.equal(alive.runId, 'run-alive');

  // 状态文件锁被活着的进程持有时：不接管、不破坏，返回空
  const orphan = seedRun({ runId: 'run-locked', logFile: completedLog });
  const lockPath = lib.paths().statusLock;
  const lockContent = `${process.pid}:live-token\n`;
  fs.writeFileSync(lockPath, lockContent);
  ageLock(lockPath, 10000);
  try {
    assert.deepEqual(lib.reconcileRuns(), []);
    assert.equal(fs.readFileSync(lockPath, 'utf8'), lockContent);
    assert.equal(lib.readStatus().runs['run-locked'].status, 'running');
  } finally {
    if (fs.existsSync(lockPath)) fs.renameSync(lockPath, `${lockPath}.retired`);
  }
  assert.ok(orphan.runId);
});


test('未配置权限时默认为 auto，显式保存的 yolo 仍保留', () => {
  const status = lib.emptyStatus();
  const workspace = path.join(temp, 'permission-default');
  assert.equal(lib.DEFAULT_PERMISSION, 'auto');
  assert.equal(lib.getWorkspaceDefault(status, workspace).permissionMode, 'auto');
  lib.setWorkspaceDefault(status, workspace, { permissionMode: 'yolo' });
  assert.equal(lib.getWorkspaceDefault(status, workspace).permissionMode, 'yolo');
});

test('历史思考档位按 profile.bind 和 config.update 的先后计算', () => {
  const dir = path.join(temp, 'thinking-history');
  fs.mkdirSync(path.join(dir, 'agents/main'), { recursive: true });
  const wire = path.join(dir, 'agents/main/wire.jsonl');
  const events = [{ type: 'profile.bind', thinkingEffort: 'high' }, { type: 'config.update', thinkingLevel: 'off' }];
  fs.writeFileSync(wire, events.map(JSON.stringify).join('\n'));
  assert.equal(lib.readSessionThinkingEffort(dir), 'off');
  assert.ok(lib.effortIsolationReason({ config: {}, model: { providerType: 'kimi' }, version: '2.9.0', sessionDir: dir }));
  fs.appendFileSync(wire, '\n' + JSON.stringify({ type: 'profile.bind', thinkingEffort: 'low' }));
  assert.equal(lib.readSessionThinkingEffort(dir), 'low');
});

test('流式事件带空 tool_calls 时保留最终回复', () => {
  const progress = lib.createRunProgress();
  lib.applyStreamEvent(progress, { role: 'assistant', content: '最终回复', tool_calls: [] });
  assert.equal(progress.finalMessage, '最终回复');
  assert.equal(progress.toolCalls, 0);
});

test('任务副本只改思考档位及指定模型默认值，兼容常用 TOML 写法', () => {
  const name = 'kimi-code/k3';
  const template = CONFIG.slice(CONFIG.indexOf('[providers')) + '\ndefault_effort = "high"\n';
  const example = 'memo = """\n[thinking]\neffort = "high"\n"""\n';
  for (const value of ['', '[thinking]\nenabled = true', '[thinking] # keep\neffort = "high" # keep',
      'thinking = { enabled = true }', 'thinking = {effort = "high"}', 'thinking = {}', 'thinking.enabled = true', 'thinking.effort = "high"']) {
    const input = example + value + '\n' + template;
    const result = lib.taskConfigText(input, name, 'low');
    assert.ok(result.includes(example), value);
    const doc = lib.parseToml(result);
    assert.equal(doc.thinking.effort, 'low', value);
    assert.equal(doc.models[name].default_effort, 'low');
    assert.equal(doc.models['MiniMax/MiniMax-M4'].default_effort, 'high');
    if (value.includes('# keep')) assert.ok(result.includes('effort = "low" # keep'));
  }
  assert.throws(() => lib.taskConfigText(CONFIG, name, 'bogus'));
  assert.throws(() => lib.taskConfigText(CONFIG.replace('enabled = true', 'enabled = false'), name, 'low'));
});

test('Git 任务摘要识别首次提交；缺少基线 HEAD 的旧状态不把已有文件计入任务', () => {
  const repo = path.join(temp, 'git-first-commit');
  const project = path.join(repo, 'project');
  fs.mkdirSync(project, { recursive: true });
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  git('init', '-q');
  const before = lib.gitSnapshot(project);
  assert.equal(before.head, null);
  fs.writeFileSync(path.join(repo, 'outside.txt'), 'outside');
  fs.writeFileSync(path.join(project, '新 文件.txt'), 'inside');
  git('add', '.');
  git('commit', '-qm', 'first');
  const after = lib.gitSnapshot(project);
  assert.deepEqual(lib.summarizeRunGit(project, before, after).changedFiles, ['新 文件.txt']);
  assert.deepEqual(lib.summarizeRunGit(project, { statusBefore: '' }, after).changedFiles, []);
  assert.deepEqual(lib.finalizeOrphan({ workspace: project, git: { ...before, statusBefore: '' } }).git.changedFiles, ['新 文件.txt']);
});

test('同 ID 跨供应商、缺少历史、用量别名和真实提供方冲突都不会误续聊', () => {
  const dir = path.join(temp, 'routes');
  fs.mkdirSync(path.join(dir, 'agents/main'), { recursive:true });
  const local = { alias:'local/q', provider:'local', model:'same', providerType:'openai', isLocal:true };
  const cloud = { ...local, alias:'cloud/q', provider:'cloud', isLocal:false };
  const config = { models:[cloud, local] };
  const write = events => fs.writeFileSync(path.join(dir,'agents/main/wire.jsonl'),events.map(JSON.stringify).join('\n'));
  const check = target => lib.checkSessionModelCompat(dir,target.alias,config);
  const reply = { type:'turn.ended',replyModel:{ model:'same', provider:'openai' } };
  assert.equal(check(cloud).ok, false);
  write([reply]);
  assert.equal(check(cloud).ok, false);
  write([{ type:'profile.bind', modelAlias:local.alias },reply]);
  assert.equal(check(local).ok, true);
  assert.equal(check(cloud).switchesCloudLocal, true);
  write([{type:'profile.bind',modelAlias:cloud.alias},{type:'usage.record',usageScope:'turn',model:local.alias},reply]);
  assert.equal(check(cloud).ok, false);
  assert.equal(check(local).ok, true);
  write([{type:'usage.record',model:cloud.alias},{ ...reply,replyModel:{model:'same',provider:'local'} }]);
  assert.equal(check(cloud).ok, false);
  assert.equal(check(local).ok, false);
});

test('续时按对话、目录、任务、原期限做原子校验；心跳不算进展', () => {
  const now=Date.now();
  const run = {runId:'x',convId:'conv-a',workspace:temp,startedAt:now-1000,status:'running',
    deadlineAt:now+60000,supervisorPid:process.pid,idleMs:3000,updatedAt:now};
  const state={runs:{x:run}};
  const extend=(id='conv-a', dir=temp, key='x', expected=now+60000)=>lib.extendDeadline(state,id,dir,key,expected,now);
  assert.equal(lib.runDeadline(run).at,now+2000);
  assert.throws(()=>extend('conv-b'));
  assert.throws(()=>extend('conv-a',path.join(temp,'sub')));
  assert.throws(()=>extend('conv-a',temp,'y'));
  assert.equal(extend(),now+960000);
  assert.equal(lib.runDeadline(run).at,now+902000);
  assert.throws(()=>extend());
  run.stopRequested=true;
  assert.throws(()=>extend('conv-a',temp,'x',run.deadlineAt));
});

test('慢速 Tower 验收超过 30 秒仍不可抢占存活进程的状态锁', () => {
  const file = path.join(temp, 'slow-review.lock');
  fs.writeFileSync(file, process.pid + ':review');
  ageLock(file, 65000);
  assert.throws(() => lib.withFileLock(file, () => {}, { timeoutMs: 30 }), { code: 'LOCK_TIMEOUT' });
  assert.equal(fs.readFileSync(file, 'utf8'), process.pid + ':review');
});

test('监督进程提前退出后从同一 Tower 快照补回验收结果，拒绝错配记录', () => {
  const run = seedRun({ runId: 'run-after-exit', towerKey: 'run-first', execution: 'tower', sessionId: 'session_fixture' });
  const dir = path.join(lib.paths().stateHome, 'antigravity-teams', run.runId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(run.logFile, JSON.stringify({ type: 'session.resume_hint', session_id: run.sessionId }));
  const delivery = { files: ['sample.txt'], tip: 'a'.repeat(40), blocked: false };
  const save = sessionId => fs.writeFileSync(path.join(dir, 'team.json'), JSON.stringify({
    runId: run.runId, execution: 'tower', sessionId, startedAt: run.startedAt, finishedAt: Date.now(), delivery,
    tasks: [], missions: [], interactions: [],
  }));
  save('session_elsewhere');
  assert.ok(!lib.finalizeOrphan(run).delivery);
  save(run.sessionId);
  const recovered = lib.finalizeOrphan(run);
  assert.equal(recovered.status, 'done');
  assert.equal(recovered.delivery?.tip, delivery.tip);
  assert.match(recovered.step, /验收/);
  assert.equal(recovered.delivery.workspace, path.join(lib.paths().stateHome, 'antigravity-tower', run.towerKey));
});

test('已存在的状态文件损坏时拒绝写入，保留原文供恢复', () => {
  const previous = process.env.KIMI_COLLABORATOR_STATE_HOME;
  process.env.KIMI_COLLABORATOR_STATE_HOME = fs.mkdtempSync(path.join(temp, 'broken-'));
  try {
    assert.deepEqual(lib.readStatus(), lib.emptyStatus());
    for (const data of ['{"runs":', 'null', '{"runs":[]}', '{"conversations":"bad"}', '{"runs":{"abc":null}}', '{"schemaVersion":99,"runs":{}}']) {
      fs.writeFileSync(lib.paths().status, data);
      assert.throws(() => lib.updateStatus(s => { s.runs.next = {}; }), /状态文件/);
      assert.equal(fs.readFileSync(lib.paths().status, 'utf8'), data);
    }
  } finally { process.env.KIMI_COLLABORATOR_STATE_HOME = previous; }
});

test('一次性普通任务不把原项目会话写进 Tower 绑定', () => {
  const state = lib.emptyStatus(), convId = 'conv-override';
  const binding = lib.setConversation(state, convId, { execution: 'tower', towerRunId: 'run-tower', sessionId: null });
  lib.syncRunBinding(state, { convId, execution: 'normal', bindingRevision: binding.revision, sessionId: 'session_normal' });
  assert.equal(state.conversations[convId].sessionId, null);
  assert.equal(state.conversations[convId].towerRunId, 'run-tower');
});

test('父进程的 Git 目录、索引或工作树不能把改动统计指向另一个项目', () => {
  const a = fs.mkdtempSync(path.join(temp, 'repo-a-'));
  const b = fs.mkdtempSync(path.join(temp, 'repo-b-'));
  for (const cwd of [a, b]) assert.equal(spawnSync('git', ['init', '-q'], { cwd }).status, 0);
  fs.writeFileSync(path.join(a, 'own'), 'a');
  fs.writeFileSync(path.join(b, 'other'), 'b');
  const old = process.env;
  try {
    process.env = { ...old, GIT_DIR: path.join(b, '.git'), GIT_WORK_TREE: b, GIT_INDEX_FILE: path.join(b, '.git/index') };
    const summary = lib.gitSnapshot(a);
    assert.equal(summary.isRepo, true);
    assert.deepEqual(lib.parseGitStatus(summary.status).map(x => x.path), ['own']);
  } finally { process.env = old; }
});

test('Git 状态读取失败不能声称零改动或把原本的脏文件算成已删除', () => {
  const repo = fs.mkdtempSync(path.join(temp, 'git-broken-'));
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
  fs.writeFileSync(path.join(repo, 'keep'), 'draft');
  const before = lib.gitSnapshot(repo);
  fs.writeFileSync(path.join(repo, '.git/index'), 'incomplete');
  const after = lib.gitSnapshot(repo);
  assert.equal(after.statusUnavailable, true);
  assert.equal(lib.summarizeRunGit(repo, before, after).statusUnavailable, true);
  assert.deepEqual(lib.summarizeRunGit(repo, before, after).changedFiles, []);
  assert.equal(lib.summarizeRunGit(repo, after, before).statusUnavailable, true);
});
