import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runner = path.join(root, 'skills/kimi/scripts/run-kimi.mjs');
let temp, current, other, home, state, configPath, env, server, base;
const model = 'kimi-code/k3.1-pro';
const effortModel = 'kimi-code/k3-effort';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

before(async () => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-console-regression-'));
  home = path.join(temp, 'home'); state = path.join(temp, 'state');
  current = path.join(temp, 'current'); other = path.join(temp, 'other');
  for (const dir of [home, state, current, other]) fs.mkdirSync(dir, { recursive: true });
  configPath = path.join(home, 'config.toml');
  // 保留注释与其它字段：思考档位相关回归依赖它们原样不变
  fs.writeFileSync(configPath, `# 回归夹具\ndefault_model = "${model}"\ndefault_permission_mode = "auto"\n\n[thinking]\nenabled = true\neffort = "high"   # 全局当前档位\n\n[providers.kimi-code]\nbase_url = "https://example.invalid"\n\n[models."${model}"]\nprovider = "kimi-code"\nmodel = "fake"\n\n[models."${effortModel}"]\nprovider = "kimi-code"\nmodel = "fake-effort"\nsupport_efforts = ["low", "high", "xhigh"]\ndefault_effort = "high"\n`);
  const sessions = [
    { id: 'current', title: 'Current', workDir: current },
    { id: 'other', title: 'Other', projectWorkDir: other },
    { id: 'unknown', title: 'Unknown' },
    // 无标题会话：wire.jsonl 的第一条用户消息就是它的兜底展示标题
    { id: 'untitled', title: '', lastPrompt: '', workDir: other, wirePrompt: '  第一段用户消息\n\n第二段   用户消息  ' + '补'.repeat(120) },
    // 既无标题也读不到 wire.jsonl：后端不编造，前端退回显示会话 ID
    { id: 'blank', title: '', lastPrompt: '', workDir: other, noWire: true },
  ];
  for (const s of sessions) {
    s.sessionDir = path.join(home, 'sessions', 'fixtures', s.id);
    const dir = path.join(s.sessionDir, 'agents/main'); fs.mkdirSync(dir, { recursive: true });
    if (s.noWire) continue;
    const events = [
      { type: 'turn.prompt', turnId: 1, time: 1, origin: { kind: 'user' }, input: [{ type: 'text', text: s.wirePrompt || '用户第一段\n\n用户第二段' }] },
      { type: 'context.append_loop_event', time: 2, event: { turnId: 1, type: 'content.part', part: { type: 'text', text: '助手第一段\n\n助手第二段' } } },
      { type: 'context.append_loop_event', time: 3, event: { turnId: 1, type: 'content.part', part: { type: 'text', text: '助手第三段' } } },
    ];
    fs.writeFileSync(path.join(dir, 'wire.jsonl'), events.map(JSON.stringify).join('\n'));
  }
  const fixture = path.join(temp, 'sessions.json'); fs.writeFileSync(fixture, JSON.stringify(sessions));
  const fake = path.join(temp, 'fake-kimi');
  fs.writeFileSync(fake, `#!/usr/bin/env node\nconst fs = require('fs');\nif (process.argv[2] === 'session' && process.argv[3] === 'list') console.log(fs.readFileSync(process.env.FAKE_SESSIONS, 'utf8'));\nelse if (process.argv.includes('--version')) console.log('fake 1.0');\nelse if (process.argv.includes('--help')) console.log('--yolo --auto');\nelse if (process.argv[2] === 'doctor') console.log('OK');\nelse process.exit(1);\n`, { mode: 0o755 });
  env = { ...process.env, KIMI_CODE_HOME: home, KIMI_COLLABORATOR_STATE_HOME: state, KIMI_BIN: fake, FAKE_SESSIONS: fixture, KIMI_CONSOLE_STANDALONE: '1' };
  const socket = net.createServer(); await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port; await new Promise((resolve) => socket.close(resolve));
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [path.join(root, 'sidecars/kimi-console/server.mjs')], { cwd: root, env: { ...env, PORT: String(port) }, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/healthz')).ok) return; } catch {} await wait(50); }
  throw new Error('test server failed to start');
});
after(async () => {
  if (server && server.exitCode === null) { server.kill(); await new Promise((resolve) => server.once('exit', resolve)); }
  if (temp) { const result = spawnSync('trash', [temp]); if (result.status !== 0) console.error(`temporary fixtures retained: ${temp}`); }
});
async function api(route, body) {
  const response = await fetch(base + route, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  return { status: response.status, data: await response.json() };
}
const params = (workspace, extra = {}) => ({ workspace, convId: 'conv-regression', model, permissionMode: 'auto', ...extra });

// 直接摆状态文件：模拟不同对话归属的任务（pid 用测试进程自身，保证“监督进程仍存活”）
const statusFile = () => path.join(state, 'antigravity-kimi-status.json');
function writeState(mutate) {
  const current = fs.existsSync(statusFile()) ? JSON.parse(fs.readFileSync(statusFile(), 'utf8')) : { schemaVersion: 1, updatedAt: 0, workspaceDefaults: {}, conversations: {}, runs: {}, activeRun: null, lastRun: null, cliCapabilities: null };
  mutate(current);
  fs.writeFileSync(statusFile(), JSON.stringify(current, null, 2));
  return current;
}
const liveRun = (runId, convId, overrides = {}) => ({
  runId, convId, workspace: current, projectName: 'current', model, status: 'running', step: '运行中',
  pid: process.pid, pgid: process.pid, supervisorPid: process.pid,
  startedAt: Date.now() - 1000, updatedAt: Date.now(), finishedAt: null, logs: [], steps: [], git: {},
  ...overrides,
});
const statusQuery = (convId) => '/api/status?' + new URLSearchParams({ workspace: current, convId });

test('sessions filtering, cross-project bind and handoff normalize all paragraphs', async () => {
  const q = new URLSearchParams({ workspace: current, all: '0' });
  assert.deepEqual((await api('/api/sessions?' + q)).data.sessions.map((s) => s.id), ['current']);
  q.set('all', '1'); const list = (await api('/api/sessions?' + q)).data.sessions;
  assert.deepEqual(new Set(list.map((s) => s.id)), new Set(['current', 'other', 'unknown', 'untitled', 'blank']));
  assert.equal(list.find((s) => s.id === 'other').workDirExists, true);
  assert.equal(list.find((s) => s.id === 'unknown').workDirExists, false);
  const bind = await api('/api/bind', params(other, { sessionId: 'other', forceResume: true }));
  assert.equal(bind.status, 200, JSON.stringify(bind.data));
  assert.deepEqual(bind.data.notices, []); assert.deepEqual(bind.data.warnings, []);
  for (const fragment of ['用户第一段', '用户第二段', '助手第一段', '助手第二段', '助手第三段']) assert.ok(bind.data.message.includes(fragment), fragment);
  assert.doesNotMatch(bind.data.message, /\n\s*\n/);
  const handoff = await api('/api/handoff', params(other, { sessionId: 'other' }));
  assert.equal(handoff.status, 200, JSON.stringify(handoff.data));
  for (const fragment of ['用户第一段', '用户第二段', '助手第一段', '助手第二段', '助手第三段']) assert.ok(handoff.data.message.includes(fragment), fragment);
  assert.doesNotMatch(handoff.data.message, /\n\s*\n/);
  assert.equal(handoff.data.packet.text, handoff.data.message);
});

test('无标题会话从 wire.jsonl 提取首句摘要，有标题的会话不被覆盖', async () => {
  const list = (await api('/api/sessions?' + new URLSearchParams({ workspace: current, all: '1' }))).data.sessions;
  const untitled = list.find((s) => s.id === 'untitled');
  assert.equal(untitled.title, '', '标题本身保持为空');
  assert.equal(untitled.summaryFromWire, true);
  // 换行与多余空白被折叠，并截断到约 48 字（超出部分以 … 结尾）
  assert.ok(untitled.lastPrompt.startsWith('第一段用户消息 第二段 用户消息'), untitled.lastPrompt);
  assert.doesNotMatch(untitled.lastPrompt, /[\n\r\t]| {2,}/);
  assert.equal(untitled.lastPrompt.length, 49, untitled.lastPrompt);
  assert.ok(untitled.lastPrompt.endsWith('…'));

  // 有标题的会话一律不读 wire.jsonl，也不覆盖已有内容
  const titled = list.find((s) => s.id === 'current');
  assert.equal(titled.title, 'Current');
  assert.equal(titled.lastPrompt, '');
  assert.equal('summaryFromWire' in titled, false);
  const other = list.find((s) => s.id === 'other');
  assert.equal(other.title, 'Other');
  assert.equal(other.lastPrompt, '');

  // 读不到 wire.jsonl 时不编造：前端会退回显示会话 ID
  const blank = list.find((s) => s.id === 'blank');
  assert.equal(blank.title, '');
  assert.equal(blank.lastPrompt, '');
  assert.equal('summaryFromWire' in blank, false);

  // 搜索也能命中补出来的摘要
  const searched = (await api('/api/sessions?' + new URLSearchParams({ workspace: current, all: '1', q: '第一段用户消息' }))).data.sessions;
  assert.deepEqual(searched.map((s) => s.id), ['untitled']);
});

test('explicitly empty sessionId does not inherit an old binding in handoff', async () => {
  const bind = await api('/api/bind', params(other, { sessionId: 'other', forceResume: true }));
  assert.equal(bind.status, 200, JSON.stringify(bind.data));
  assert.equal(bind.data.binding.sessionTitle, 'Other');
  assert.equal(bind.data.binding.model, model);
  const handoff = await api('/api/handoff', params(other, { sessionId: '' }));
  assert.equal(handoff.status, 200, JSON.stringify(handoff.data));
  assert.equal(handoff.data.packet.title, '新开独立会话');
  assert.deepEqual(handoff.data.packet.summary.turns, []);
  assert.equal(handoff.data.packet.summary.lastModel, null);
  for (const fragment of ['Other', model, '用户第一段', '用户第二段', '助手第一段', '助手第二段', '助手第三段']) {
    assert.ok(!JSON.stringify(handoff.data).includes(fragment), `unexpected old session content: ${fragment}`);
  }
});

test('API preserves blocked data and object error details', async () => {
  const blocked = await api('/api/bind', params(current, { sessionId: 'other' }));
  assert.equal(blocked.status, 400); assert.equal(blocked.data.blocked.code, 'SESSION_WORKDIR_MISMATCH');
  assert.ok(blocked.data.blocked.message); assert.ok(blocked.data.blocked.hint);
  assert.deepEqual(blocked.data.data.blocked, blocked.data.blocked);
  assert.ok(blocked.data.error.includes(blocked.data.blocked.message));
  const objectError = await api('/api/bind', params(current, { permissionMode: '--model' }));
  assert.equal(objectError.status, 400); assert.equal(objectError.data.data.error.code, 'USAGE');
  assert.ok(objectError.data.error.includes(objectError.data.data.error.message));
  assert.ok(objectError.data.error.includes(objectError.data.data.error.hint));
  assert.doesNotMatch(objectError.data.error, /\[object Object\]/);
});

test('show-session reports workDir, projectWorkDir, then unknown', () => {
  for (const [id, expected] of [['current', current], ['other', other], ['unknown', '未知']]) {
    const proc = spawnSync(process.execPath, [runner, 'show-session', id], { env, encoding: 'utf8' });
    assert.equal(proc.status, 0, proc.stderr); assert.ok(JSON.parse(proc.stdout).transcript.includes(`工作目录：${expected}`));
  }
});

test('browser clears selected and rejected before pending and failed requests', async (t) => {
  if (!process.env.PLAYWRIGHT_CORE || !process.env.CHROME_PATH) return t.skip('set PLAYWRIGHT_CORE and CHROME_PATH to run browser regression');
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript((workspace) => { window.sidecar = { conversationId: 'regression', getWorkspaceUris: async () => [new URL('file://' + workspace).href], fetch: window.fetch.bind(window), agent: { sendMessage: async () => {} } }; }, current);
  let hold = false, fail = false, mismatch = false, release;
  const posts = [];
  const sessionRow = (id) => page.locator(`#sessions .session[data-session-id="${id}"]`);
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/sessions' && hold && url.searchParams.get('all') === '0') {
      await new Promise((resolve) => { release = resolve; });
      if (fail) return route.fulfill({ status: 500, json: { ok: false, error: '模拟失败' } });
    }
    if (url.pathname === '/api/sessions' && mismatch) {
      const response = await route.fetch(); const body = await response.json();
      for (const s of body.sessions) if (s.id === 'other') s.lastModel = { known: true, alias: 'different/model' };
      return route.fulfill({ response, json: body });
    }
    if (['/api/bind', '/api/handoff'].includes(url.pathname)) { posts.push(route.request().postDataJSON()); return route.fulfill({ json: { ok: true, message: 'done' } }); }
    return route.continue();
  });
  await page.goto(base); await page.waitForSelector('#sessions .session');
  // 等首轮状态画完（会话列表在加载选项后就有占位项，工作区要等第一次轮询）
  await page.waitForFunction(() => document.getElementById('workspace').textContent.startsWith('当前工作目录：'));
  // 新文案与默认隐藏的「强制续聊」
  assert.equal(await page.locator('details > summary').first().textContent(), 'Kimi 历史会话');
  assert.equal(await page.locator('#showAll').locator('..').textContent().then((t) => t.trim()), '显示其他目录的 Kimi 会话');
  assert.match(await page.locator('#workspace').textContent(), /^当前工作目录：/);
  assert.equal(await page.locator('#sessions .session').first().textContent(), '新开独立会话不带历史记忆，从零开始');
  assert.equal(await page.locator('#forceRow').isVisible(), false, '没有跨模型提示时「强制续聊」应隐藏');
  await page.locator('#showAll').check(); await sessionRow('other').waitFor();
  await sessionRow('other').click();
  hold = true; await page.locator('#showAll').uncheck();
  assert.equal(await sessionRow('other').count(), 0);
  await page.locator('#apply').click(); await page.waitForTimeout(100);
  assert.equal(posts.at(-1).sessionId, ''); assert.equal(posts.at(-1).workspace, current);
  fail = true; release(); await page.getByText('模拟失败').waitFor();
  await page.locator('#handoff').click(); await page.waitForTimeout(100); assert.equal(posts.at(-1).sessionId, '');
  hold = false; fail = false; await page.locator('#showAll').check(); await sessionRow('other').waitFor();
  // A mismatch parks the choice in rejected; hiding it must prevent force-resume from restoring it.
  mismatch = true;
  await page.locator('#showAll').uncheck(); await page.locator('#showAll').check(); await sessionRow('other').waitFor();
  await sessionRow('other').click(); await page.getByText(/与当前模型不同/).waitFor();
  // 出现跨模型提示时「强制续聊」才露出来；勾选后即便提示消失也要保持可见
  await page.locator('#forceRow').waitFor({ state: 'visible' });
  await page.locator('#force').check();
  hold = true; release = undefined; await page.locator('#showAll').uncheck();
  for (let i = 0; i < 100 && !release; i++) await wait(10);
  assert.ok(release, 'the filtered request must be pending');
  await page.locator('#handoff').click(); await page.waitForTimeout(100); assert.equal(posts.at(-1).sessionId, '');
  const pendingResponse = page.waitForResponse((response) => response.url().includes('/api/sessions?') && response.url().includes('all=0'));
  release(); await pendingResponse;
});

