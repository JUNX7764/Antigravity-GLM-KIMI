// One detached process per run. Keep the KAP bearer in memory only.
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Kap } from './kap-client.mjs';
import { RequestMeter } from './request-meter.mjs';
import {
  findSessionDir,
  readStatus,
  runDeadline,
  parseKimiConfig,
  modelRoute,
  kimiBinSignature,
} from './kimi-lib.mjs';
import { storage, save, Usage, ToolIssues, instructions, poolModels, finalItems } from './collaboration.mjs';
import { towerState, missionsOf, reviewsOf, prepareTower, settled, towerDiff } from './tower-workspace.mjs';

process.umask(0o077);
const emit = (event) => process.stdout.write(JSON.stringify(event) + '\n');
let stopping = false, meter;
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'])
  process.on(sig, () => {
    stopping = true;
    meter?.stop();
  });
const short = (s, n = 800) => String(s || '').slice(0, n);
const at = (t) => Date.parse(t) || 0;
async function main() {
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  const { run, prompt, binSignature } = JSON.parse(input);
  if (run.runId !== process.argv[2]) throw Error('任务标识不匹配');
  const dir = storage(run.runId, true);
  const tower = run.execution === 'tower';
  const team = {
    runId: run.runId,
    workspace: run.workspace,
    convId: run.convId,
    towerKey: run.towerKey,
    execution: run.execution,
    phase: '正在准备',
    startedAt: run.startedAt,
    tasks: [],
    missions: [],
    interactions: [],
    concurrency: run.concurrency,
    budget: run.budget,
    budgetBasis: run.budgetBasis,
    workerModel: run.workerModel,
  };
  const usage = new Usage(run.startedAt);
  const issues = new ToolIssues(run.startedAt);
  const tasks = new Map(),
    seen = new Set();
  let last = Date.now(),
    published = 0,
    progress = '',
    lastText = '',
    sessionDir,
    kap,
    cwd;
  let latestFrame = 0,
    lastSave = 0,
    liveCursor = 0;
  let seenTasks = false,
    swarmInvoked = false,
    started = false,
    complete = false,
    quiet = 0;
  function publish(phase, force = false) {
    team.phase = phase;
    team.tasks = [...tasks.values()];
    team.usage = meter ? meter.budget.data(usage.records) : usage.data(run.budgetBasis);
    if (meter && run.budget && team.usage.incomplete && !meter.budget.fault)
      meter.budget.fault = '部分请求缺少服务商回执，无法继续控制预算。';
    team.issues = issues.summary();
    team.updatedAt = Date.now();
    // Limit disk churn for large swarms while still publishing control changes promptly.
    const changed = latestFrame > lastSave || !lastSave || last > lastSave;
    if (force || changed || team.updatedAt - lastSave >= 1800 || team.interactions.length) {
      save(dir, 'team.json', team);
      lastSave = team.updatedAt;
    }
    const summary = {
      phase,
      agents: team.tasks.filter((t) => t.kind === 'subagent').length,
      active: team.tasks.filter((t) => t.kind === 'subagent' && t.status === 'running').length,
      failed: team.tasks.filter((t) => t.status === 'ended' && t.outcome !== 'completed').length,
      missions: team.missions.length,
      tokens: team.usage.total,
      budgetUsed: team.usage.budgetUsed,
      usageIncomplete: team.usage.incomplete || team.usage.pending > 0,
      missingReceipts: team.usage.missing,
      pendingReceipts: team.usage.pending,
      reserved: team.usage.reserved,
      issues: team.issues,
      execution: run.execution,
    };
    const nextProgress = JSON.stringify(summary);
    if (force || progress !== nextProgress || published < last) {
      emit({ type: 'team.progress', session_id: team.sessionId, summary, activity: last });
      progress = nextProgress;
      published = Date.now();
    }
  }
  function track(f) {
    if (at(f.started_at) < run.startedAt && f.status !== 'running') return;
    const prior = tasks.get(f.task_id);
    const task = {
      ...prior,
      id: f.task_id,
      owner: f.agent_id || 'main',
      agent: f.child_agent_id,
      name: short(f.description, 200),
      model: f.model,
      effort: f.thinking,
      index: f.swarm_index,
      status: f.status,
      outcome: f.outcome,
      phase: f.phase,
      startedAt: f.started_at,
      endedAt: f.ended_at,
      result: short(f.result_summary, 3000),
      parent: f.parent_tool_call_id,
      kind: f.kind,
      detached: f.detached,
    };
    tasks.set(task.id, task);
    if (f.swarm_index !== undefined) swarmInvoked = true;
    last = Date.now();
  }
  function onEvent(f) {
    if (f.type === 'turn.started') quiet = 0;
    if (['task.list', 'task', 'turn.ended'].includes(f.type)) latestFrame = Date.now();
    if (f.type === 'task.list') {
      seenTasks = true;
      const listed = new Set();
      for (const t of f.tasks) {
        listed.add(t.task_id);
        track({ ...t, agent_id: f.agent_id });
      }
      for (const t of tasks.values())
        if (t.status === 'running' && t.owner === f.agent_id && !listed.has(t.id)) t.status = 'unknown';
    }
    if (f.type === 'task') track(f);
    if (!started || f.agent_id !== 'main') return;
    if (['item.started', 'item.ended', 'item.updated', 'turn.started', 'turn.ended'].includes(f.type))
      last = Date.now();
    if (f.type === 'item.ended') readItem(f.item);
    if (f.type === 'turn.ended') team.lastOutcome = f.turn?.outcome;
  }
  function readItem(item) {
    issues.item('main', item);
    if (seen.has(item.item_id)) return;
    seen.add(item.item_id);
    if (item.type === 'assistant_message' && item.text) {
      lastText = short(item.text, 16000);
      emit({ role: 'assistant', content: lastText });
    }
    if (item.type === 'tool_call') {
      emit({
        role: 'assistant',
        tool_calls: [{ id: item.item_id, function: { name: item.name, arguments: '{}' } }],
      });
      if (item.name === 'AgentSwarm') {
        swarmInvoked = true;
        for (const ref of item.agent_refs || []) {
          const t = tasks.get(ref.task_id);
          if (t && ref.swarm_index != null)
            t.prompt = short(
              item.input?.prompt_template?.replaceAll(
                '{{item}}',
                () => item.input?.items?.[ref.swarm_index - 1] || '',
              ),
              3000,
            );
        }
      }
    }
  }
  async function details(t) {
    const reply = await kap.session('/agents/' + t.agent + '/turns?page_size=3');
    const items = reply.turns
      .filter(turn => at(turn.started_at) >= run.startedAt)
      .sort((a, b) => at(a.started_at) - at(b.started_at))
      .flatMap((turn) => turn.items || []);
    for (const item of items) issues.item(t.agent, item);
    t.tools = items
      .filter((i) => i.type === 'tool_call')
      .map((i) => ({ name: i.name, outcome: i.outcome }))
      .slice(-30);
    t.result = short(items.filter((i) => i.type === 'assistant_message').at(-1)?.text || t.result, 4000);
    t.prompt = short(items.find((i) => i.type === 'user_message')?.text || t.prompt, 3000);
    t.loaded = t.status === 'ended';
  }
  async function commands() {
    for (const f of fs.readdirSync(dir).filter((x) => /^cmd-[\da-f-]+\.json$/.test(x))) {
      const cmd = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      fs.renameSync(path.join(dir, f), path.join(dir, 'sent-' + f));
      try {
        if (cmd.action === 'stop') {
          const t = tasks.get(cmd.taskId);
          if (t?.status !== 'running') throw Error('子任务已结束');
          if (t.agent && !t.detached)
            await kap.session(':cancel', { agent_id: t.agent, include_background: true });
          else await kap.command('task.stop', { agent_id: t.owner, task_id: t.id });
          for (let i = 0; i < 30 && tasks.get(t.id)?.status === 'running'; i++) await sleep(100);
          if (tasks.get(t.id)?.status !== 'ended') throw Error('未确认子任务停止，请核实实际状态');
          if (tasks.get(t.id).outcome === 'completed') throw Error('子任务已自然完成');
        } else if (cmd.action === 'steer') {
          const t = tasks.get(cmd.taskId);
          if (cmd.taskId && (t?.status !== 'running' || !t.agent)) throw Error('子任务已结束');
          await kap.submit(cmd.id, cmd.text, { delivery: 'steer', ...(t ? { agent_id: t.agent } : {}) });
        } else if (cmd.action === 'answer') {
          const item = team.interactions.find((i) => i.interaction_id === cmd.interactionId);
          if (!item) throw Error('审批或问题已过期');
          const body =
            item.kind === 'approval'
              ? { kind: 'approval', decision: cmd.allow ? 'approved' : 'rejected' }
              : { kind: 'question', answers: cmd.answers };
          await kap.session('/interactions/' + encodeURIComponent(item.interaction_id), body);
          if (item.kind === 'approval' && !cmd.allow) issues.rejected(item);
        } else throw Error('无效的控制指令');
        save(dir, 'ack-' + cmd.id, { ok: true });
        last = Date.now();
      } catch (e) {
        save(dir, 'ack-' + cmd.id, { ok: false, error: e.message });
      }
    }
  }
  function towerCheck() {
    const state = towerState(cwd);
    if (state.sessionId !== kap.id) throw Error('检测到 Tower 主控变更，已中断');
    team.missions = missionsOf(state, reviewsOf(cwd));
  }
  try {
    publish('正在准备');
    cwd = tower ? prepareTower(run) : run.workspace;
    if (run.sessionId) usage.read(findSessionDir(run.sessionId));
    if (stopping) return;
    kap = new Kap(run, cwd, onEvent);
    publish('正在连接 Kimi');
    meter = new RequestMeter(run);
    const profile = await meter.start();
    if (stopping) return;
    await kap.start(profile);
    await kap.open();
    team.sessionId = kap.id;
    sessionDir = findSessionDir(kap.id);
    if (tower) towerCheck();
    const cfg = parseKimiConfig();
    const mainModel = cfg.models.find((m) => m.alias === run.model);
    if (
      !mainModel ||
      modelRoute(mainModel) !== run.route ||
      JSON.stringify(poolModels(cfg)) !== run.pool ||
      kimiBinSignature() !== binSignature
    )
      throw Error('派活前模型线路或 CLI 已变化');
    const current = readStatus();
    if (
      current.runs[run.runId]?.pid !== process.pid ||
      (run.bindingRevision && current.conversations[run.convId]?.revision !== run.bindingRevision)
    )
      throw Error('任务或会话绑定已变化');
    if (stopping) return;
    publish('正在派发', true);
    started = true;
    await kap.submit(run.runId, instructions(run, prompt, cwd));
    let sampled = 0;
    while (!stopping) {
      if (meter.budget.fault) throw Error(meter.budget.fault);
      if (kap.fault) throw Error(kap.fault);
      if (kap.socket.readyState !== 1) {
        seenTasks = false;
        quiet = 0;
        publish('正在重新连接', true);
        await kap.reconnect(() => stopping);
        continue;
      }
      const current = readStatus().runs[run.runId];
      if (!current || current.pid !== process.pid) throw Error('监督记录已变化');
      if ((current.supervised === false || current.supervisorPid !== process.ppid) &&
          runDeadline({ ...current, lastActivityAt: last }).at <= Date.now())
        throw Error('后台任务达到时限');
      if (tower) towerCheck();
      await commands();
      const s = await kap.session();
      if (s.pending_interaction !== 'none' || s.activity === 'blocked') {
        team.interactions = (await kap.session('/interactions')).items;
      } else team.interactions = [];
      const currentTasks = [...tasks.values()];
      const active = currentTasks.filter((t) => t.status === 'running');
      const idle = s.activity === 'idle' && !active.length && !team.interactions.length && seenTasks;
      if (idle) quiet ||= Date.now();
      else quiet = 0;
      const finalizing = quiet && Date.now() - quiet > 800;
      if (Date.now() - sampled > 1000 || finalizing) {
        sampled = Date.now();
        sessionDir ||= findSessionDir(kap.id);
        usage.read(sessionDir, issues);
        // Unsupported agent IDs cannot be queried and must not keep the final batch pending.
        const readable = t => typeof t.agent === 'string' && /^[\w-]+$/.test(t.agent);
        const ready = currentTasks.filter((t) => readable(t) && !t.loaded && t.status === 'ended');
        const running = active.filter(readable);
        if (running.length) ready.unshift(running[liveCursor++ % running.length]);
        await Promise.all(ready.slice(0, 6).map(async (t) => {
          const before = t.tools?.length;
          await details(t).catch(() => {
            t.loaded = t.status === 'ended';
          });
          if (t.tools?.length !== before) last = Date.now();
        }));
        if (finalizing && ready.length > 6) {
          publish('正在收集子任务结果');
          continue;
        }
      }
      const phase = team.interactions.length
        ? '等待你的决定'
        : active.length
          ? '执行中 · ' +
            active.length +
            ' 个子任务' +
            (tower && active.length > run.concurrency ? '（超过建议并发）' : '')
          : idle
            ? '正在核对结果'
            : tower
              ? 'Tower 正在调度'
              : 'Swarm 正在执行';
      publish(phase);
      if (finalizing && s.last_turn_outcome) {
        const transcript = await kap.session('/agents/main/turns?page_size=5');
        for (const item of finalItems(transcript.turns, run.startedAt)) readItem(item);
        if (s.last_turn_outcome !== 'completed') throw Error('主控未正常完成：' + s.last_turn_outcome);
        if (tower) {
          towerCheck();
          if (!settled(team.missions)) {
            if (Date.now() - quiet < 6500) {
              await sleep(500);
              continue;
            }
            throw Error('仍有任务未整合或没有完成的任务，已保留副本。请核对审查或阻塞项后继续。');
          }
          const diff = towerDiff({ ...run, sessionId: kap.id });
          team.delivery = { files: diff.files, tip: diff.tip, blocked: diff.blocked };
          if (diff.unreviewed) throw Error('存在未核实独立审查的提交，已保留副本，未应用至原项目。');
        } else if (!swarmInvoked || ![...tasks.values()].some((t) => t.index != null)) {
          throw Error('未确认 AgentSwarm 实际启动子任务，请检查模型工具调用能力或任务是否适合拆分。');
        }
        if ([...tasks.values()].some((t) => t.status !== 'ended' || (!tower && t.outcome !== 'completed')))
          throw Error('有子任务未成功结束或断线期间缺少结果，请核对后选择性重试');
        if (!lastText) throw Error('未收到主控的最终答复，请检查协作记录');
        if (
          (await kap.session()).activity !== 'idle' ||
          !quiet ||
          [...tasks.values()].some((t) => t.status === 'running')
        ) {
          quiet = 0;
          continue;
        }
        if (kap.fault) throw Error(kap.fault);
        if (kap.socket.readyState !== 1) continue;
        complete = true;
        break;
      }
      await sleep(400);
    }
  } catch (e) {
    if (!stopping) team.error = short(e.message || 'KAP 运行失败');
  } finally {
    meter?.stop();
    if (meter?.budget.pending) publish('正在核对服务商回执', true);
    await Promise.all([meter?.close(), kap?.close(!complete || stopping)]);
    if (kap?.resetFailed && !stopping)
      team.error = [team.error, '无法确认 Swarm 已退出，请核对会话模式'].filter(Boolean).join('。');
    if (sessionDir) usage.read(sessionDir, issues, true);
    if (meter && !stopping) {
      if (run.budget && meter.budget.data(usage.records).incomplete)
        meter.budget.fault ||= '部分请求缺少服务商回执，无法继续控制预算。';
      if (meter.budget.fault) team.error = meter.budget.fault;
    }
    const review = issues.summary();
    if (!stopping && review?.denied && !team.error) team.error = review.message;
    for (const t of tasks.values()) if (t.status === 'running') t.status = 'unknown';
    team.finishedAt = Date.now();
    const success = complete && !team.error && !stopping;
    publish(stopping ? '已中断' : review ? '待复核' : team.error ? '需要核对' : tower ? '等待验收' : '已完成', true);
    if (team.error) emit({ type: 'error', code: meter?.budget.fault ? 'KAP_BUDGET' :
      review?.denied ? 'KAP_PERMISSION_DENIED' : 'KAP_FAILED', message: team.error });
    if (success) emit({ type: 'session.resume_hint', session_id: team.sessionId });
    process.exitCode = stopping ? 130 : success ? 0 : 1;
  }
}
main().catch((e) => {
  emit({ type: 'error', code: 'TEAM_FAILED', message: short(e.message) });
  process.exitCode = 1;
});
