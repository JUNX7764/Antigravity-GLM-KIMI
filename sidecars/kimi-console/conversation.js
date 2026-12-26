/* ------------------------------------------------------------------ 对话 */

function turnBlock(role, text, copyable) {
  const wrap = el('div', 'stack');
  const head = el('div', 'turn-role');
  head.append(el('span', '', role));
  if (copyable && text) {
    const button = el('button', 'btn btn-quiet', '复制');
    button.type = 'button';
    button.addEventListener('click', () => copy(text, '已复制这条回复'));
    head.append(button);
  }
  wrap.append(head, el('p', 'turn-text', text || '（无文本）'));
  return wrap;
}

function renderTurns(box, data) {
  const nodes = [];
  const turns = Array.isArray(data?.turns) ? data.turns : [];
  if (!turns.length) nodes.push(el('p', 'hint', '这个会话还没有可展示的问答记录。'));
  for (const turn of turns) {
    const wrap = el('div', 'turn');
    wrap.append(turnBlock('发起方', turn.user, false));
    if (Array.isArray(turn.tools) && turn.tools.length) {
      const tools = el('div', 'turn-tools');
      for (const tool of turn.tools) tools.append(el('span', 'tag', tool?.detail ? `${tool.name} ${tool.detail}` : (tool?.name || '工具')));
      wrap.append(tools);
    }
    if (turn.assistant) wrap.append(turnBlock('Kimi', turn.assistant, true));
    nodes.push(wrap);
  }
  clear(box).append(...nodes);
}

/* --------------------------------------------------------------- 协作记录 */

// Keep the history picker independent of the binding form. Empty turnId follows the latest turn.
const activity = { data: null, turnId: '', scope: 'all', loading: false, runId: '', session: '' };

function eventTime(value) {
  const time = el('time');
  if (!value) return time;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return time;
  time.dateTime = date.toISOString();
  time.title = date.toLocaleString('zh-CN');
  time.textContent = date.toLocaleTimeString('zh-CN', { hour12: false });
  if (date.toDateString() !== new Date().toDateString()) {
    time.textContent = (date.getMonth() + 1) + '/' + date.getDate() + ' ' + time.textContent;
  }
  return time;
}