test('控制台思考档位控件：按模型渲染、回填默认值、随模型切换、随应用提交', async (t) => {
  if (!process.env.PLAYWRIGHT_CORE || !process.env.CHROME_PATH) return t.skip('set PLAYWRIGHT_CORE and CHROME_PATH to run browser regression');
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  t.after(() => browser.close());
  // 干净的对话与项目记忆：不带任何绑定，档位应回填模型默认值
  writeState((s) => { s.conversations = {}; s.workspaceDefaults = {}; });
  const page = await browser.newPage();
  await page.addInitScript((workspace) => { window.sidecar = { conversationId: 'ui-effort', getWorkspaceUris: async () => [new URL('file://' + workspace).href], fetch: window.fetch.bind(window), agent: { sendMessage: async () => {} } }; }, current);
  const posts = [];
  await page.route('**/api/bind', async (route) => { posts.push(route.request().postDataJSON()); return route.fulfill({ json: { ok: true, message: 'done' } }); });
  const submit = async () => { const before = posts.length; await page.locator('#apply').click(); for (let i = 0; i < 200 && posts.length === before; i++) await wait(10); return posts.at(-1); };

  await page.goto(base);
  // 等首轮状态真正画完（健康检查可能耗时 2 秒）：初始化会把模型重置成绑定/项目记忆值
  await page.waitForFunction(() => { const text = document.getElementById('workspace').textContent; return !!text && !text.includes('正在获取'); });
  await page.waitForSelector('#effort input[type=radio]');
  // 默认模型不支持档位：控件禁用并提示
  assert.equal(await page.locator('#model').inputValue(), model);
  assert.equal(await page.locator('#effort input:not([disabled])').count(), 0);
  assert.equal(await page.locator('#effortHint').textContent(), '当前模型不支持切换思考档位');

  // 切到支持档位的模型：渲染全部可选项并回填 defaultEffort
  await page.locator('#model').selectOption(effortModel);
  assert.deepEqual(await page.locator('#effort label').allTextContents(), ['low', 'high', 'xhigh']);
  assert.equal(await page.locator('#effort input:checked').inputValue(), 'high');
  assert.equal(await page.locator('#effort input:not([disabled])').count(), 3);

  // 选档位后随「应用配置」一起提交
  await page.locator('#effort label').filter({ hasText: 'xhigh' }).click();
  assert.equal(await page.locator('#effort input:checked').inputValue(), 'xhigh');
  assert.equal((await submit()).effort, 'xhigh');

  // 切回不支持的模型：控件重新禁用，且不再提交档位
  await page.locator('#model').selectOption(model);
  assert.equal(await page.locator('#effort input:not([disabled])').count(), 0);
  assert.equal(await page.locator('#effortHint').textContent(), '当前模型不支持切换思考档位');
  assert.equal((await submit()).effort, '');
});

