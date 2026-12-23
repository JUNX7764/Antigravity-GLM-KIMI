import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { prepareInstall, shellQuote } from '../scripts/prepare-install.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function removeTemp(temp, t) {
  try { fs.rmSync(temp, { recursive: true, force: true }); }
  catch (error) { t.diagnostic(`临时目录未能删除，已保留：${temp} (${error.message})`); }
}

test('安装入口为实际路径生成命令，隔离源码并验证真正安装目录', (t) => {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-install-test-')));
  try {
    const source = path.join(temp, 'source');
    const sourceAlias = path.join(temp, 'source-alias');
    const dest = path.join(temp, "用户 空格 '$`!", 'kimi-collaborator');
    const binDir = path.join(temp, 'bin');
    const log = path.join(temp, 'calls');
    fs.mkdirSync(binDir);
    fs.mkdirSync(source);
    fs.symlinkSync(source, sourceAlias, 'dir');
    for (const name of fs.readdirSync(root)) {
      if (!['.git', '.tmp', 'node_modules'].includes(name)) fs.cpSync(path.join(root, name), path.join(source, name), { recursive: true, filter: (p) => !['.git', '.tmp', 'node_modules'].includes(path.basename(p)) });
    }
    for (const name of ['.git', '.github', '.tmp', 'node_modules', 'sidecars/kimi-console/node_modules']) {
      fs.mkdirSync(path.join(source, name), { recursive: true });
      fs.writeFileSync(path.join(source, name, 'sentinel'), 'never install');
    }
    const skill = path.join(source, 'skills/kimi/SKILL.md');
    const original = fs.readFileSync(skill, 'utf8');
    const agy = path.join(binDir, 'agy');
    fs.writeFileSync(agy, `#!/usr/bin/env node\nconst fs=require('fs'); const a=process.argv.slice(2); fs.appendFileSync(process.env.FAKE_LOG,JSON.stringify(a)+'\\n'); if(a[1]==='install') fs.cpSync(a[2],process.env.KIMI_PLUGIN_INSTALL_DIR,{recursive:true});\n`, { mode: 0o755 });
    const run = spawnSync('bash', [path.join(sourceAlias, 'scripts/install.sh')], { encoding: 'utf8', env: { ...process.env, KIMI_PLUGIN_INSTALL_DIR: dest, KIMI_UPDATE_AGY_BIN: agy, FAKE_LOG: log } });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(fs.readFileSync(skill, 'utf8'), original);
    const actual = fs.readFileSync(path.join(dest, 'skills/kimi/SKILL.md'), 'utf8');
    assert.ok(actual.includes(`node ${shellQuote(path.join(dest, 'skills/kimi/scripts/run-kimi.mjs'))} bind`));
    assert.ok(actual.includes(`bash ${shellQuote(path.join(dest, 'scripts/doctor.sh'))}`));
    const sourceRule = fs.readFileSync(path.join(source, 'rules/AGENTS.md'), 'utf8');
    const installedRule = fs.readFileSync(path.join(dest, 'rules/AGENTS.md'), 'utf8');
    assert.ok(sourceRule.includes('读取 插件目录中的 `skills/kimi/SKILL.md` 执行'));
    // The path includes a backtick, so the generated Markdown needs exactly a double-backtick code span.
    assert.ok(installedRule.includes(`读取 \`\`${path.join(dest, 'skills/kimi/SKILL.md')}\`\` 执行`));
    assert.ok(!installedRule.includes('插件目录中的 `skills/kimi/SKILL.md`'));
    for (const name of ['.git', '.github', '.tmp', 'node_modules', 'sidecars/kimi-console/node_modules']) assert.equal(fs.existsSync(path.join(dest, name)), false, name);
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(calls.map((a) => a.slice(0, 2).join(' ')), ['plugin validate', 'plugin install', 'plugin validate', 'plugin enable']);
    assert.equal(calls[0][3], calls[1][2]);
    assert.equal(calls[2][3], dest);
    // The exact displayed shell prefix passes the intended path even with quotes and shell metacharacters.
    const quoted = spawnSync('bash', ['-c', `printf '%s' ${shellQuote(path.join(dest, 'scripts/doctor.sh'))}`], { encoding: 'utf8' });
    assert.equal(quoted.stdout, path.join(dest, 'scripts/doctor.sh'));

    // Installation must still succeed and report a recoverable path if trash is unavailable or fails.
    const failingTrash = path.join(binDir, 'trash');
    fs.writeFileSync(failingTrash, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const secondDest = path.join(temp, 'second-install');
    const retained = spawnSync('bash', [path.join(source, 'scripts/install.sh')], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, TMPDIR: temp, KIMI_PLUGIN_INSTALL_DIR: secondDest, KIMI_UPDATE_AGY_BIN: agy, FAKE_LOG: log },
    });
    assert.equal(retained.status, 0, retained.stderr);
    const retainedPath = retained.stderr.match(/临时目录未能移入废纸篓，已保留：([^\n]+)/)?.[1];
    assert.ok(retainedPath, retained.stderr);
    assert.ok(fs.existsSync(retainedPath));
  } finally { removeTemp(temp, t); }
});

test('准备副本拒绝缺失文档、符号链接和非绝对安装路径', (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-prepare-test-'));
  try {
    const source = path.join(temp, 'source'); fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'plugin.json'), '{}');
    assert.throws(() => prepareInstall(source, path.join(temp, 'a'), 'relative'), /绝对路径/);
    assert.throws(() => prepareInstall(source, path.join(temp, 'b'), path.join(temp, 'installed')), /缺少/);
    fs.symlinkSync('/tmp', path.join(source, 'link'));
    assert.throws(() => prepareInstall(source, path.join(temp, 'c'), path.join(temp, 'installed')), /符号链接/);
  } finally { removeTemp(temp, t); }
});
