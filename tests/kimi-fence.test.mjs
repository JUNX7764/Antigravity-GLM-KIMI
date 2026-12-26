import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import childProcess, { spawnSync } from 'node:child_process';
import { fenceProgram, fencedCommand } from '../skills/kimi/scripts/write-fence.mjs';
import { Kap } from '../skills/kimi/scripts/kap-client.mjs';
import { moveToTrash } from '../skills/kimi/scripts/runtime.mjs';

function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-boundary-')));
  const workspace = path.join(base, '项目 "一" (work)');
  const home = path.join(base, 'profile');
  const state = path.join(base, 'state');
  for (const file of [workspace, home, state]) fs.mkdirSync(file);
  fs.writeFileSync(path.join(home, 'config.toml'), 'original');
  const old = process.env;
  process.env = { ...old, KIMI_CODE_HOME: home, KIMI_COLLABORATOR_STATE_HOME: state };
  t.after(() => {
    process.env = old;
    moveToTrash(base);
  });
  return { base, workspace, home, state };
}

test('隔离工具存在但无法启动或超时，体检和派活均拒绝继续', t => {
  const { workspace, state } = fixture(t);
  const probe = t.mock.method(childProcess, 'spawnSync', () => ({ status: 1 }));
  assert.throws(fenceProgram, /无法启用工作区写入隔离/);
  assert.throws(() => fencedCommand(process.execPath, ['-v'], process.env, workspace), /未启动 Kimi/);
  assert.deepEqual(fs.readdirSync(state), []);
  const [, args, options] = probe.mock.calls[0].arguments;
  assert.equal(args.at(-1), '/usr/bin/true');
  assert.ok(options.timeout > 0);
  assert.deepEqual(Object.keys(options.env), ['PATH']);
  probe.mock.mockImplementation(() => ({ status: null, error: { code: 'ETIMEDOUT' } }));
  assert.throws(fenceProgram, /无法启用/);
  probe.mock.mockImplementation(() => ({ status: null, error: { code: 'ENOENT' } }));
  assert.throws(fenceProgram, /缺少工作区写入隔离/);
});

test('普通任务的子进程可写项目和临时目录，禁止直接写入、改名或沿链接写到其他位置', t => {
  const { base, workspace, home } = fixture(t);
  const outside = path.join(base, 'outside');
  fs.writeFileSync(outside, 'original');
  fs.symlinkSync(outside, path.join(workspace, 'linked'));
  const args = ['-e', String.raw`
    const fs = require('node:fs'), child = require('node:child_process');
    const denied = f => require('node:assert/strict').throws(f, /EPERM|EACCES|EXDEV|EROFS/);
    fs.writeFileSync('inside', 'ok');
    fs.writeFileSync(process.env.TMPDIR + '/scratch', 'ok');
    denied(() => fs.writeFileSync('../new', 'escaped'));
    denied(() => fs.writeFileSync('linked', 'escaped'));
    denied(() => fs.renameSync('inside', '../outside'));
    denied(() => fs.writeFileSync(process.env.KIMI_CODE_HOME + '/config.toml', 'escaped'));
    const shell = child.spawnSync('/bin/sh', ['-c', 'printf allowed > nested && printf no > ../outside']);
    require('node:assert/strict').ok(shell.status > 0);
  `];
  const command = fencedCommand(process.execPath, args, process.env, workspace);
  try {
    const result = spawnSync(command.bin, command.args, { cwd: workspace, env: command.env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(path.join(workspace, 'inside'), 'utf8'), 'ok');
    assert.equal(fs.readFileSync(path.join(workspace, 'nested'), 'utf8'), 'allowed');
    assert.equal(fs.readFileSync(outside, 'utf8'), 'original');
    assert.equal(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'), 'original');
    assert.equal(fs.existsSync(path.join(base, 'new')), false);
  } finally {
    command.cleanup();
  }
});

test('关闭 KAP 时等待服务完成清理，确认实际进程退出', async t => {
  const { workspace } = fixture(t);
  process.env.KIMI_BIN = path.join(workspace, 'kimi');
  fs.writeFileSync(process.env.KIMI_BIN, `#!/usr/bin/env node
const fs = require('node:fs');
process.on('SIGTERM', () => setTimeout(() => {
  fs.writeFileSync('finished', String(process.pid));
  process.exit(0);
}, 150));
fs.writeFileSync('started', String(process.pid));
console.log(JSON.stringify({origin:'http://127.0.0.1:1',token:'local',kimi_agent_protocol_version:'1.0'}));
setTimeout(() => process.exit(2), 8000);
`, { mode: 0o700 });
  const kap = new Kap({ execution: 'swarm', concurrency: 1 }, workspace);
  kap.call = async () => ({ capabilities: { websocket: true, tasks: true, session_wait: true,
    prompt_submit_ack: true, interactions_list: true } });
  try { await kap.start(); } finally { await kap.close(); }
  const actual = fs.readFileSync(path.join(workspace, 'started'), 'utf8');
  assert.equal(fs.readFileSync(path.join(workspace, 'finished'), 'utf8'), actual);
  assert.throws(() => process.kill(Number(actual), 0), { code: 'ESRCH' });
  assert.equal(kap.child.exitCode, 0);
});

test('不能选择系统根目录，运行时目录不跟随被替换的符号链接', t => {
  const { workspace, base, state } = fixture(t);
  const prepare = dir => fencedCommand(process.execPath, ['-v'], process.env, dir);
  assert.throws(() => prepare('/'), /根目录/);
  fs.symlinkSync(base, path.join(state, '.tmp'));
  assert.throws(() => prepare(workspace), /不应指向其他位置/);
});

test('协作临时配置本身受保护，Tower 不可写回原项目', t => {
  const { base, workspace } = fixture(t);
  const source = path.join(base, 'original');
  fs.mkdirSync(path.join(source, '.git'), { recursive: true });
  const run = { workspace: source, base: { common: path.join(source, '.git') } };
  const profile = { text: 'local', env: { PRIVATE_TEST: '1' } };
  const args = ['-e', String.raw`
    const fs = require('node:fs'), assert = require('node:assert/strict');
    const config = process.env.KIMI_CODE_HOME + '/config.toml';
    assert.equal(process.env.PRIVATE_TEST,'1');
    assert.equal(fs.readFileSync(config, 'utf8'),'local');
    for (const f of [config, '../original/file', '../original/.git/index']) {
      assert.throws(() => fs.writeFileSync(f, 'changed'), /EPERM|EACCES|EROFS/);
    }
  `];
  const command = fencedCommand(process.execPath, args, process.env, workspace, run, profile);
  const configFd = fs.openSync(path.join(command.env.KIMI_CODE_HOME, 'config.toml'), 'r');
  try {
    const result = spawnSync(command.bin, command.args, { cwd: workspace, env: command.env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.throws(() => fencedCommand(process.execPath, args, process.env, source, run), /原项目/);
  } finally {
    command.cleanup();
    try { assert.equal(fs.fstatSync(configFd).size, 0); }
    finally { fs.closeSync(configFd); }
  }
});