test('/api/options 返回全局思考档位，/api/bind 把生效档位同步进消息', async () => {
  const options = await api('/api/options');
  assert.equal(options.status, 200);
  assert.equal(options.data.thinkingEffort, 'high');
  const supported = options.data.models.find((m) => m.alias === effortModel);
  assert.deepEqual(supported.supportEfforts, ['low', 'high', 'xhigh']);
  assert.equal(supported.defaultEffort, 'high');
  assert.deepEqual(options.data.models.find((m) => m.alias === model).supportEfforts, []);

  const before = fs.readFileSync(configPath, 'utf8');
  const bind = await api('/api/bind', params(current, { model: effortModel, effort: 'low' }));
  assert.equal(bind.status, 200, JSON.stringify(bind.data));
  assert.equal(bind.data.effort, 'low');
  assert.equal(bind.data.binding.effort, 'low');
  assert.match(bind.data.message, /^思考档位：low$/m);
  assert.doesNotMatch(bind.data.message, /\n\s*\n/);

  // 项目记忆与绑定都记住了档位，控制台刷新后仍能回填
  const status = await api(statusQuery('conv-regression'));
  assert.equal(status.data.binding.effort, 'low');
  assert.equal(status.data.defaults.effort, 'low');

  // 不支持档位的模型：不输出该行，config.toml 也不变
  const plain = await api('/api/bind', params(current, { model, effort: 'low' }));
  assert.equal(plain.status, 200, JSON.stringify(plain.data));
  assert.equal(plain.data.effort, null);
  assert.doesNotMatch(plain.data.message, /^思考档位：/m);
  assert.equal(fs.readFileSync(configPath, 'utf8'), before);
});

