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
  if (temp && spawnSync('trash', [temp]).status !== 0) console.error(`temporary fixtures retained: ${temp}`);
});

const write = (name, text) => {
  const file = path.join(temp, name);
  fs.writeFileSync(file, text);
  return file;
};

// ---------------------------------------------------------------------------
// 1. 思考档位：解析 + 安全局部更新 config.toml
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

test('setConfigThinkingEffort 只改 [thinking].effort 一行，其余逐字保留', () => {
  const configPath = write('update-existing.toml', CONFIG);
  const result = lib.setConfigThinkingEffort('max', configPath, { supportEfforts: ['low', 'high', 'max'] });
  assert.deepEqual({ ok: result.ok, changed: result.changed, effort: result.effort }, { ok: true, changed: true, effort: 'max' });
  const text = fs.readFileSync(configPath, 'utf8');
  assert.equal(text, CONFIG.replace('effort = "high"   # 全局当前档位', 'effort = "max"   # 全局当前档位'));
  assert.equal(lib.readConfigThinkingEffort(configPath), 'max');
  assert.equal(fs.existsSync(`${configPath}.lock`), false, '锁文件必须释放');
  // 幂等：同值再写一次不产生改动
  const again = lib.setConfigThinkingEffort('max', configPath, { supportEfforts: ['low', 'high', 'max'] });
  assert.equal(again.changed, false);
  assert.equal(fs.readFileSync(configPath, 'utf8'), text);
});

test('setConfigThinkingEffort 拒绝非法值、空值与不支持的模型，绝不触碰文件', () => {
  const configPath = write('update-reject.toml', CONFIG);
  const before = fs.readFileSync(configPath, 'utf8');
  const cases = [
    ['', ['low', 'high', 'max'], 'empty'],
    [undefined, ['low', 'high', 'max'], 'empty'],
    ['ultra', ['low', 'high', 'max'], 'not-allowed'],
    ['high', [], 'unsupported-model'],
    ['high', undefined, 'unsupported-model'],
    ['high" ]\neffort = "low', ['low', 'high', 'max'], 'empty'],
  ];
  for (const [effort, supportEfforts, reason] of cases) {
    const result = lib.setConfigThinkingEffort(effort, configPath, { supportEfforts });
    assert.equal(result.ok, false, `${String(effort)} 应被拒绝`);
    assert.equal(result.changed, false);
    assert.equal(result.reason, reason, `${String(effort)} 的拒绝原因`);
  }
  assert.equal(fs.readFileSync(configPath, 'utf8'), before);
  assert.equal(lib.setConfigThinkingEffort('high', path.join(temp, 'missing.toml'), { supportEfforts: ['high'] }).reason, 'missing-config');
});

test('setConfigThinkingEffort 在没有 [thinking] 段时安全追加', () => {
  // 文件顶部是根级键值对：顶部插入会把它们吞进 [thinking]，必须改为末尾追加
  const withRootKeys = write('append-root.toml', 'default_model = "kimi-code/k3"\n\n[models."kimi-code/k3"]\nmodel = "k3"\n');
  assert.equal(lib.setConfigThinkingEffort('low', withRootKeys, { supportEfforts: ['low', 'high'] }).changed, true);
  const appended = lib.parseKimiConfig({ configPath: withRootKeys });
  assert.equal(appended.defaultModel, 'kimi-code/k3');
  assert.equal(appended.thinkingEffort, 'low');
  assert.equal(appended.models.length, 1);

  // 文件第一个有效行就是表头：顶部追加是安全的
  const tableFirst = write('append-top.toml', '# 只有注释\n[models."kimi-code/k3"]\nmodel = "k3"\n');
  assert.equal(lib.setConfigThinkingEffort('high', tableFirst, { supportEfforts: ['low', 'high'] }).changed, true);
  const text = fs.readFileSync(tableFirst, 'utf8');
  assert.ok(text.startsWith('[thinking]\nenabled = true\neffort = "high"\n\n'), text.slice(0, 80));
  assert.equal(lib.parseKimiConfig({ configPath: tableFirst }).defaultModel, null);

  // 段存在但没有 effort 行：紧跟表头插入
  const noEffort = write('append-in-section.toml', '[thinking]\nenabled = true\n\n[models."kimi-code/k3"]\nmodel = "k3"\n');
  assert.equal(lib.setConfigThinkingEffort('low', noEffort, { supportEfforts: ['low'] }).changed, true);
  const parsed = lib.parseKimiConfig({ configPath: noEffort });
  assert.equal(parsed.thinking.enabled, true);
  assert.equal(parsed.thinkingEffort, 'low');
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
