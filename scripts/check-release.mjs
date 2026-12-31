#!/usr/bin/env node
// Local check: every deliverable in the working tree must be in the Git index.
// CI adds --clean. Installed copies have no Git metadata and use --source-only.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import { renderConsole } from '../sidecars/kimi-console/page.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const backend = 'skills/kimi/scripts';
const ui = 'sidecars/kimi-console';
const inputs = [
  'plugin.json', 'hooks.json', 'rules/AGENTS.md', 'skills/kimi/SKILL.md',
  'scripts/install.sh', 'scripts/prepare-install.mjs', 'scripts/doctor.sh', 'scripts/check-release.mjs',
  ...['run-kimi', 'kimi-lib', 'telemetry-hook', 'collaboration-runner', 'update-plugin'].map(s => backend + '/' + s + '.mjs'),
  ...['sidecar.json', 'index.html', 'console.css', 'console.js', 'server.mjs', 'history-worker.mjs',
    'maintenance.mjs', 'page.mjs'].map(s => ui + '/' + s),
];
const release = [
  '.github/workflows/regression.yml', 'README.md', 'docs/COLLABORATION.md',
  'scripts/test-full.sh', 'scripts/test-release.sh', 'scripts/test-kap.mjs', 'scripts/test-oauth.mjs', 'scripts/verify-agy.mjs',
  'tests/kimi-team.test.mjs', 'tests/kimi-storage.test.mjs', 'tests/kimi-console.test.mjs',
];

function check(mode) {
  const sourceOnly = mode === '--source-only';
  if (mode && !sourceOnly && mode !== '--clean') throw Error('仅支持 --source-only 或 --clean');
  const files = new Set(sourceOnly ? inputs : [...inputs, ...release]);
  const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
  const manifest = JSON.parse(read('plugin.json'));
  if (manifest.name !== 'kimi-collaborator' || !manifest.version || !manifest.logo)
    throw Error('插件清单缺少名称、版本或图标');
  files.add(manifest.logo);
  const extraDirs = sourceOnly ? [] : ['tests', 'docs', 'assets', '.github/workflows'];
  for (const dir of [backend, ui, 'scripts', ...extraDirs]) {
    for (const name of fs.readdirSync(path.join(root, dir))) {
      if (/\.(m?js|json|sh|html|css|md|gif|svg|ya?ml)$/.test(name)) files.add(dir + '/' + name);
    }
  }
  for (const file of files) {
    const info = fs.lstatSync(path.join(root, file), { throwIfNoEntry: false });
    if (!info?.isFile() || !info.size) throw Error('交付文件缺失、为空或不属于普通文件 ' + file);
    if (file.endsWith('.json')) JSON.parse(read(file));
    if (!file.endsWith('.mjs') || file.startsWith('tests/')) continue;
    // Include relative imports, worker URLs and re-exports without running any CLI entrypoint.
    for (const [, spec] of read(file).matchAll(/(?:\bfrom\s+|\bimport\s*\(?\s*|\bnew URL\(\s*)['"](\.{1,2}\/[^'"]+\.mjs)['"]/g))
      files.add(path.normalize(path.join(path.dirname(file), spec)));
  }
  const page = renderConsole(manifest.version);
  const script = page.match(/<script>([\s\S]+?)<\/script>/)?.[1];
  if (!script || /\/\*__[A-Z_]+__\*\//.test(page)) throw Error('控制台脚本未完整内联');
  new Script(script, { filename: 'console-bundle.js' });
  if (!sourceOnly) {
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    const tracked = new Set(git('ls-files', '--cached', '-z').split('\0'));
    const missing = [...files].filter(file => !tracked.has(file));
    if (missing.length) throw Error('以下交付文件未被 Git 跟踪\n' + missing.join('\n'));
    if (git('ls-files', '--unmerged', '-z')) throw Error('Git 中仍有未解决的文件冲突');
    if (mode === '--clean' && git('status', '--porcelain', '-z', '--untracked-files=no'))
      throw Error('工作区或暂存区尚有未提交更改，不能作为干净检出验收');
  }
  console.log('通过文件清单与控制台组装检查，核对 ' + files.size + ' 个文件' +
    (sourceOnly ? '（仅文件）' : mode === '--clean' ? '（干净检出）' : '（工作区及 Git 跟踪状态）'));
}
try { check(process.argv[2]); }
catch (error) { console.error(error.message); process.exitCode = 1; }