test('多对话任务归属隔离：/api/status 不串台', async () => {
  const now = Date.now();
  writeState((s) => {
    s.runs = {
      'run-a': liveRun('run-a', 'conv-a', { startedAt: now - 1000 }),
      'run-b': liveRun('run-b', 'conv-b', { startedAt: now - 2000 }),
      'run-manual': liveRun('run-manual', null, { startedAt: now - 5000 }),
      'run-done-b': liveRun('run-done-b', 'conv-b', { status: 'done', finishedAt: now, durationS: 3 }),
    };
    s.activeRun = s.runs['run-a'];
    s.lastRun = s.runs['run-done-b'];
  });

  const a = await api(statusQuery('conv-a'));
  assert.equal(a.status, 200, JSON.stringify(a.data));
  assert.equal(a.data.activeRun.runId, 'run-a');
  assert.equal(a.data.lastRun, null, '不能回退显示别的对话的 lastRun');

  const b = await api(statusQuery('conv-b'));
  assert.equal(b.data.activeRun.runId, 'run-b');
  assert.equal(b.data.lastRun.runId, 'run-done-b');

  // 没有归属任务的对话只看得到无 convId 的终端手动任务，绝不回退到别的对话
  const c = await api(statusQuery('conv-c'));
  assert.equal(c.data.activeRun.runId, 'run-manual');
  assert.equal(c.data.lastRun, null);

  // 不传 convId 时保持旧行为：同工作区的任务都可见
  const all = await api('/api/status?' + new URLSearchParams({ workspace: current }));
  assert.equal(all.data.activeRun.runId, 'run-a');
  assert.equal(all.data.lastRun.runId, 'run-done-b');

  // 去掉手动任务后：本对话没有任何任务就是空，不能退化成别人的任务
  writeState((s) => {
    delete s.runs['run-manual'];
    s.activeRun = s.runs['run-a'];
  });
  const empty = await api(statusQuery('conv-c'));
  assert.equal(empty.data.activeRun, null);
  assert.equal(empty.data.lastRun, null);
});

test('多对话任务归属隔离：/api/stop 不误停其他对话的任务', async () => {
  const now = Date.now();
  writeState((s) => {
    s.runs = {
      'run-stop-a': liveRun('run-stop-a', 'conv-stop-a', { startedAt: now - 1000 }),
      'run-stop-b': liveRun('run-stop-b', 'conv-stop-b', { startedAt: now - 2000 }),
    };
    s.activeRun = s.runs['run-stop-a'];
    s.lastRun = null;
  });

  const denied = await api('/api/stop', { workspace: current, convId: 'conv-stop-a', runId: 'run-stop-b' });
  assert.equal(denied.status, 400);
  assert.match(denied.data.error, /其他对话/);
  let state = JSON.parse(fs.readFileSync(statusFile(), 'utf8'));
  assert.equal(state.runs['run-stop-b'].status, 'running', '别的对话的任务不能被停');

  // 没有 runId 时也只停本对话的任务
  const deniedImplicit = await api('/api/stop', { workspace: current, convId: 'conv-stop-c' });
  assert.equal(deniedImplicit.status, 200);
  assert.equal(deniedImplicit.data.stopped.length, 0);
  state = JSON.parse(fs.readFileSync(statusFile(), 'utf8'));
  assert.equal(state.runs['run-stop-a'].status, 'running');
  assert.equal(state.runs['run-stop-b'].status, 'running');

  const allowed = await api('/api/stop', { workspace: current, convId: 'conv-stop-a', runId: 'run-stop-a' });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.data));
  state = JSON.parse(fs.readFileSync(statusFile(), 'utf8'));
  assert.ok(!['starting', 'running'].includes(state.runs['run-stop-a'].status), state.runs['run-stop-a'].status);
  assert.equal(state.runs['run-stop-b'].status, 'running', '另一个对话的任务必须原封不动');

  const b = await api(statusQuery('conv-stop-b'));
  assert.equal(b.data.activeRun.runId, 'run-stop-b');
});

test('/api/status 遇到监督进程已退出的孤儿任务会自动收口', async () => {
  const log = path.join(temp, 'orphan.stream.jsonl');
  fs.writeFileSync(log, [
    JSON.stringify({ role: 'meta', type: 'system.version', version: 'fake 1.0' }),
    JSON.stringify({ role: 'assistant', content: '已跑完' }),
    JSON.stringify({ role: 'meta', type: 'session.resume_hint', session_id: 'session_orphan' }),
  ].join('\n'));
  writeState((s) => {
    s.runs = { 'run-orphan': liveRun('run-orphan', 'conv-orphan', { pid: 999999, pgid: 999999, supervisorPid: 999998, logFile: log }) };
    s.activeRun = s.runs['run-orphan'];
    s.lastRun = null;
  });

  const res = await api(statusQuery('conv-orphan'));
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.activeRun, null, '控制台不应继续挂着“运行中”');
  assert.equal(res.data.lastRun.runId, 'run-orphan');
  assert.equal(res.data.lastRun.status, 'done');
  const state = JSON.parse(fs.readFileSync(statusFile(), 'utf8'));
  assert.equal(state.runs['run-orphan'].status, 'done');
  assert.equal(state.activeRun, null);
  assert.equal(state.runs['run-orphan'].finalMessage, '已跑完');
});

test('控制台默认绑定 auto，并返回 CLI 能力', async () => {
  const options = await api('/api/options');
  assert.equal(options.data.defaultPermission, 'auto');
  const status = await api(statusQuery('conv-permission-default'));
  assert.equal(status.data.cliCapabilities.promptAcceptsPermissionFlags, false);
  const bound = await api('/api/bind', { workspace: current, convId: 'conv-permission-default', model });
  assert.equal(bound.status, 200, JSON.stringify(bound.data));
  assert.equal(bound.data.binding.permissionMode, 'auto');
});

test('权限选择器随 CLI 能力显示并提交正确权限', async (t) => {
  if (!process.env.PLAYWRIGHT_CORE || !process.env.CHROME_PATH) return t.skip('set PLAYWRIGHT_CORE and CHROME_PATH to run browser regression');
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript((workspace) => { window.sidecar = { conversationId: 'ui-permission', getWorkspaceUris: async () => [new URL('file://' + workspace).href], fetch: window.fetch.bind(window), agent: { sendMessage: async () => {} } }; }, current);
  let supported = false;
  const posts = [];
  await page.route('**/api/status?**', async (route) => {
    const response = await route.fetch(); const body = await response.json();
    body.cliCapabilities = { promptAcceptsPermissionFlags: supported };
    body.binding = { model, permissionMode: 'yolo' };
    return route.fulfill({ response, json: body });
  });
  await page.route('**/api/bind', async (route) => { posts.push(route.request().postDataJSON()); return route.fulfill({ json: { ok: true, message: 'done' } }); });
  await page.goto(base);
  await page.waitForFunction(() => document.getElementById('workspace').textContent.includes('当前工作目录'));
  assert.equal(await page.locator('#permissionSelector').isHidden(), true);
  await page.locator('#apply').click();
  assert.equal(posts.at(-1).permissionMode, 'auto');
  supported = true;
  await page.locator('#refresh').click();
  await page.waitForSelector('#permissionSelector:not([hidden])');
  assert.equal(await page.locator('input[name=permission]:checked').inputValue(), 'yolo');
  await page.locator('#apply').click();
  assert.equal(posts.at(-1).permissionMode, 'yolo');
  await page.locator('input[name=permission][value=auto]').check();
  await page.locator('#apply').click();
  assert.equal(posts.at(-1).permissionMode, 'auto');
});

