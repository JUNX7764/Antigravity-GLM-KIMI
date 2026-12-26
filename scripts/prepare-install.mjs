#!/usr/bin/env node
// Build an installable copy without modifying the checkout or downloaded archive.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const omitted = new Set(['.git', '.github', '.tmp', 'node_modules', '.venv', '__pycache__']);
const skipEntry = name => omitted.has(name) || name === '.DS_Store' ||
  /^\.env(?:\.|$)|\.(?:log|tmp|bak)$/i.test(name);
const docs = ['skills/kimi/SKILL.md', 'rules/AGENTS.md'];
export const defaultInstallDir = () => path.join(os.homedir(), '.gemini/config/plugins/kimi-collaborator');
export const shellQuote = (value) => `'${value.replace(/'/g, "'\\''")}'`;

function inlineCode(value) {
  const longest = Math.max(0, ...Array.from(value.matchAll(/`+/g), (m) => m[0].length));
  const ticks = '`'.repeat(longest + 1);
  return `${ticks}${value}${ticks}`;
}

export function prepareInstall(source, destination, installDir) {
  if (!path.isAbsolute(installDir) || /[\r\n]/.test(installDir)) throw new Error('安装目录必须是无换行的绝对路径');
  if (fs.existsSync(destination)) throw new Error('准备目录已存在');
  const root = path.resolve(source);
  fs.mkdirSync(destination, { recursive: true });
  for (const name of fs.readdirSync(root)) {
    if (skipEntry(name)) continue;
    fs.cpSync(path.join(root, name), path.join(destination, name), {
      recursive: true,
      verbatimSymlinks: true,
      filter: (entry) => {
        if (skipEntry(path.basename(entry))) return false;
        if (fs.lstatSync(entry).isSymbolicLink()) throw new Error(`安装包不支持符号链接：${entry}`);
        return true;
      },
    });
  }
  for (const doc of docs) if (!fs.existsSync(path.join(destination, doc))) throw new Error(`安装包缺少 ${doc}`);
  const skillFile = path.join(destination, docs[0]);
  let skill = fs.readFileSync(skillFile, 'utf8');
  const commands = [['node ', 'skills/kimi/scripts/run-kimi.mjs'], ['node ', 'skills/kimi/scripts/kimi-lib.mjs'], ['bash ', 'scripts/doctor.sh']];
  const render = (text) => {
    for (const [prefix, rel] of commands) text = text.replaceAll(prefix + rel, () => prefix + shellQuote(path.join(installDir, rel)));
    return text;
  };
  // Preserve Markdown code spans when a path itself contains backticks.
  skill = skill.replace(/`(node skills\/kimi\/scripts\/(?:run-kimi|kimi-lib)\.mjs[^`\n]*)`/g, (_match, command) => inlineCode(render(command)));
  skill = render(skill);
  // A run of backticks in a valid path must not close a Markdown code fence.
  const fenceLength = Math.max(3, 1 + Math.max(0, ...Array.from(installDir.matchAll(/`+/g), (m) => m[0].length)));
  if (fenceLength > 3) skill = skill.replace(/^```(bash)?$/gm, (_match, lang = '') => `${'`'.repeat(fenceLength)}${lang}`);
  fs.writeFileSync(skillFile, skill);
  const ruleFile = path.join(destination, docs[1]);
  const rule = fs.readFileSync(ruleFile, 'utf8').replaceAll('插件目录中的 `skills/kimi/SKILL.md`', () => inlineCode(path.join(installDir, docs[0])));
  fs.writeFileSync(ruleFile, rule);
}

// Check every installed file against the exact tree that passed strict validation.
export function verifyInstalled(prepared, installed) {
  function walk(root, rel = '') {
    const result = [];
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = path.join(rel, entry.name);
      if (entry.isDirectory()) result.push(...walk(root, child));
      else if (entry.isFile()) result.push(child);
      else throw new Error(`实际安装内容含特殊文件：${child}`);
    }
    return result;
  }
  const expected = walk(prepared);
  const actual = walk(installed);
  if (JSON.stringify(expected) !== JSON.stringify(actual)) throw new Error('实际安装文件清单不一致');
  for (const file of expected) {
    if (!fs.readFileSync(path.join(prepared, file)).equals(fs.readFileSync(path.join(installed, file)))) throw new Error(`实际安装内容不一致：${file}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [action, ...args] = process.argv.slice(2);
    if (action === 'prepare' && args.length === 3) prepareInstall(...args);
    else if (action === 'verify' && args.length === 2) verifyInstalled(...args);
    else throw new Error('用法：prepare-install.mjs prepare <来源> <副本> <安装绝对路径> | verify <副本> <安装目录>');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
