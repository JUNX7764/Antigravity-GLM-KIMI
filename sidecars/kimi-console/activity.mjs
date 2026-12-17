// Local, read-only view of the Kimi main agent's public messages and tool calls.
// Index the prompt boundaries so browsing a turn doesn't transport the entire session.
import fs from 'node:fs';
import path from 'node:path';
import { iterLines, oneLine, str, toInt, truncate, userInputText } from '../../skills/kimi/scripts/kimi-lib.mjs';

import { observeTask, turnUsage } from '../../skills/kimi/scripts/task-events.mjs';

const indexes = new Map();

function parse(line) {
  try { return JSON.parse(line); } catch { return null; } // The writer may be mid-record.
}

function roundIndex(file, stat) {
  const prev = indexes.get(file);
  const same = prev && prev.ino === stat.ino && prev.dev === stat.dev;
  if (same && prev.size === stat.size && prev.ctimeMs === stat.ctimeMs) return prev;
  // Only resume at a complete newline. A trailing fragment may finish on the next poll.
  const append = same && stat.size > prev.size && prev.complete;
  const rounds = append ? prev.rounds : [];
  const tasks = append ? prev.tasks : new Map();
  let usage = append ? prev.usage : null;
  let offset = append ? prev.size : 0;
  for (const line of iterLines(file, { startOffset: offset, endOffset: stat.size })) {
    if (/"(?:task.started|task.terminated|usage.record|profile.bind|config.update)"/.test(line)) {
      const e = parse(line);
      if (e?.type === 'task.started' || e?.type === 'task.terminated') observeTask(tasks, e);
      if (e?.type === 'usage.record' && e.usageScope === 'turn') usage = turnUsage(e);
      if ((e?.type === 'profile.bind' || e?.type === 'config.update') && e.modelAlias && usage?.model !== e.modelAlias) usage = null;
    }
    if (line.includes('"turn.prompt"')) {
      const e = parse(line);
      if (e?.type === 'turn.prompt' && e.turnId != null) {
        const title = e.origin?.kind === 'user' ? userInputText(e.input) : '';
        rounds.push({ id: String(e.turnId), time: e.time, title: oneLine(title, 64), offset });
      }
    }
    offset += Buffer.byteLength(line) + 1;
  }
  const { ino, dev, size, ctimeMs } = stat;
  const index = { ino, dev, size, ctimeMs, complete: offset === size, rounds, tasks, usage };
  indexes.delete(file);
  indexes.set(file, index);
  if (indexes.size > 4) indexes.delete(indexes.keys().next().value);
  return index;
}

function question(args) {
  if (!Array.isArray(args.questions)) return '';
  return args.questions.map((q) => {
    const options = Array.isArray(q?.options) ? q.options.map((o) => o?.label).filter(Boolean) : [];
    return [q?.question, options.join(' / ')].filter(Boolean).join('\n');
  }).join('\n\n');
}

function delegation(name, args) {
  if (name === 'AskUserQuestion') return { peer: '用户', text: question(args), background: args.background };
  if (name === 'Agent') return {
    peer: oneLine(args.subagent_type || args.resume, 48) || '子 Agent',
    text: args.prompt, background: args.run_in_background,
  };
  if (name === 'AgentSwarm') {
    const items = Array.isArray(args.items) ? args.items : [];
    const resumes = Object.entries(args.resume_agent_ids || {}).map(([key, text]) => key + ' · ' + text);
    return { peer: '子 Agent 组', text: [args.prompt_template, ...items, ...resumes].filter(Boolean).join('\n') };
  }
}

function toolDetail(name, args) {
  if (name === 'TodoList' && Array.isArray(args.todos)) {
    return args.todos.map((t) => t?.content).filter(Boolean).join('\n');
  }
  if (/^(Grep|Glob)$/i.test(name)) return [args.pattern, args.path].filter(Boolean).join(' · ');
  return [args.command, args.path, args.file_path, args.filePath, args.pattern, args.query,
    args.skill, args.title, args.description, args.url].find((v) => typeof v === 'string' && v.trim()) || '';
}