/* --------------------------------------------------------------------------
 * 以下为重构后新增的回归用例：接口结构化改动、会话预览、三标签交互。
 * 现有用例一律不改，新用例只追加在文件末尾。
 * ------------------------------------------------------------------------ */

function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => spawnSync('git', ['--no-optional-locks', ...args], { cwd: dir, encoding: 'utf8' });
  assert.equal(git('init', '-q', '-b', 'main').status, 0, 'git init');
  fs.writeFileSync(path.join(dir, 'tracked.txt'), '第一行\n第二行\n第三行\n');
  fs.writeFileSync(path.join(dir, 'removed.txt'), '这一行会被删掉\n');
  assert.equal(git('add', '-A').status, 0, 'git add');
  assert.equal(git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init').status, 0, 'git commit');
  // M：已跟踪文件被改写
  fs.writeFileSync(path.join(dir, 'tracked.txt'), '第一行\n第二行改成新内容\n第三行\n');
  // D：已跟踪文件被删除
  fs.rmSync(path.join(dir, 'removed.txt'));
  // A：新增并已进暂存区
  fs.writeFileSync(path.join(dir, 'staged-new.txt'), '暂存区新增的一行\n');
  assert.equal(git('add', 'staged-new.txt').status, 0, 'git add staged-new');
  // ?：未跟踪文本文件，应生成 + 行预览
  fs.writeFileSync(path.join(dir, 'untracked.txt'), '未跟踪的第一行\n未跟踪的第二行\n');
  // ?：未跟踪二进制文件，应标记 binary 并跳过正文
  fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x00]));
  return dir;
}

test('/api/diff 返回结构化 summary 与 files，并保留原有字段', async () => {
  const repo = makeRepo(path.join(temp, 'repo'));
  const res = await api('/api/diff?' + new URLSearchParams({ workspace: repo }));
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const data = res.data;

  // 原有字段必须原样保留
  assert.equal(data.ok, true);
  assert.equal(data.isRepo, true);
  assert.equal(data.branch, 'main');
  assert.match(data.head, /^[0-9a-f]{40}$/);
  assert.ok(data.status.includes('tracked.txt'), data.status);
  assert.ok(data.diffStat.includes('tracked.txt'), data.diffStat);

  assert.deepEqual(data.summary, { files: 5, added: 4, deleted: 2 });
  assert.equal(data.truncated, false);
  assert.equal(data.files.length, 5);

  const byPath = new Map(data.files.map((f) => [f.path, f]));
  const tracked = byPath.get('tracked.txt');
  assert.deepEqual({ status: tracked.status, added: tracked.added, deleted: tracked.deleted, binary: tracked.binary }, { status: 'M', added: 1, deleted: 1, binary: false });
  assert.ok(tracked.patch.includes('@@'), tracked.patch);
  assert.ok(tracked.patch.includes('+第二行改成新内容'), tracked.patch);

  const removed = byPath.get('removed.txt');
  assert.deepEqual({ status: removed.status, added: removed.added, deleted: removed.deleted }, { status: 'D', added: 0, deleted: 1 });

  const staged = byPath.get('staged-new.txt');
  assert.deepEqual({ status: staged.status, added: staged.added, deleted: staged.deleted }, { status: 'A', added: 1, deleted: 0 });

  const untracked = byPath.get('untracked.txt');
  assert.equal(untracked.status, '?');
  assert.equal(untracked.binary, false);
  assert.deepEqual({ added: untracked.added, deleted: untracked.deleted }, { added: 2, deleted: 0 });
  assert.ok(untracked.patch.includes('+未跟踪的第一行'), untracked.patch);
  assert.ok(untracked.patch.includes('+未跟踪的第二行'), untracked.patch);

  const binary = byPath.get('blob.bin');
  assert.equal(binary.status, '?');
  assert.equal(binary.binary, true, '带 NUL 字节的未跟踪文件应判为二进制');
  assert.equal(binary.patch, '', '二进制文件不附带正文');
  assert.deepEqual({ added: binary.added, deleted: binary.deleted }, { added: 0, deleted: 0 });

  // 非 Git 仓库：结构完整但全空
  const plain = (await api('/api/diff?' + new URLSearchParams({ workspace: current }))).data;
  assert.deepEqual(plain.summary, { files: 0, added: 0, deleted: 0 });
  assert.deepEqual(plain.files, []);
  assert.equal(plain.truncated, false);
  assert.equal(plain.isRepo, false);
});

test('/api/session-preview 返回最近问答与上次模型，并拒绝非法与不存在的会话', async () => {
  // 追加一个 15 轮的长会话，用来验证 turns 被限制在 1..12
  const deepDir = path.join(home, 'sessions', 'fixtures', 'deep');
  fs.mkdirSync(path.join(deepDir, 'agents/main'), { recursive: true });
  const events = [];
  for (let i = 1; i <= 15; i += 1) {
    events.push({ type: 'turn.prompt', turnId: i, time: i * 2, origin: { kind: 'user' }, input: [{ type: 'text', text: `第 ${i} 轮提问` }] });
    events.push({ type: 'context.append_loop_event', time: i * 2 + 1, event: { turnId: i, type: 'content.part', part: { type: 'text', text: `第 ${i} 轮回答` } } });
  }
  fs.writeFileSync(path.join(deepDir, 'agents/main', 'wire.jsonl'), events.map(JSON.stringify).join('\n'));
  const fixtureFile = path.join(temp, 'sessions.json');
  const fixtures = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));
  fixtures.push({ id: 'deep', title: 'Deep', workDir: other, sessionDir: deepDir });
  fs.writeFileSync(fixtureFile, JSON.stringify(fixtures));

  const preview = await api('/api/session-preview?' + new URLSearchParams({ id: 'other', turns: '6' }));
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.ok, true);
  assert.equal(preview.data.id, 'other');
  assert.equal(preview.data.title, 'Other');
  assert.equal(preview.data.workDir, other);
  assert.equal(preview.data.turns.length, 1);
  assert.ok(preview.data.turns[0].user.includes('用户第一段'), preview.data.turns[0].user);
  assert.ok(preview.data.turns[0].assistant.includes('助手第一段'), preview.data.turns[0].assistant);
  assert.ok('lastModel' in preview.data);

  // turns 夹到 1..12
  assert.equal((await api('/api/session-preview?id=deep&turns=99')).data.turns.length, 12);
  assert.equal((await api('/api/session-preview?id=deep&turns=3')).data.turns.length, 3);
  assert.equal((await api('/api/session-preview?id=deep&turns=1')).data.turns.length, 1);
  const tail = (await api('/api/session-preview?id=deep&turns=1')).data.turns[0];
  assert.equal(tail.user, '第 15 轮提问', '取的是最近几轮');
  assert.equal((await api('/api/session-preview?id=deep&turns=0')).data.turns.length, 1);
  assert.equal((await api('/api/session-preview?id=deep&turns=abc')).data.turns.length, 6);

  // 非法 ID（含路径穿越）与不存在的会话一律 400
  for (const id of ['../../etc/passwd', '../deep', 'deep/../other', '']) {
    const bad = await api('/api/session-preview?' + new URLSearchParams({ id }));
    assert.equal(bad.status, 400, id);
    assert.equal(bad.data.ok, false, id);
    assert.ok(bad.data.error, id);
  }
  const missing = await api('/api/session-preview?id=session-does-not-exist');
  assert.equal(missing.status, 400);
  assert.equal(missing.data.error, '找不到所选历史会话');
});

