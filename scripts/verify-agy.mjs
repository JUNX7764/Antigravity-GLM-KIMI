// Read a single agy --output-format stream-json result from stdin. A successful
// conversation is not a Kimi receipt. Always match host, project, time and run.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readStatus, normalizeConvId, sameDir } from '../skills/kimi/scripts/kimi-lib.mjs';
import { snapshot } from '../skills/kimi/scripts/collaboration.mjs';
import { settled } from '../skills/kimi/scripts/tower-workspace.mjs';

export function verifyDispatch(text, workspace, since, mode, state = readStatus(), load = snapshot) {
  if (!workspace || !Number.isSafeInteger(since) || since < 1e12 || !['swarm', 'tower'].includes(mode))
    throw Error('需要工作目录、派活前的毫秒时间戳和 swarm 或 tower');
  const events = text
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  const last = events.at(-1)?.result;
  if (
    events.some(
      (e) =>
        e.result?.denied_actions?.length ||
        e.step_update?.tool_info?.error?.message?.includes('permission check failed'),
    )
  )
    throw Error('宿主拒绝了操作。请先核实插件任务记录，必要时在交互模式单次授权。');
  if (
    events.at(-1)?.event !== 'result' ||
    last?.status !== 'SUCCESS' ||
    !last.conversation_id ||
    events.filter((e) => e.event === 'result').length !== 1
  )
    throw Error('未确认唯一成功的宿主结果');
  const id = normalizeConvId(last.conversation_id);
  const runs = Object.values(state.runs).filter(
    (r) => r.convId === id && r.startedAt >= since && sameDir(workspace, r.workspace) && r.execution === mode,
  );
  const identifiers = String(last.response).match(/[\w-]+/g) || [];
  if (runs.length !== 1 || !runs[0].runId || !identifiers.includes(runs[0].runId))
    throw Error('未匹配到本轮唯一的 Kimi 运行编号，请先查看控制台，不要重复派活。');
  const r = runs[0],
    team = load(r.runId, r);
  if (
    r.status !== 'done' ||
    !r.sessionId ||
    !Number.isSafeInteger(team?.finishedAt) || team.startedAt !== r.startedAt || team.finishedAt < r.startedAt ||
    team.error || team.issues?.total || r.team?.issues?.total || r.intercepted ||
    team.execution !== mode ||
    team.sessionId !== r.sessionId ||
    team.runId !== r.runId ||
    !Array.isArray(team.tasks) || team.tasks.some(t => t.status !== 'ended') ||
    (mode === 'swarm'
      ? !team.tasks.some(t => t.kind === 'subagent' && t.index != null) ||
        team.tasks.some(t => t.outcome !== 'completed')
      : !r.delivery?.tip || r.delivery.blocked !== false || team.delivery?.tip !== r.delivery.tip ||
        team.delivery.blocked !== false || !Array.isArray(team.missions) || !settled(team.missions))
  )
    throw Error('未确认子任务结束或 Tower 交付未通过检查，请核实 ' + r.runId);
  return { ok: true, runId: r.runId, sessionId: r.sessionId, execution: mode, status: r.status };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [, , workspace, since, mode] = process.argv;
    console.log(JSON.stringify(verifyDispatch(fs.readFileSync(0, 'utf8'), workspace, Number(since), mode)));
  } catch (e) {
    console.error(JSON.stringify({ ok: false, error: e.message }));
    process.exitCode = 1;
  }
}
