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
let temp, current, other, env, server, base;
const model = 'kimi-code/k3.1-pro';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

before(async () => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-console-regression-'));
  const home = path.join(temp, 'home'), state = path.join(temp, 'state');
  current = path.join(temp, 'current'); other = path.join(temp, 'other');
  for (const dir of [home, state, current, other]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.toml'), `default_model = "${model}"\n[providers.kimi-code]\nbase_url = "https://example.invalid"\n[models."${model}"]\nprovider = "kimi-code"\nmodel = "fake"\n`);
  const sessions = [
    { id: 'current', title: 'Current', workDir: current },
    { id: 'other', title: 'Other', projectWorkDir: other },
    { id: 'unknown', title: 'Unknown' },
  ];
  for (const s of sessions) {
    s.sessionDir = path.join(home, 'sessions', 'fixtures', s.id);
    const dir = path.join(s.sessionDir, 'agents/main'); fs.mkdirSync(dir, { recursive: true });
    const events = [
      { type: 'turn.prompt', turnId: 1, time: 1, origin: { kind: 'user' }, input: [{ type: 'text', text: '用户第一段\n\n用户第二段' }] },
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

test('sessions filtering, cross-project bind and handoff normalize all paragraphs', async () => {
  const q = new URLSearchParams({ workspace: current, all: '0' });
  assert.deepEqual((await api('/api/sessions?' + q)).data.sessions.map((s) => s.id), ['current']);
  q.set('all', '1'); const list = (await api('/api/sessions?' + q)).data.sessions;
  assert.deepEqual(new Set(list.map((s) => s.id)), new Set(['current', 'other', 'unknown']));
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
  await page.locator('#showAll').check(); await page.locator('#sessions .session').filter({ hasText: 'Other' }).waitFor();
  await page.locator('#sessions .session').filter({ hasText: 'Other' }).click();
  hold = true; await page.locator('#showAll').uncheck();
  assert.equal(await page.locator('#sessions .session').filter({ hasText: 'Other' }).count(), 0);
  await page.locator('#apply').click(); await page.waitForTimeout(100);
  assert.equal(posts.at(-1).sessionId, ''); assert.equal(posts.at(-1).workspace, current);
  fail = true; release(); await page.getByText('模拟失败').waitFor();
  await page.locator('#handoff').click(); await page.waitForTimeout(100); assert.equal(posts.at(-1).sessionId, '');
  hold = false; fail = false; await page.locator('#showAll').check(); await page.locator('#sessions .session').filter({ hasText: 'Other' }).waitFor();
  // A mismatch parks the choice in rejected; hiding it must prevent force-resume from restoring it.
  mismatch = true;
  await page.locator('#showAll').uncheck(); await page.locator('#showAll').check(); await page.locator('#sessions .session').filter({ hasText: 'Other' }).waitFor();
  await page.locator('#sessions .session').filter({ hasText: 'Other' }).click(); await page.getByText(/与当前模型不同/).waitFor();
  hold = true; release = undefined; await page.locator('#showAll').uncheck(); await page.locator('#force').check();
  for (let i = 0; i < 100 && !release; i++) await wait(10);
  assert.ok(release, 'the filtered request must be pending');
  await page.locator('#handoff').click(); await page.waitForTimeout(100); assert.equal(posts.at(-1).sessionId, '');
  const pendingResponse = page.waitForResponse((response) => response.url().includes('/api/sessions?') && response.url().includes('all=0'));
  release(); await pendingResponse;
});