test('控制台草稿脏态：初始不误报，改模型或思考档位后提示并可一键还原', async (t) => {
  if (!process.env.PLAYWRIGHT_CORE || !process.env.CHROME_PATH) return t.skip('set PLAYWRIGHT_CORE and CHROME_PATH to run browser regression');
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  t.after(() => browser.close());
  writeState((s) => {
    s.runs = {}; s.activeRun = null; s.lastRun = null; s.workspaceDefaults = {};
    s.conversations = {
      'conv-ui-draft': {
        convId: 'conv-ui-draft', workspace: current, projectName: 'current', model: effortModel,
        permissionMode: 'auto', effort: 'low', mode: 'kimi', sessionId: 'current', sessionTitle: 'Current',
        boundAt: Date.now(), updatedAt: Date.now(),
      },
    };
  });
  const page = await browser.newPage();
  await page.addInitScript((workspace) => { window.sidecar = { conversationId: 'ui-draft', getWorkspaceUris: async () => [new URL('file://' + workspace).href], fetch: window.fetch.bind(window), agent: { sendMessage: async () => {} } }; }, current);
  await page.goto(base);
  await page.waitForFunction(() => document.getElementById('workspace').textContent.startsWith('当前工作目录：'));
  await page.waitForSelector('#effort input[type=radio]:not([disabled])');

  // 刚打开什么都没碰：不能误报有未应用更改
  assert.equal(await page.locator('#model').inputValue(), effortModel);
  assert.equal(await page.locator('#effort input:checked').inputValue(), 'low');
  assert.equal(await page.locator('#contextDraft').isHidden(), true, '初始加载不应误报脏态');
  assert.equal(await page.locator('#apply').textContent(), '原位续聊并同步');

  // 改思考档位 → 脏态 + 主按钮文案切换
  await page.locator('#effort label').filter({ hasText: 'xhigh' }).click();
  assert.equal(await page.locator('#effort input:checked').inputValue(), 'xhigh');
  assert.equal(await page.locator('#contextDraft').isVisible(), true);
  assert.equal(await page.locator('#apply').textContent(), '应用新配置');
  await page.locator('#revertDraft').click();
  assert.equal(await page.locator('#contextDraft').isHidden(), true);
  assert.equal(await page.locator('#effort input:checked').inputValue(), 'low');
  assert.equal(await page.locator('#apply').textContent(), '原位续聊并同步');

  // 改模型 → 脏态 → 还原回生效模型
  await page.locator('#model').selectOption(model);
  assert.equal(await page.locator('#contextDraft').isVisible(), true);
  assert.equal(await page.locator('#effortHint').textContent(), '当前模型不支持切换思考档位');
  await page.locator('#revertDraft').click();
  assert.equal(await page.locator('#contextDraft').isHidden(), true);
  assert.equal(await page.locator('#model').inputValue(), effortModel);
  assert.equal(await page.locator('#effort input:checked').inputValue(), 'low');
});

test('控制台跨模型冲突可一键切回原模型，预览不会误选会话', async (t) => {
  if (!process.env.PLAYWRIGHT_CORE || !process.env.CHROME_PATH) return t.skip('set PLAYWRIGHT_CORE and CHROME_PATH to run browser regression');
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  t.after(() => browser.close());
  writeState((s) => { s.runs = {}; s.activeRun = null; s.lastRun = null; s.conversations = {}; s.workspaceDefaults = {}; });
  const page = await browser.newPage();
  await page.addInitScript((workspace) => { window.sidecar = { conversationId: 'ui-mismatch', getWorkspaceUris: async () => [new URL('file://' + workspace).href], fetch: window.fetch.bind(window), agent: { sendMessage: async () => {} } }; }, current);
  // 路由要带尾部通配：真实请求是 /api/sessions?workspace=…&all=1，不带通配匹配不到查询串
  await page.route('**/api/sessions*', async (route) => {
    const response = await route.fetch(); const body = await response.json();
    for (const s of body.sessions) if (s.id === 'other') s.lastModel = { known: true, alias: effortModel, modelId: 'fake-effort', isLocal: false };
    return route.fulfill({ response, json: body });
  });
  await page.goto(base);
  await page.waitForFunction(() => document.getElementById('workspace').textContent.startsWith('当前工作目录：'));
  assert.equal(await page.locator('#model').inputValue(), model);

  await page.locator('#showAll').check();
  const other = page.locator('#sessions .session[data-session-id="other"]');
  await other.waitFor();
  const fresh = page.locator('#sessions .session[data-session-id=""]');

  // 点「预览」：弹出会话预览，且不会把该会话选中
  await other.locator('.session-preview').click();
  await page.waitForSelector('#previewDialog[open]');
  await page.waitForFunction(() => document.getElementById('previewBody').textContent.includes('用户第一段'));
  assert.equal(await other.locator('input').isChecked(), false, '点预览不能误选该会话');
  assert.equal(await fresh.locator('input').isChecked(), true, '原来的选择保持不变');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.getElementById('previewDialog').open);

  // 点会话行：跨模型冲突，默认新开会话并给出切回入口
  await other.click();
  await page.getByText(/与当前模型不同/).waitFor();
  assert.equal(await other.locator('input').isChecked(), false, '冲突时默认新开会话');
  assert.equal(await page.locator('#useSessionModel').isVisible(), true);
  assert.equal(await page.locator('#forceRow').isVisible(), true);

  // 一键切回该会话原模型：模型与选中项同时恢复，冲突提示消失
  await page.locator('#useSessionModel').click();
  assert.equal(await page.locator('#model').inputValue(), effortModel);
  assert.equal(await other.locator('input').isChecked(), true);
  assert.equal(await page.locator('#mismatchBox').isHidden(), true);
  assert.equal(await page.locator('#forceRow').isHidden(), true);
});

