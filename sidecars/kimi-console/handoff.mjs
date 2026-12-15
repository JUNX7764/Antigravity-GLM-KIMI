import { findSessionDir, readWireTurns, resolveSessionModel, gitSnapshot, parseGitStatus } from '../../skills/kimi/scripts/kimi-lib.mjs';

export function normalizeMessage(text) {
  return String(text).replace(/\r\n?/g, '\n').replace(/\n(?:[\t ]*\n)+/g, '\n').trim();
}

export function summarizeSession(session, config) {
  if (!session?.id) return { turns: [], lastModel: null, text: '新开独立会话。' };
  const dir = session.sessionDir || findSessionDir(session.id);
  const turns = readWireTurns(dir, { maxTurns: 4, maxChars: 700 });
  const lastModel = resolveSessionModel(dir, config);
  const model = lastModel.alias || lastModel.modelId || '未知';
  const text = [`上次模型：${model}`, ...turns.map((t, i) => `第 ${i + 1} 轮：\n用户：${t.user || '（无文本）'}\nKimi：${t.assistant || '（无文本回复）'}`)].join('\n');
  return { turns, lastModel, text };
}

export function buildHandoff(session, binding, workspace, config) {
  const summary = summarizeSession(session, config);
  const git = gitSnapshot(workspace);
  const files = parseGitStatus(git.status).map((f) => `${f.code} ${f.path}`);
  const changes = git.isRepo ? files.join('\n') || '无' : 'Git 信息不可用，未统计文件改动';
  const title = session?.title || binding?.sessionTitle || '新开独立会话';
  const text = `仅用 Antigravity：请接手以下 Kimi 会话，后续不再调用 Kimi。\n[交接信息]\n会话：${title}\n工作目录：${workspace}\n上次模型：${summary.lastModel?.alias || summary.lastModel?.modelId || binding?.model || '未知'}\n[最近进展]\n${summary.text}\n[当前 Git 改动文件]\n${changes}\n请根据以上上下文继续处理。`;
  return { title, workspace, summary, files, git, text: normalizeMessage(text) };
}