function readRound(file, round, endOffset, tasks) {
  const events = [], calls = new Map();
  let reason = '', clipped = false, budget = 1024 * 1024;
  const add = (event, text, limit = 512 * 1024) => {
    const value = str(text).trim();
    const max = Math.min(budget, limit);
    if (value.length > max) event.clipped = true;
    event.text = truncate(value, max);
    budget -= event.text.length;
    events.push(event);
    return event;
  };
  for (const line of iterLines(file, { startOffset: round.offset, endOffset })) {
    if (!/"(?:turn.prompt|turn.ended|prompt.steered|content.part|tool.call|tool.result)"/.test(line)) continue;
    const e = parse(line);
    if (!e) continue;
    const time = e.time;
    if (e.type === 'turn.ended' && String(e.turnId) === round.id) {
      reason = str(e.reason);
      continue;
    }
    if (budget <= 0 || events.length >= 2000) { clipped = true; continue; }
    if (e.type === 'turn.prompt') {
      if (e.origin?.kind === 'user') {
        const text = userInputText(e.input);
        if (text) add({ type: 'prompt', time }, text);
      } else if (e.origin?.kind === 'task') {
        add({ type: 'notification', time }, userInputText(e.input));
      }
    } else if (e.type === 'prompt.steered') {
      const text = userInputText(e.content);
      if (text) add({ type: 'steer', time }, text);
    } else if (e.type === 'context.append_loop_event') {
      const inner = e.event;
      if (!inner || (inner.turnId != null && String(inner.turnId) !== round.id)) continue;
      const key = str(inner.toolCallId);
      if (inner.type === 'content.part' && inner.part?.type === 'text' && typeof inner.part.text === 'string' && inner.part.text.trim()) {
        add({ type: 'assistant', time }, inner.part.text);
      } else if (inner.type === 'tool.call') {
        const name = oneLine(inner.name, 96) || '工具';
        const args = inner.args || {};
        const message = delegation(name, args);
        const call = message
          ? add({ type: 'request', time, name, peer: message.peer }, message.text || args.description || name)
          : add({ type: 'tool', time, name }, toolDetail(name, args), 2048);
        const task = key && tasks.get(key);
        if (task && name === 'Bash' && task.startedAt >= round.time) {
          call.status = task.status;
          call.durationMs = task.durationMs;
          call.background = true;
          if (task.exit != null) call.exitCode = task.exit;
        } else if (key) {
          if (name === 'Bash' && args.run_in_background) call.background = true;
          calls.set(key, { call, background: message?.background });
        }
      } else if (inner.type === 'tool.result' && calls.has(key)) {
        // Results usually have no turnId. Parallel calls may finish out of order.
        const { call, background } = calls.get(key);
        calls.delete(key);
        const result = inner.result || {};
        call.status = result.isError ? 'error' : call.background ? 'pending' : 'done';
        call.durationMs = toInt(result.durationMs);
        // Never send generic tool output (file contents, etc.) to the conversation.
        if (call.type === 'request') {
          const output = userInputText(result.output);
          if (output) add({
            type: 'response', time, peer: call.peer, status: call.status,
            receipt: !!background || !!result.isError,
          }, output, 65536);
        } else if (result.isError && /^(Bash|Shell|Read|Edit|Write|Glob|Grep)$/.test(call.name)) {
          call.error = oneLine(result.output, 240);
        }
      }
    }
  }
  return { events, reason, clipped };
}

export function readActivity(dir, turnId, runs, previousVersion) {
  const file = path.join(dir, 'agents/main/wire.jsonl');
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  const index = stat && roundIndex(file, stat);
  const rounds = index?.rounds || [];
  if (!rounds.length) return { rounds: [], events: [] };
  const i = turnId == null ? rounds.length - 1 : rounds.findIndex((r) => r.id === String(turnId));
  if (i < 0) throw new Error('找不到这一轮记录，请切回最新一轮');
  const round = rounds[i];
  const run = runs.find((r) => r.startedAt && round.time >= r.startedAt &&
    (r.finishedAt ? round.time <= r.finishedAt : ['starting', 'running'].includes(r.status)));
  const version = [stat.ino, stat.size, stat.ctimeMs, i, run?.runId].join('-');
  if (previousVersion === version) return { unchanged: true };
  return {
    version, rounds: rounds.map(({ id, time, title }) => ({ id, time, title })),
    turnId: round.id, runId: run?.runId, delegated: !!run?.convId,
    usage: index.usage,
    ...readRound(file, round, rounds[i + 1]?.offset ?? stat.size, index.tasks),
  };
}