test('控制台标签页键盘导航、文件级 Diff 与环境健康浮层', async (t) => {
  if (!process.env.PLAYWRIGHT_CORE || !process.env.CHROME_PATH) return t.skip('set PLAYWRIGHT_CORE and CHROME_PATH to run browser regression');
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  t.after(() => browser.close());
  const repo = makeRepo(path.join(temp, 'repo-ui'));
  // 再补一个「深路径 + 超长补丁行」的文件：一次核对路径前缀省略与横向滚动不撑爆卡片。
  // 必须先 git add 让它进入索引——整个目录都是未跟踪时 git status 会把它折叠成「?? sidecars/」。
  fs.mkdirSync(path.join(repo, 'sidecars/kimi-console'), { recursive: true });
  const deepFile = path.join(repo, 'sidecars/kimi-console/console.js');
  fs.writeFileSync(deepFile, 'export const build = () => null;\n');
  assert.equal(spawnSync('git', ['--no-optional-locks', 'add', 'sidecars/kimi-console/console.js'], { cwd: repo, encoding: 'utf8' }).status, 0, 'git add 深路径文件');
  fs.writeFileSync(deepFile, `export const build = () => ({ marker: '${'long-line-'.repeat(40)}' });\nexport const done = true;\n`);
  const localModel = { alias: 'Splash/local-qwen4u', displayName: '本地 Qwen4U', provider: 'Splash', providerType: 'openai', baseUrl: 'http://127.0.0.1:8001/v1', model: 'local-qwen4u', maxContextSize: 262144, supportEfforts: [], defaultEffort: null, capabilities: [], isLocal: true, kind: 'local' };
  const health = { checkedAt: Date.now(), cli: true, config: true, configError: '', login: 'unknown', loginNote: '回归夹具', local: false };
  const page = await browser.newPage();
  await page.addInitScript((workspace) => { window.sidecar = { conversationId: 'ui-diff', getWorkspaceUris: async () => [new URL('file://' + workspace).href], fetch: window.fetch.bind(window), agent: { sendMessage: async () => {} } }; }, repo);
  await page.route('**/api/options', async (route) => {
    const response = await route.fetch(); const body = await response.json();
    body.models.push(localModel);
    return route.fulfill({ response, json: body });
  });
  await page.route('**/api/health', async (route) => route.fulfill({ json: { ok: true, ...health } }));
  await page.route('**/api/status?**', async (route) => {
    const response = await route.fetch(); const body = await response.json();
    body.health = health;
    return route.fulfill({ response, json: body });
  });
  await page.goto(base);
  await page.waitForFunction(() => document.getElementById('workspace').textContent.startsWith('当前工作目录：'));

  // 标签页：方向键 / Home / End
  await page.locator('#tab-config').focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.locator('#tab-task').getAttribute('aria-selected'), 'true');
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.locator('#tab-diff').getAttribute('aria-selected'), 'true');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await page.locator('#tab-task').getAttribute('aria-selected'), 'true');
  await page.keyboard.press('Home');
  assert.equal(await page.locator('#tab-config').getAttribute('aria-selected'), 'true');
  assert.equal(await page.locator('#panel-task').isHidden(), true);
  await page.keyboard.press('End');
  assert.equal(await page.locator('#tab-diff').getAttribute('aria-selected'), 'true');

  // 文件级 Diff
  await page.waitForSelector('#diffFiles details.diff-file');
  assert.equal(await page.locator('#diffCount').textContent(), '6');
  assert.equal(await page.locator('#diffBranch').textContent(), 'main');
  assert.equal(await page.locator('#diff').isHidden(), true, '有文件级数据时隐藏文本兜底');
  const files = await page.evaluate(() => [...document.querySelectorAll('#diffFiles details.diff-file')].map((d) => ({
    status: d.querySelector('.diff-status').textContent,
    tone: d.querySelector('.diff-status').dataset.status,
    name: d.querySelector('.diff-name').textContent,
    added: d.querySelector('.diff-nums .diff-count').textContent,
    deleted: d.querySelector('.diff-nums .diff-count-del').textContent,
    addLines: d.querySelectorAll('.diff-line[data-type="add"]').length,
    delLines: d.querySelectorAll('.diff-line[data-type="del"]').length,
    code: d.querySelector('.diff-code').textContent,
  })));
  const byName = new Map(files.map((f) => [f.name, f]));
  assert.equal(files.length, 6);
  assert.deepEqual([byName.get('tracked.txt').status, byName.get('tracked.txt').tone, byName.get('tracked.txt').added, byName.get('tracked.txt').deleted], ['M', 'M', '+1', '-1']);
  assert.ok(byName.get('tracked.txt').addLines >= 1 && byName.get('tracked.txt').delLines >= 1, '改动行有增有删');
  assert.deepEqual([byName.get('removed.txt').status, byName.get('removed.txt').added, byName.get('removed.txt').deleted], ['D', '+0', '-1']);
  assert.deepEqual([byName.get('staged-new.txt').status, byName.get('staged-new.txt').added], ['A', '+1']);
  assert.deepEqual([byName.get('untracked.txt').status, byName.get('untracked.txt').added], ['?', '+2']);
  assert.ok(byName.get('untracked.txt').code.includes('+未跟踪的第一行'), byName.get('untracked.txt').code);
  assert.equal(byName.get('blob.bin').code, '二进制文件，不展示内容。');

  // 复制路径不触发展开折叠
  const first = page.locator('#diffFiles details.diff-file').first();
  assert.equal(await first.evaluate((d) => d.open), false);
  await first.locator('summary .btn-quiet').click();
  assert.equal(await first.evaluate((d) => d.open), false, '复制路径不能顺带展开折叠');

  // 「全部展开」维护 aria-expanded
  await page.locator('#diffToggleAll').click();
  assert.equal(await page.locator('#diffToggleAll').getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('#diffFiles details.diff-file').first().evaluate((d) => d.open), true);

  // 防回归：展开含超长补丁行的文件后，绝不能把卡片撑爆，横向滚动只发生在 .diff-code 内部
  const probe = () => page.evaluate(() => {
    const card = document.querySelector('#panel-diff .card');
    const target = [...document.querySelectorAll('#diffFiles details.diff-file')].find((d) => d.querySelector('.diff-path')?.title === 'sidecars/kimi-console/console.js');
    const code = target.querySelector('.diff-code');
    const copyBtn = target.querySelector('summary .btn-quiet');
    const dir = target.querySelector('.diff-dir');
    const name = target.querySelector('.diff-name');
    return {
      fileRight: Math.round(target.getBoundingClientRect().right),
      cardRight: Math.round(card.getBoundingClientRect().right),
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      codeScrolls: code.scrollWidth > code.clientWidth,
      copyBtnRight: Math.round(copyBtn.getBoundingClientRect().right),
      dirEllipsis: getComputedStyle(dir).textOverflow === 'ellipsis',
      dirClipped: dir.scrollWidth > dir.clientWidth,
      nameClipped: name.scrollWidth > name.clientWidth,
    };
  });
  const wide = await probe();
  assert.ok(wide.fileRight <= wide.cardRight + 1, `diff-file 右缘 ${wide.fileRight} 不应超过卡片右缘 ${wide.cardRight}`);
  assert.ok(wide.pageOverflow <= 0, `整页不应横向溢出：${wide.pageOverflow}px`);
  assert.equal(wide.codeScrolls, true, '横向滚动应发生在 .diff-code 内部');
  assert.ok(wide.copyBtnRight <= wide.cardRight + 1, `复制路径按钮不应被裁切：${wide.copyBtnRight} > ${wide.cardRight}`);
  assert.equal(wide.dirEllipsis, true, '前缀目录用省略号截断');
  assert.equal(wide.nameClipped, false, '末尾文件名必须完整可见');

  // 压窄视口：前缀目录真正被省略，文件名仍完整，卡片依旧不被撑爆
  await page.setViewportSize({ width: 300, height: 900 });
  await page.waitForTimeout(200);
  const narrow = await probe();
  assert.equal(narrow.dirClipped, true, '窄栏下前缀目录应被省略');
  assert.equal(narrow.nameClipped, false, '窄栏下末尾文件名仍完整');
  assert.ok(narrow.fileRight <= narrow.cardRight + 1, `窄栏 diff-file 右缘 ${narrow.fileRight} 不应超过卡片右缘 ${narrow.cardRight}`);
  assert.ok(narrow.pageOverflow <= 0, `窄栏整页不应横向溢出：${narrow.pageOverflow}px`);
  assert.ok(narrow.copyBtnRight <= narrow.cardRight + 1, `窄栏复制路径按钮不应被裁切：${narrow.copyBtnRight} > ${narrow.cardRight}`);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.waitForTimeout(150);

  // 环境健康浮层与本地模型行内警告
  await page.locator('#tab-config').click();
  await page.locator('#healthTrigger').click();
  await page.waitForFunction(() => document.getElementById('healthPopover').matches(':popover-open'));
  assert.equal(await page.locator('#localHealthNote').textContent(), '本地 8001 未响应');
  assert.equal(await page.locator('#localDot').getAttribute('data-tone'), 'bad');
  assert.equal(await page.locator('#cliDot').getAttribute('data-tone'), 'ok');
  assert.equal(await page.locator('#localModelWarning').isHidden(), true, '云端模型不该出现本地服务警告');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.getElementById('healthPopover').matches(':popover-open'));

  await page.locator('#model').selectOption(localModel.alias);
  assert.equal(await page.locator('#localModelWarning').isVisible(), true, '选本地模型且服务未响应时要给出行内警告');
  assert.equal(await page.locator('#effortHint').textContent(), '当前模型不支持切换思考档位');
});

