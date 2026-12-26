// The host serves one HTML document. Keep the source files separate and inline them locally.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const sections = ['team', 'storage', 'configuration', 'run-panel', 'conversation', 'updates', 'changes'];

function fill(template, marker, value) {
  if (!template.includes(marker) || template.indexOf(marker) !== template.lastIndexOf(marker))
    throw Error('控制台模板占位符缺失或重复 ' + marker);
  return template.replace(marker, () => value);
}

export function renderConsole(version, root = here) {
  const read = name => fs.readFileSync(path.join(root, name), 'utf8');
  let script = read('console.js');
  for (const section of sections) {
    const marker = '/*__' + section.toUpperCase().replaceAll('-', '_') + '__*/';
    script = fill(script, marker, read(section + '.js'));
  }
  let page = fill(read('index.html'), '__PLUGIN_VERSION__', version || '—');
  page = fill(page, '/*__CONSOLE_CSS__*/', read('console.css'));
  return fill(page, '/*__CONSOLE_JS__*/', script);
}
