import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { modelRoute } from './kimi-lib.mjs';
import { isDeniedToolResult } from './run-progress.mjs';
export { teamStorage as storage, readTeamSnapshot as snapshot } from './kimi-lib.mjs';

// Reconnects can fill gaps in earlier turns after the final answer was streamed.
// Recover missed tool calls, but never append an old progress message as the result.
export function finalItems(turns, startedAt) {
  const items = turns
    .filter((turn) => Date.parse(turn.started_at) >= startedAt)
    .sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at))
    .flatMap((turn) => turn.items || [])
    .filter((item) => item.status === 'ended');
  const answer = items.findLast((item) => item.type === 'assistant_message' && item.text?.trim());
  const tools = items.filter((item) => item.type === 'tool_call');
  return answer ? [...tools, answer] : tools;
}

export function recommendation(text) {
  const build = /重构|开发|实现|迁移|改造|implement|refactor|migrat/i.test(text);
  const parallel = /多模块|跨模块|前后端|全栈|多分支|独立审查|分工|并行|多个|front.?end.*back.?end/i.test(text);
  const batch = /批量|逐[个份项]|多维度|全面审查|多角度|对比|并行|多份|batch|audit/i.test(text);
  if (build && parallel && !/只读|不要改|仅分析/.test(text))
    return { execution: 'tower', reason: '涉及多项可拆分的开发工作，适合独立分支与审查。' };
  if (batch || (parallel && !build)) return { execution: 'swarm', reason: '可分组并行检查，再汇总结果。' };
  return { execution: 'normal', reason: '任务范围集中，优先减少额外调度和用量。' };
}

export function poolModels(config) {
  const s = config.secondaryModel || {};
  const aliases = new Set(Object.keys(s.models || {}));
  if (s.default_model) aliases.add(s.default_model);
  for (const m of config.models)
    if (Array.isArray(s.providers) && s.providers.includes(m.provider)) aliases.add(m.alias);
  return [...aliases].sort().map((alias) => {
    const model = config.models.find((m) => m.alias === alias);
    return { alias, route: model ? modelRoute(model) : null, local: model?.isLocal };
  });
}

export function settings(opts, binding, config) {
  const execution = opts.execution ?? binding?.execution ?? 'normal';
  if (!['normal', 'swarm', 'tower'].includes(execution)) throw Error('执行模式必须是 normal、swarm 或 tower');
  if (execution === 'normal')
    return { execution, concurrency: 4, budget: 0, budgetBasis: 'net', workerModel: '', pool: '' };
  if (typeof WebSocket === 'undefined') throw Error('多 Agent 模式需要 Node.js 22.4+，普通模式仍可用');
  const concurrency = Number(opts.concurrency ?? binding?.concurrency ?? 4);
  const requested = opts.budget === undefined ? (binding?.budget ?? 0) : opts.budget;
  const budget = Number(requested);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) throw Error('并发数需为 1–32 的整数');
  if (!/^\d+$/.test(String(requested)) || !Number.isSafeInteger(budget))
    throw Error('Token 预算需为非负整数，0 表示不设限');
  // Preserve limits already authorized before 0.4.1, including on a resumed task.
  const budgetBasis = opts['budget-basis'] ?? binding?.budgetBasis ?? (binding?.budget ? 'total' : 'net');
  if (!['net', 'total'].includes(budgetBasis)) throw Error('预算口径必须是 net 或 total');
  const workerModel = opts['worker-model'] ?? binding?.workerModel ?? '';
  const models = poolModels(config);
  if (workerModel && !models.some((m) => m.alias === workerModel && m.route))
    throw Error('子模型不在 Kimi 可用模型池中，请重新选择');
  const pool = JSON.stringify(models);
  if (binding?.pool && !opts.rebind && binding.pool !== pool) throw Error('子模型池或线路已变更，请重新应用设置');
  return { execution, concurrency, budget, budgetBasis, workerModel, pool };
}