test('思考档位 medium 按钮显示为 med，提交给 /api/bind 的仍是原始值 medium', async (t) => {
  if (!process.env.PLAYWRIGHT_CORE || !process.env.CHROME_PATH) return t.skip('set PLAYWRIGHT_CORE and CHROME_PATH to run browser regression');
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  t.after(() => browser.close());
  // 不改共享夹具配置：用一个带 medium 档位的模型走 /api/options 注入
  const mediumModel = { alias: 'kimi-code/k3-medium', displayName: 'Kimi K3 中档', provider: 'kimi-code', providerType: 'openai', baseUrl: 'https://example.invalid', model: 'fake-medium', maxContextSize: 262144, supportEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium', capabilities: [], isLocal: false, kind: 'cloud' };
  const posts = [];
  const page = await browser.newPage();
  await page.addInitScript((workspace) => { window.sidecar = { conversationId: 'ui-effort-label', getWorkspaceUris: async () => [new URL('file://' + workspace).href], fetch: window.fetch.bind(window), agent: { sendMessage: async () => {} } }; }, current);
  await page.route('**/api/options', async (route) => {
    const response = await route.fetch(); const body = await response.json();
    body.models.push(mediumModel);
    return route.fulfill({ response, json: body });
  });
  await page.route('**/api/bind', async (route) => { posts.push(route.request().postDataJSON()); return route.fulfill({ json: { ok: true, message: 'done' } }); });
  await page.goto(base);
  await page.waitForFunction(() => document.getElementById('workspace').textContent.startsWith('当前工作目录：'));
  await page.locator('#model').selectOption(mediumModel.alias);
  await page.waitForSelector('#effort input[type=radio]:not([disabled])');

  // 按钮文案：medium 缩写为 med，其余档位原样
  assert.deepEqual(await page.locator('#effort label').allTextContents(), ['low', 'med', 'high']);
  // radio.value 严格保留原始档位值
  assert.deepEqual(await page.locator('#effort input[type=radio]').evaluateAll((els) => els.map((e) => e.value)), ['low', 'medium', 'high']);
  // 悬停可看全称；未缩写的档位不加 title
  assert.equal(await page.locator('#effort label').nth(1).getAttribute('title'), 'medium');
  assert.equal(await page.locator('#effort label').nth(0).getAttribute('title'), null);

  // 先切到 low，再点 med：选中项的 value 必须是 medium
  await page.locator('#effort label').filter({ hasText: 'low' }).click();
  assert.equal(await page.locator('#effort input:checked').inputValue(), 'low');
  await page.locator('#effort label').filter({ hasText: 'med' }).click();
  assert.equal(await page.locator('#effort input:checked').inputValue(), 'medium');
  assert.equal(await page.locator('#effort input:checked').count(), 1);

  // 提交给 /api/bind 的 effort 仍是原始值 medium
  const before = posts.length;
  await page.locator('#apply').click();
  for (let i = 0; i < 200 && posts.length === before; i++) await wait(10);
  assert.equal(posts.at(-1).effort, 'medium');
  assert.equal(posts.at(-1).model, mediumModel.alias);
});

test('旧版侧车返回非 JSON（如纯文本 404）时给出易懂提示，不把 JSON 解析报错甩给用户', async (t) => {
  if (!process.env.PLAYWRIGHT_CORE || !process.env.CHROME_PATH) return t.skip('set PLAYWRIGHT_CORE and CHROME_PATH to run browser regression');
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript((workspace) => { window.sidecar = { conversationId: 'ui-legacy-sidecar', getWorkspaceUris: async () => [new URL('file://' + workspace).href], fetch: window.fetch.bind(window), agent: { sendMessage: async () => {} } }; }, current);
  // 旧版侧车不认识 /api/update*：一律回纯文本 404
  await page.route(/\/api\/update/, (route) => route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not found' }));
  await page.goto(base);
  await page.waitForFunction(() => document.getElementById('workspace').textContent.startsWith('当前工作目录：'));

  // 后台静默检查失败不能弹任何提示
  assert.equal(await page.locator('#updateDialog').evaluate((d) => d.open), false);
  assert.equal(await page.locator('#notice').textContent(), '');

  await page.locator('#versionTrigger').click();
  await page.waitForSelector('#updateRetry', { timeout: 5000 });
  const text = await page.locator('#updateBody').textContent();
  assert.match(text, /控制台后台尚未重启加载新版接口，请重启 Antigravity 或重载插件后再试/);
  assert.doesNotMatch(text, /Unexpected token|is not valid JSON|SyntaxError/);
});
