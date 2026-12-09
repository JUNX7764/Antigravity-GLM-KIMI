import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runner = path.join(root, 'skills/kimi/scripts/run-kimi.mjs');
const SUPPORTED = 'kimi-code/k3';
const UNSUPPORTED = 'MiniMax/MiniMax-M4';

let temp, home, state, workspace, configPath, env;

const CONFIG = `# 回归夹具：注释与其它字段必须原样保留
default_model = "${SUPPORTED}"
default_permission_mode = "auto"

[thinking]
enabled = true
effort = "high"   # 全局当前档位

[providers.kimi-code]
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
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-run-regression-'));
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
if (args.includes('--version')) { console.log('fake 1.0'); process.exit(0); }
if (args.includes('--help')) { console.log('--yolo --auto'); process.exit(0); }
if (args[0] === 'doctor') { console.log('OK'); process.exit(0); }
if (args.includes('__kimi_collaborator_probe__')) { process.stderr.write(process.env.FAKE_NO_FLAGS ? 'Cannot combine --prompt with --yolo.\n' : 'unknown model __kimi_collaborator_probe__\n'); process.exit(1); }
// 派活：把启动瞬间的 config.toml 全文记下来，用于证明档位同步发生在启动 Kimi 之前
if (process.env.FAKE_RUN_LOG) fs.appendFileSync(process.env.FAKE_RUN_LOG, JSON.stringify({ argv: args, config: fs.readFileSync(process.env.FAKE_CONFIG, 'utf8') }) + '\n');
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
  if (temp && spawnSync('trash', [temp]).status !== 0) console.error(`temporary fixtures retained: ${temp}`);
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

test('run 在启动 Kimi 之前把生效档位同步进 config.toml，并写回绑定', () => {
  const log = path.join(temp, 'run-supported.log');
  const result = run(['run', workspace, '--conv-id', 'conv-run-test', '--model', SUPPORTED, '--permission', 'auto', '--effort', 'max', '--prompt', '回归测试'], { FAKE_RUN_LOG: log });
  assert.equal(result.status, 0, `${result.stderr}\n${JSON.stringify(result.data.run?.warnings)}`);
  assert.equal(result.data.run.status, 'done');
  assert.equal(result.data.run.effort, 'max');
  assert.equal(result.data.run.effortSynced, true);

  const text = fs.readFileSync(configPath, 'utf8');
  assert.equal(text, CONFIG.replace('effort = "high"   # 全局当前档位', 'effort = "max"   # 全局当前档位'), '只改 effort 一行，其余逐字保留');
  // 启动瞬间看到的已经是新档位 → 同步发生在启动 Kimi 之前
  const launched = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n')[0]);
  assert.match(launched.config, /\[thinking\][\s\S]*effort = "max"/);
  assert.ok(launched.argv.includes('--auto'));

  const state = readState();
  assert.equal(state.conversations['conv-run-test'].effort, 'max');
  assert.equal(Object.values(state.workspaceDefaults)[0].effort, 'max');
  assert.equal(fs.existsSync(`${configPath}.lock`), false);
});

test('不支持思考档位的模型：忽略 --effort 且不改 config.toml', () => {
  const before = fs.readFileSync(configPath, 'utf8');
  const log = path.join(temp, 'run-unsupported.log');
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
  const log = path.join(temp, 'run-invalid.log');
  const result = run(['run', workspace, '--model', SUPPORTED, '--permission', 'auto', '--effort', 'ultra', '--prompt', '回归测试'], { FAKE_RUN_LOG: log });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.data.run.effort, null);
  assert.ok(result.data.run.warnings.some((w) => w.includes('ultra')), JSON.stringify(result.data.run.warnings));
});


test('默认 auto，旧 yolo 记忆迁移，显式 yolo 仍须确认', () => {
  const isolated = path.join(temp, 'permission-state');
  fs.mkdirSync(isolated);
  const extra = { KIMI_COLLABORATOR_STATE_HOME: isolated, FAKE_NO_FLAGS: '1', FAKE_RUN_LOG: path.join(temp, 'permission.log') };
  const command = ['run', workspace, '--model', SUPPORTED, '--prompt', '权限测试'];
  const status = run(['status', workspace], extra);
  assert.equal(status.data.workspaceDefault.permissionMode, 'auto');
  const fresh = run(command, extra);
  assert.equal(fresh.status, 0, JSON.stringify(fresh.data));
  assert.equal(fresh.data.run.effectivePermissionMode, 'auto');
  let launched = fs.readFileSync(extra.FAKE_RUN_LOG, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(!launched.at(-1).argv.includes('--auto') && !launched.at(-1).argv.includes('--yolo'));

  assert.equal(run(['bind', '--conv-id', 'conv-legacy', workspace, '--model', SUPPORTED, '--permission', 'yolo'], extra).status, 0);
  const legacy = run([...command, '--conv-id', 'conv-legacy'], extra);
  assert.equal(legacy.status, 0, JSON.stringify(legacy.data));
  assert.equal(legacy.data.run.permissionMode, 'auto');
  assert.ok(legacy.data.run.warnings.some((w) => w.includes('旧的项目或对话记忆')));
  const saved = JSON.parse(fs.readFileSync(path.join(isolated, 'antigravity-kimi-status.json'), 'utf8'));
  assert.equal(saved.conversations['conv-legacy'].permissionMode, 'auto');
  assert.equal(Object.values(saved.workspaceDefaults)[0].permissionMode, 'auto');

  const blocked = run([...command, '--permission', 'yolo'], extra);
  assert.equal(blocked.data.blocked.code, 'PERMISSION_UNSUPPORTED');
  const allowed = run([...command, '--permission', 'yolo', '--allow-auto'], extra);
  assert.equal(allowed.status, 0, JSON.stringify(allowed.data));
  assert.equal(allowed.data.run.permissionMode, 'yolo');
  assert.equal(allowed.data.run.effectivePermissionMode, 'auto');
  assert.equal(allowed.data.run.permissionDowngraded, true);

  const rebound = run(['bind', '--conv-id', 'conv-rebind', workspace, '--model', SUPPORTED], extra);
  assert.equal(rebound.data.binding.permissionMode, 'auto');
  assert.ok(rebound.data.warnings.some((w) => w.includes('旧的项目记忆')));
});

test('支持权限参数的 CLI 保留显式 yolo', () => {
  const isolated = path.join(temp, 'supported-permission-state'); fs.mkdirSync(isolated);
  const log = path.join(temp, 'yolo-supported.log');
  const result = run(['run', workspace, '--model', SUPPORTED, '--permission', 'yolo', '--prompt', '权限测试'], { KIMI_COLLABORATOR_STATE_HOME: isolated, FAKE_RUN_LOG: log });
  assert.equal(result.status, 0, JSON.stringify(result.data));
  assert.equal(result.data.run.effectivePermissionMode, 'yolo');
  assert.ok(JSON.parse(fs.readFileSync(log, 'utf8').trim()).argv.includes('--yolo'));
});