export function instructions(run, task, cwd) {
  const tower = run.execution === 'tower';
  return [
    tower
      ? '请使用 Tower。仅在本次独立副本内工作，禁止访问原项目或向远程推送。先拆分 mission，再按依赖调度。build 必须独立审查，通过后只整合至副本的 kimi-integration 分支。禁止跳过审查。所有任务收口后汇报。建议同时不超过 ' +
        run.concurrency +
        ' 个子任务。' +
        '将以下要求原样传入每个 Worker 的 instructions。先核对 Tower 实际分配的工作树（本副本根目录 ' +
        JSON.stringify(cwd) +
        '）。每条 Git 命令单独执行，始终使用 git -C "<工作树绝对路径>" status、git -C "<工作树绝对路径>" add -- <文件>、git -C "<工作树绝对路径>" commit -m "<说明>"。不要使用相对路径、cd 串联、仅设置 cwd 或在主目录提交。验证命令也要单独执行。若 CodeGuard 或 CodeReview 要求审批或拒绝，禁止尝试跳过、修改配置或反复重试，报告原因并暂停。' +
        '必须派独立 Reviewer 检查并如实给出结论。每次整合后先对后续分支执行 tower.rebase 再审查最新提交，保留审查记录。恢复时先核对存活进程和已暂存内容，勿重复已完成工作。'
      : '请使用 AgentSwarm 批量分工，按条汇总结果、指出失败项。不得并发编辑同一文件，不要提交或推送。',
    run.workerModel
      ? '为可选模型的子任务优先选择 ' + run.workerModel + '，按当前模型池参数要求调用。'
      : '由你按任务选择已配置的子模型。不能自行改模型池。',
    '用户授权的任务和限制如下：',
    task,
  ].join('\n');
}

export function save(dir, name, value) {
  const tmp = path.join(dir, randomUUID());
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, path.join(dir, name));
}
// KAP replays ended items after reconnects. A rejection may also arrive via the
// control receipt and the agent's wire. Keep one outcome per call, never its I/O.
export class ToolIssues {
  constructor(start) {
    this.start = start;
    this.calls = new Map();
    this.failures = new Map();
  }
  record(agent, id, tool, reason) {
    if (!id) return;
    const key = JSON.stringify([agent, id]);
    const old = this.failures.get(key);
    if (old?.reason === '用户拒绝' || (old && reason === '执行失败')) return;
    this.failures.set(key, { agent: /^[\w.-]{1,64}$/.test(agent) ? agent : 'agent',
      tool: tool && /^[\w.-]{1,80}$/.test(tool) ? tool : old?.tool || '工具', reason });
  }
  rejected(item) {
    this.record(item.agent_id || 'main', item.tool_call_id || item.interaction_id, item.request?.tool_name, '用户拒绝');
  }
  item(agent, item) {
    if (item.type !== 'tool_call' || item.status !== 'ended' || Date.parse(item.created_at) < this.start ||
        !['failed', 'rejected', 'denied', 'cancelled', 'killed', 'timed_out', 'error'].includes(item.outcome)) return;
    const error = typeof item.error === 'string' ? item.error : item.error?.message || '';
    const reason = /user rejected the approval/i.test(error) ? '用户拒绝'
      : ['rejected', 'denied'].includes(item.outcome) || isDeniedToolResult({ is_error: true }, error, item.name)
        || /\b(?:EPERM|EACCES|EROFS)\b|operation not permitted|permission denied|read.only file system/i.test(error) ? '权限拦截' : '执行失败';
    this.record(agent, item.item_id, item.name, reason);
  }
  wire(agent, event) {
    if (!event?.toolCallId) return;
    const key = JSON.stringify([agent, event.toolCallId]);
    if (event.type === 'tool.call') this.calls.set(key, event.name);
    if (event.type !== 'tool.result') return;
    const name = this.calls.get(key);
    this.calls.delete(key);
    if (event.result?.isError !== true) return;
    this.item(agent, { type: 'tool_call', item_id: event.toolCallId, name, status: 'ended',
      outcome: 'failed', error: event.result.output });
  }
  summary() {
    if (!this.failures.size) return;
    const items = [...this.failures.values()].sort((a, b) =>
      Number(a.reason === '执行失败') - Number(b.reason === '执行失败'));
    const rejected = items.filter(i => i.reason === '用户拒绝').length;
    const blocked = items.filter(i => i.reason === '权限拦截').length;
    const failed = items.length - rejected - blocked;
    const counts = [rejected && '用户拒绝 ' + rejected + ' 次', blocked && '权限拦截 ' + blocked + ' 次',
      failed && '工具执行失败 ' + failed + ' 次'].filter(Boolean);
    return { total: items.length, denied: rejected + blocked, items: items.slice(0, 20),
      message: counts.join('，') + '。请核对未完成的操作。' };
  }
}

