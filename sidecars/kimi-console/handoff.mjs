import { snapshot } from '../../skills/kimi/scripts/collaboration.mjs';
import { taskNotice } from '../../skills/kimi/scripts/task-events.mjs';
import { findSessionDir, readWireTurns, resolveSessionModel, gitSnapshot, parseGitStatus } from '../../skills/kimi/scripts/kimi-lib.mjs';

export function normalizeMessage(text) {
  return String(text).replace(/\r\n?/g, '\n').replace(/\n(?:[\t ]*\n)+/g, '\n').trim();
}

export function summarizeSession(session, config) {
  if (!session?.id) return { turns: [], lastModel: null, text: '新开独立会话。' };
  const dir = session.sessionDir || findSessionDir(session.id);
  const { turns, original, additions, checks, final } = readWireTurns(dir, { maxTurns: 4, maxChars: 1100, handoff: true });
  const lastModel = resolveSessionModel(dir, config);
  const model = lastModel.alias || lastModel.modelId || '未知';
  const text = [`上次模型：${model}`, ...turns.map((t, i) => `第 ${i + 1} 轮：\n用户：${t.user || '（无文本）'}\nKimi：${t.assistant || '（无文本回复）'}`)].join('\n');
  const lines = [text];
  if (original && original !== turns[0]?.user) lines.splice(1, 0, '最初要求：' + original);
  if (additions) lines.push('追加要求：' + additions);
  if (checks.length) lines.push('验证记录：' + checks.join('，'));
  if (final && !turns.at(-1)?.assistant.includes(final)) lines.push('最后回复：' + final);
  return { turns, lastModel, text: lines.join('\n') };
}

export function buildHandoff(session, binding, workspace, config, run) {
  const summary = summarizeSession(session, config);
  const git = gitSnapshot(workspace);
  const files = parseGitStatus(git.status).map((f) => `${f.code} ${f.path}`);
  const changes = git.isRepo && !git.statusUnavailable ? files.join('\n') || '无' : 'Git 信息不可用，未统计文件改动';
  const title = session?.title || binding?.sessionTitle || '新开独立会话';
  const collaborative = run && ['tower', 'swarm'].includes(run.execution);
  const team = collaborative && snapshot(run.runId, run);
  const issues = run?.team?.issues || team?.issues;
  const outcome = run ? [
    collaborative && !team && (run.detailsCleanedAt
      ? '协作详情已按确认移入废纸篓，以下保留任务摘要。'
      : '协作详情缺失或不匹配，请核对任务日志。'),
    team && '执行方式及进度：'+team.execution+' · '+team.phase,
    (run.team?.usageIncomplete || team?.usage?.incomplete) && '服务商回执不全，已知用量仅供核对，实际用量未知。',
    run.apiError?.code === 'KAP_BUDGET' && '已触发预算保护，禁止自动重试或提高预算。',
    team && '开发及审查记录（仅供核对）：'+JSON.stringify(team.missions.map(m=>({id:m.id,title:m.title,branch:m.branch,status:m.status,blockers:m.blockers,reviews:m.reviews?.map(r=>r.status)}))).slice(0,2400),
    team && '未完成子任务：'+JSON.stringify(team.tasks.filter(t=>t.outcome!=='completed').map(t=>t.name)).slice(0,900),
    run.towerKey && '独立副本：'+(run.cleanedAt?'已清理':run.appliedAt?'已应用至工作区':(run.delivery?.workspace||run.towerKey)+'，尚未应用到原项目'),
    collaborative && run.finalMessage && '主控报告：'+run.finalMessage.slice(0,1200),
    '最近任务：' + ({ done: '执行结束', timeout: '超时', stopped: '已停止', orphaned: '异常中断', failed: '失败', running: '运行中' }[run.status] || run.status),
    run.towerKey && run.delivery?.files?.length && '副本涉及文件：' + run.delivery.files.join('、'),
    run.git?.isRepo && !run.git.statusUnavailable && (run.towerKey ? '原项目同期涉及文件：' : '本轮涉及文件：') + (run.git.changedFiles?.join('、') || '无'),
    run.timeoutReason && (run.timeoutReason === 'idle' ? '长时间未收到进展' : '达到总时限'),
    taskNotice(run.background),
    issues?.message || (run.intercepted && '有工具操作被拒绝或拦截，请核对'),
    issues?.items?.slice(0, 6).map(i => [i.agent, i.tool, i.reason].join(' · ')).join('\n'),
    run.apiError?.code && '错误码：' + run.apiError.code,
    issues?.denied || run.intercepted ? '已拒绝或受限制的操作未执行。请保留这些限制，不要自动重试。'
      : (run.status !== 'done' || issues?.total || run.background?.failed || run.background?.running) && '待办：核对中断处和改动，补齐剩余工作并重新验证。',
  ].filter(Boolean).join('\n') : '';
  const text = `仅用 Antigravity：请接手以下 Kimi 会话，后续不再调用 Kimi。\n[交接信息]\n会话：${title}\n工作目录：${workspace}\n上次模型：${summary.lastModel?.alias || summary.lastModel?.modelId || binding?.model || '未知'}\n[最近进展]\n${summary.text}\n${outcome}\n[当前 Git 改动文件]\n${changes}\n请根据以上上下文继续处理。`;
  return { title, workspace, summary, files, git, text: normalizeMessage(text) };
}