// Only format text nodes. Never interpret HTML, embedded images or commands from a session.
function messageBody(text) {
  const body = el('div', 'message-body');
  let code = null, list = null;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      if (code) code = null;
      else { code = el('pre', 'pre'); body.append(code); }
      list = null;
      continue;
    }
    if (code) { code.append(line + '\n'); continue; }
    if (!line.trim()) { list = null; continue; }
    if (/^\s*---+\s*$/.test(line)) { list = null; body.append(el('hr')); continue; }
    const item = /^\s*([-*+]\s+|\d+[.)]\s+)/.exec(line);
    const heading = /^#{1,6}\s+/.test(line);
    const row = el(item ? 'li' : 'p', heading ? 'message-heading' : '');
    if (item) {
      const tag = /\d/.test(item[1]) ? 'ol' : 'ul';
      if (list?.localName !== tag) {
        list = el(tag);
        if (tag === 'ol') list.start = Number.parseInt(item[1], 10);
        body.append(list);
      }
      list.append(row);
    } else {
      list = null;
      body.append(row);
    }
    const content = line.slice(item?.[0].length || 0).replace(/^#{1,6}\s+/, '');
    for (const part of content.split(/(`[^`]+`|\*\*[^*]+\*\*)/g)) {
      if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) row.append(el('code', '', part.slice(1, -1)));
      else if (part.length > 4 && part.startsWith('**') && part.endsWith('**')) row.append(el('strong', '', part.slice(2, -2)));
      else row.append(part);
    }
  }
  return body;
}

function messagePreview(text, limit) {
  const first = text.trim().split(/\n\s*\n|\n(?=#+ |[-*] |\d+[.)] )/, 1)[0];
  const sample = first.replace(/^#{1,6}\s+/, '').replace(/\*\*|`/g, '').replace(/\s+/g, ' ').trim();
  return sample.slice(0, limit) + (sample.length > limit ? '…' : '');
}

function eventRole(event, delegated) {
  const sender = delegated ? 'Antigravity' : '发起方';
  switch (event.type) {
    case 'prompt': return [delegated ? 'A' : '问', sender];
    case 'steer': return ['问', '补充消息'];
    case 'notification': return ['·', '后台任务通知', 'Kimi'];
    case 'request': return ['K', 'Kimi', event.peer];
    case 'response': {
      if (event.receipt) return ['·', '调用结果', 'Kimi'];
      const initial = event.peer === '用户' ? '答' : event.peer?.match(/^[\u4e00-\u9fff]/)?.[0] || '子';
      return [initial, event.peer, 'Kimi'];
    }
    default: return ['K', 'Kimi'];
  }
}

function messageRow(event, delegated, final) {
  const [initial, from, to] = eventRole(event, delegated);
  const row = el('article', 'activity-row message');
  row.dataset.kind = event.type;
  const incoming = ['prompt', 'steer', 'response', 'notification'].includes(event.type);
  if (incoming) row.classList.add('from-peer');
  const mark = el('span', 'activity-mark', initial);
  mark.setAttribute('aria-hidden', 'true');
  const head = el('div', 'message-head');
  head.append(el('strong', '', from));
  if (to) head.append(el('span', 'message-arrow', '→'), el('span', '', to));
  if (final) head.append(el('span', 'message-final', '最终回复'));
  if (event.status === 'error') head.append(el('span', 'action-error', '失败'));
  const text = event.text || '';
  const copyButton = el('button', 'btn btn-quiet btn-icon');
  copyButton.type = 'button';
  copyButton.title = event.clipped ? '复制可见内容' : '复制原文';
  copyButton.setAttribute('aria-label', from + ' · ' + copyButton.title);
  copyButton.append(el('span', 'copy-icon'));
  copyButton.addEventListener('click', () => copy(text, '已复制这条消息'));
  if (incoming) head.prepend(copyButton, eventTime(event.time));
  else head.append(eventTime(event.time), copyButton);
  row.append(mark, head);
  const brief = ['prompt', 'request', 'notification'].includes(event.type);
  const limit = brief ? 96 : 320;
  if (text.length > limit || text.split('\n').length > (brief ? 2 : 7)) {
    const details = el('details', 'message-full');
    const summary = el('summary');
    summary.append(el('span', 'message-preview', messagePreview(text, brief ? 85 : 140)),
      el('span', 'expand-label', brief && delegated && event.type === 'prompt' ? '展开任务书' : '展开全文'),
      el('span', 'collapse-label', '收起全文'));
    details.append(summary);
    details.addEventListener('toggle', () => {
      if (details.open && !details.querySelector('.message-body')) details.append(messageBody(text));
    });
    row.append(details);
  } else row.append(messageBody(text));
  if (event.clipped) row.append(el('span', 'hint', '内容过长，仅显示已读取的部分。'));
  return row;
}

const actionLabels = {
  read: '读取', readfile: '读取', edit: '修改', strreplacefile: '修改', write: '写入', writefile: '写入',
  grep: '搜索', glob: '查找文件', websearch: '搜索网页', fetchurl: '访问网页',
  bash: '执行命令', shell: '执行命令', todolist: '更新计划', skill: '调用技能',
  taskoutput: '查看任务输出', taskstop: '停止任务', tasklist: '查看任务',
  agent: '派发子任务', agentswarm: '批量派活', askuserquestion: '向用户提问',
};

function actionName(event) {
  const name = String(event.name).toLowerCase();
  if (Object.hasOwn(actionLabels, name)) return actionLabels[name];
  return event.name?.split('__').at(-1) || '调用工具';
}

function actionTarget(event) {
  const text = event.text || '';
  if (event.type === 'request') return event.peer + ' · ' + messagePreview(text, 60);
  return /^(读取|修改|写入)$/.test(actionName(event)) ? text.split(/[\\/]/).at(-1) : text.split('\n')[0];
}

function missingResult() {
  return state.status?.activeRun && !activity.turnId && !activity.data?.fallback ? '等待结果' : '未记录结果';
}

function actionStatus(event) {
  const status = ({ error: '失败', done: '完成', running: '后台运行中', pending: '待核实', stopped: '已停止', timeout: '已超时' })[event.status] || missingResult();
  const label = el('span', 'action-status', status);
  label.dataset.status = event.status || 'unknown';
  return label;
}

function actionDetail(event, includeStatus = false) {
  const detail = el('div', 'action-detail');
  const meta = el('div', 'action-meta');
  meta.append(eventTime(event.time), el('span', '', event.name));
  if (Number.isFinite(event.durationMs)) meta.append(el('span', '', event.durationMs + ' ms'));
  if (Number.isInteger(event.exitCode)) meta.append(el('span', '', '退出码 ' + event.exitCode));
  if (includeStatus) meta.append(actionStatus(event));
  detail.append(meta);
  if (event.text) detail.append(el('code', '', event.text));
  if (event.error) detail.append(el('p', 'action-error', event.error));
  return detail;
}

function actionLine(event) {
  const line = el('details', 'action-line');
  const summary = el('summary');
  summary.append(el('span', '', actionName(event)), el('span', 'action-target', actionTarget(event)), actionStatus(event));
  line.append(summary, actionDetail(event));
  return line;
}

function actionGroup(events) {
  const group = el('div', 'activity-row actions');
  const counts = new Map();
  for (const event of events) {
    const name = actionName(event);
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  const failed = events.filter((e) => ['error', 'stopped', 'timeout'].includes(e.status)).length;
  const pending = events.filter((e) => !e.status).length;
  const details = el('details', 'action-group');
  const summary = el('summary');
  const last = events.at(-1);
  const names = [...counts].map(([label, n]) => {
    if (n === 1) return label;
    if (label === '执行命令') return '执行 ' + n + ' 条命令';
    return label + ' ' + n + ' 次';
  });
  const info = el('span', 'action-overview');
  info.append(el('span', 'action-names', names.join(' · ')));
  if (failed) info.append(el('span', 'action-error', failed + ' 次失败'));
  if (pending) info.append(el('span', 'action-wait', pending + ' 次' + missingResult()));
  if (events.some(e => e.status === 'running')) info.append(el('span', 'action-wait', '后台运行中'));
  if (events.some(e => e.status === 'pending')) info.append(el('span', 'action-wait', '待核实'));
  const filesOnly = events.every((event) => /^(读取|修改|写入)$/.test(actionName(event)));
  const files = filesOnly ? [...new Set(events.map(actionTarget).filter(Boolean))] : [];
  const target = filesOnly ? files.slice(0, 3).join('、') + (files.length > 3 ? ' 等 ' + files.length + ' 个文件' : '')
    : (events.length > 1 && last.text ? '最近 · ' : '') + actionTarget(last);
  if (target) info.append(el('span', 'action-target', target));
  summary.append(info, eventTime(last.time));
  details.append(summary);
  if (events.length === 1) {
    details.append(actionDetail(last, true));
  } else {
    const list = el('div', 'action-list');
    for (const event of events) list.append(actionLine(event));
    details.append(list);
  }
  group.append(details);
  return group;
}

// Group adjacent calls only. A message between two calls always stays between them.
function activityRows(data) {
  const rows = [];
  for (const [index, event] of data.events.entries()) {
    // A delegation is a single tool call in the counter and a two-way exchange in chat.
    const tool = event.type === 'tool' || (activity.scope === 'tools' && event.type === 'request');
    if ((tool && activity.scope === 'chat') || (!tool && activity.scope === 'tools')) continue;
    if (tool && rows.at(-1)?.tool && activity.scope !== 'tools') rows.at(-1).items.push(event);
    else rows.push({ key: event.type + index, tool, items: [event] });
  }
  return rows;
}

function renderActivity() {
  paintUsage();
  const box = $('conversation');
  const data = activity.data;
  if (!data) return;
  const rows = activityRows(data);
  const previous = new Map([...box.querySelectorAll('[data-row]')].map((node) => [node.dataset.row, node]));
  const scroller = $('main');
  const follow = state.tab === 'task' && !activity.turnId && scroller.scrollTop > 0 &&
    scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 32 && !$('taskLogs').open;
  const focused = box.contains(document.activeElement) ? document.activeElement : null;
  const nodes = [];
  let earlier;
  const fold = activity.scope === 'all' && rows.length > 6 && rows[0].items[0].type === 'prompt';
  if (fold) {
    earlier = el('details', 'earlier-events');
    const hidden = rows.slice(1, -4).flatMap((r) => r.items);
    const actions = hidden.filter((e) => e.type === 'tool').length;
    const failed = hidden.filter((e) => e.status === 'error' && e.type !== 'response').length;
    const summary = el('summary', '', '此前 ' + (hidden.length - actions) + ' 条消息 · ' + actions + ' 次操作');
    if (failed) summary.append(el('span', 'action-error', failed + ' 次失败'));
    earlier.open = box.querySelector('.earlier-events')?.open || false;
    earlier.append(summary);
  }
  for (const [i, row] of rows.entries()) {
    const event = row.items[0];
    const final = event.type === 'assistant' && data.events.at(-1) === event && data.reason === 'completed' && !data.clipped;
    const signature = JSON.stringify([row.items, data.delegated, final, activity.scope, row.tool && !!state.status?.activeRun]);
    let node = previous.get(row.key);
    if (node?.contentSignature !== signature) {
      const old = node;
      node = row.tool ? (activity.scope === 'tools' ? actionLine(event) : actionGroup(row.items))
        : messageRow(event, data.delegated, final);
      node.dataset.row = row.key;
      node.contentSignature = signature;
      if (old && box.dataset.scope === activity.scope) {
        if (old.open) node.open = true;
        const expanded = old.querySelectorAll('details');
        node.querySelectorAll('details').forEach((item, n) => { item.open = !!expanded[n]?.open; });
      }
    }
    if (earlier && i > 0 && i < rows.length - 4) {
      if (i === 1) nodes.push(earlier);
      if (!earlier.open && !node.closest('.earlier-events') && (node.querySelector('details[open]') || node.contains(focused))) earlier.open = true;
      earlier.append(node);
    } else nodes.push(node);
  }
  if (!nodes.length) nodes.push(el('p', 'hint', activity.scope === 'tools' ? '这一轮还没有工具操作。' :
    state.status?.activeRun && !activity.turnId ? '等待 Kimi 写入对话记录…' : '这一轮没有可展示的消息。'));
  if (data.clipped) nodes.push(el('p', 'hint', '这一轮记录过长，已省略后续内容。'));
  box.dataset.scope = activity.scope;
  box.replaceChildren(...nodes);
  if (focused?.isConnected) focused.focus({ preventScroll: true });
  if (follow) scroller.scrollTop = scroller.scrollHeight;
  updateLatest();
}

function updateLatest() {
  const button = $('activityLatest');
  const label = activity.turnId ? '末尾 ↓' : '最新 ↓';
  if (button.textContent !== label) button.textContent = label;
  button.hidden = state.tab !== 'task' || !activity.data || $('conversation').getBoundingClientRect().bottom <= $('main').getBoundingClientRect().bottom + 32;
}

function showRounds(rounds) {
  const select = $('activityRound');
  select.hidden = rounds.length < 2;
  const choicesKey = JSON.stringify(rounds);
  if (select.hidden || select.choicesKey === choicesKey) return;
  select.choicesKey = choicesKey;
  const choices = rounds.map((round, i) => {
    const latest = i === rounds.length - 1;
    const label = '第 ' + (i + 1) + ' 轮' + (latest ? ' · 最新' : ' · ' + messagePreview(round.title || '历史记录', 32));
    return new Option(label, latest ? '' : round.id);
  });
  select.replaceChildren(...choices.reverse());
  select.value = activity.turnId;
}

function runFallback(run) {
  const events = [];
  for (const log of run?.logs || []) {
    if (log.kind === 'assistant') events.push({ type: 'assistant', time: log.t, text: log.text });
    if (log.kind === 'tool' && log.text) {
      const [name, ...rest] = log.text.split(' ');
      events.push({ type: 'tool', time: log.t, name, text: rest.join(' ') });
    }
  }
  if (run?.finalMessage) {
    if (events.at(-1)?.type === 'assistant') events.pop();
    events.push({ type: 'assistant', text: run.finalMessage, time: run.finishedAt });
  }
  return { events, runId: run?.runId, fallback: true };
}

function activityNote(text) {
  $('activityNote').textContent = text;
  $('activityNote').hidden = !text;
}

function resetActivity(sessionId, runId) {
  ++state.conversationRequest;
  Object.assign(activity, { data: null, session: sessionId, runId, turnId: '', loading: false });
  clear($('activityRound')).hidden = true;
  $('activityRound').choicesKey = '';
  $('activityLatest').hidden = true;
  $('taskLogs').open = false;
  activityNote('');
  clear($('conversation')).append(el('p', 'hint', sessionId ? '正在读取协作记录…' :
    '绑定或运行 Kimi 会话后，这里会显示派活、执行过程和回复。'));
}

async function loadConversation(force = false) {
  const id = activity.session;
  const run = state.status?.activeRun || state.status?.lastRun;
  if (!id && !activity.runId) return;
  if (!force && activity.loading) return;
  const request = ++state.conversationRequest;
  activity.loading = true;
  try {
    const params = { id, view: 'activity', turns: '8' };
    if (activity.turnId) params.turnId = activity.turnId;
    if (!force && activity.data?.version) params.version = activity.data.version;
    const data = id ? await api('/api/session-preview?' + query(params)) : { events: [] };
    if (request !== state.conversationRequest) return;
    activityNote('');
    if (data.unchanged) return;
    // A running host may still have the old preview API until the sidecar is reloaded.
    if (!Array.isArray(data.events)) {
      const rounds = (data.turns || []).map((turn, i) => ({ id: String(turn.turnId ?? i), title: turn.user }));
      const i = activity.turnId ? rounds.findIndex((r) => r.id === activity.turnId) : rounds.length - 1;
      const turn = data.turns?.[i];
      showRounds(rounds);
      activity.data = { events: [], fallback: true };
      if (turn?.user) activity.data.events.push({ type: 'prompt', text: turn.user });
      if (turn?.assistant) activity.data.events.push({ type: 'assistant', text: turn.assistant });
      activityNote('当前后台仅提供问答摘要，重载插件后可查看完整协作记录。');
      renderActivity();
      return;
    }
    showRounds(data.rounds || []);
    const waiting = state.status?.activeRun && !activity.turnId && data.runId !== activity.runId;
    if (waiting || (!data.events.length && activity.runId && !activity.turnId && !data.rounds?.length)) {
      activity.data = runFallback(run);
      if (activity.data.events.length) activityNote('会话记录尚未就绪，暂时显示任务日志摘要。');
    } else activity.data = data;
    renderActivity();
  } catch (e) {
    if (request !== state.conversationRequest) return;
    if ((!activity.data || activity.data.fallback) && activity.runId && !activity.turnId) {
      activity.data = runFallback(run);
      renderActivity();
    }
    if (!activity.data) clear($('conversation'));
    activityNote(e.message + (activity.data?.fallback ? '，暂时显示任务日志摘要。' : ''));
  } finally {
    if (request === state.conversationRequest) activity.loading = false;
  }
}