// Incremental byte cursors prevent counting reconnects and overlapping turn totals.
// Only current-run wire records are considered. Estimates never become paid usage.
export class Usage {
  constructor(start) {
    this.start = start;
    this.offsets = new Map();
    this.rows = new Map();
    this.records = [];
  }
  read(dir, issues, final = false) {
    if (!dir) return;
    const agents = path.join(dir, 'agents');
    let entries;
    try { entries = fs.readdirSync(agents, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const d of entries) {
      if (!d.isDirectory() || !/^[\w-]+$/.test(d.name)) continue;
      const file = path.join(agents, d.name, 'wire.jsonl');
      let fd;
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile()) continue;
        const id = stat.dev + ':' + stat.ino;
        const previous = this.offsets.get(file);
        // Mark old bytes before resuming, so a large history doesn't delay the first budget check.
        if (stat.mtimeMs < this.start) {
          this.offsets.set(file, { id, offset: stat.size });
          continue;
        }
        const cursor = previous?.id === id && previous.offset <= stat.size ? previous.offset : 0;
        if (stat.size === cursor) continue;
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const opened = fs.fstatSync(fd);
        if (opened.dev !== stat.dev || opened.ino !== stat.ino) continue;
        const bytes = Buffer.alloc(Math.min(stat.size - cursor, 16 * 1024 * 1024));
        let offset = cursor;
        // Drain all remaining chunks on exit, including a complete JSON record
        // that the CLI did not terminate with a newline. Ignore partial JSON.
        do {
          const size = fs.readSync(fd, bytes, 0, Math.min(bytes.length, stat.size - offset), offset);
          if (!size) break;
          const end = final && offset + size === stat.size ? size : bytes.subarray(0, size).lastIndexOf(10) + 1;
          if (!end && size < 16 * 1024 * 1024) break;
          offset += end || size;
          this.offsets.set(file, { id, offset });
          this.consume(bytes.toString('utf8', 0, end), d.name, issues);
        } while (final && offset < stat.size);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    }
  }
  consume(text, agent, issues) {
    for (const line of text.split('\n')) {
      if (!line.includes('usage.record') && !(issues && /"tool\.(call|result)"/.test(line))) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (issues && event?.type === 'context.append_loop_event' && event.time >= this.start)
        issues.wire(agent, event.event);
      if (
        event?.type !== 'usage.record' ||
        event.usageScope !== 'turn' ||
        !(event.time >= this.start) ||
        !event.usage
      )
        continue;
      const u = event.usage;
      const source = u.source || 'unknown';
      const key = JSON.stringify([agent, event.model, source]);
      const row = this.rows.get(key) || {
        agent,
        model: event.model,
        source,
        input: 0,
        output: 0,
        read: 0,
        write: 0,
        total: 0,
        requests: 0,
      };
      const nums = [u.inputOther, u.output, u.inputCacheRead ?? 0, u.inputCacheCreation ?? 0];
      if (!nums.every((n) => Number.isSafeInteger(n) && n >= 0)) continue;
      const total = nums.reduce((a, b) => a + b, 0);
      this.records.push({ agent, model: event.model, source, total, output: nums[1], read: nums[2], write: nums[3] });
      row.requests++;
      row.input += nums[0];
      row.output += nums[1];
      row.read += nums[2];
      row.write += nums[3];
      row.total += total;
      this.rows.set(key, row);
    }
  }
  data(basis = 'net') {
    const rows = [...this.rows.values()];
    const total = rows.length ? rows.reduce((n, r) => n + r.total, 0) : null;
    const cacheRead = rows.length ? rows.reduce((n, r) => n + r.read, 0) : null;
    const budgetUsed = total == null || basis === 'total' ? total : total - cacheRead;
    return { rows, total, cacheRead, budgetUsed };
  }
}
