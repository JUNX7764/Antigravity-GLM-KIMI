// Inlined into console.js by the sidecar. Use textContent for all model output.
const execution = () => document.querySelector('input[name=execution]:checked')?.value || 'normal';
const executionName = (x) => ({ normal: '普通', swarm: 'Swarm', tower: 'Tower' })[x] || '普通';
// Keep the pending choice separate from the saved binding used by handoff, history and task controls.
let towerRequest = 0, towerTimer, checkedRepo = '', towerBase, permissionBeforeTower;
const towerInput = () => $('towerRepo').value || $('towerCustom').value.trim();
function setTowerPermission(value) {
  for (const radio of document.querySelectorAll('input[name=permission]')) radio.checked = radio.value === value;
}
function restoreTowerPermission() {
  if (permissionBeforeTower) setTowerPermission(permissionBeforeTower);
  permissionBeforeTower = undefined;
}
function cancelTowerCheck() {
  ++towerRequest;
  clearTimeout(towerTimer);
  checkedRepo = '';
  towerBase = undefined;
}
function addTowerRepo(dir, prefix = '') {
  const list = $('towerRepo');
  if (!dir || Array.from(list.options).some(o => o.value === dir)) return;
  const option = new Option(prefix + (dir.split('/').filter(Boolean).pop() || dir), dir);
  option.title = dir;
  list.add(option, list.querySelector('option[value=""]'));
}
function resetTowerRepo() {
  cancelTowerCheck();
  permissionBeforeTower = undefined;
  $('towerRepo').replaceChildren();
  $('towerCustom').value = '';
  addTowerRepo(state.status?.workspace, '当前目录 · ');
  addTowerRepo(state.status?.hostWorkspace, '宿主项目 · ');
  $('towerRepo').add(new Option('输入其他仓库路径…', ''));
  if (execution() === 'tower' && state.status) checkTowerRepo(true);
}
function checkTowerRepo(suggest = false, delay = 0) {
  const previous = checkedRepo;
  cancelTowerCheck();
  // A long-running sidecar can serve newer HTML before it reloads its HTTP handlers.
  if (!state.status?.canCheckTower) {
    checkedRepo = state.status?.workspace || '';
    return;
  }
  const request = towerRequest, workspace = towerInput();
  const result = $('towerResult');
  $('towerPath').textContent = workspace;
  result.dataset.tone = '';
  result.textContent = workspace ? '正在检查仓库…' : '请填写源码仓库的绝对路径。';
  checkMismatch();
  if (!workspace) return;
  towerTimer = setTimeout(async () => {
    try {
      const data = await post('/api/tower/check', { workspace, suggest });
      if (request !== towerRequest) return;
      for (const dir of data.candidates) addTowerRepo(dir);
      $('towerPath').textContent = data.workspace;
      result.dataset.tone = data.ready ? 'ok' : 'bad';
      result.textContent = data.ready
        ? `可用 · ${data.ref} · ${data.head.slice(0, 8)}`
        : data.reason;
      if (data.ready) {
        checkedRepo = data.workspace;
        towerBase = { head: data.head, ref: data.ref };
        if (checkedRepo === state.status.workspace) restoreTowerPermission();
        else if (checkedRepo !== previous) {
          permissionBeforeTower ??= document.querySelector('input[name=permission]:checked')?.value;
          setTowerPermission(data.permissionMode || 'auto');
        }
      }
    } catch (error) {
      if (request !== towerRequest) return;
      result.dataset.tone = 'bad';
      result.textContent = error.message;
    }
    checkMismatch();
  }, delay);
}
$('towerRepo').onchange = () => {
  checkTowerRepo();
  if (!$('towerRepo').value) $('towerCustom').focus();
};
$('towerCustom').oninput = () => checkTowerRepo(false, 350);
$('towerRecheck').onclick = () => checkTowerRepo(true);
$('towerNew').onclick = () => { selectSession(''); checkMismatch(); };
const budgetBasis = (b) => b?.budgetBasis || (b?.budget ? 'total' : 'net');
const budgetLabel = (b) => (budgetBasis(b) === 'net' ? '不含缓存读取' : '含缓存读取');
const teamForm = () => ({
  execution: execution(),
  concurrency: Number($('concurrency').value),
  budget: Number($('teamBudget').value),
  budgetBasis: $('budgetBasis').value,
  workerModel: $('workerModel').value,
  freshTower: !$('freshTowerRow').hidden && $('freshTower').checked,
});
function teamDirty() {
  const b = state.status?.binding,
    f = teamForm();
  return (
    (b?.execution || 'normal') !== f.execution ||
    (f.execution === 'tower' && (checkedRepo || towerInput()) !== b?.workspace) ||
    (f.execution !== 'normal' &&
      ((b?.concurrency || 4) !== f.concurrency ||
        (b?.budget || 0) !== f.budget ||
        budgetBasis(b) !== f.budgetBasis ||
        (b?.workerModel || '') !== f.workerModel ||
        f.freshTower))
  );
}
function teamOptions(data) {
  const select = $('workerModel'),
    saved = select.value;
  select.replaceChildren(new Option('由 Kimi 按任务调度', ''));
  for (const m of data.workerModels || [])
    if (m.route) select.add(new Option(m.alias + (m.local ? ' · 本地' : ' · 云端'), m.alias));
  select.value = saved;
  $('poolHint').textContent =
    select.length > 1
      ? '来自 Kimi 子模型池。首选项由主控调度，执行结果显示实际使用的模型。'
      : '未配置子模型池，默认跟随主模型。';
  for (const radio of document.querySelectorAll('[name=execution]'))
    radio.disabled = data.kapRuntime === false && radio.value !== 'normal';
  if (data.kapRuntime === false) $('executionSelector').title = '协作需要 Node.js 22.4 或更新版本';
}
function syncTeamForm() {
  const b = state.status?.binding;
  for (const radio of document.querySelectorAll('[name=execution]'))
    radio.checked = radio.value === (b?.execution || 'normal');
  $('concurrency').value = b?.concurrency || 4;
  $('teamBudget').value = b?.budget || 0;
  $('budgetBasis').value = budgetBasis(b);
  $('workerModel').value = b?.workerModel || '';
  $('freshTower').checked = false;
  resetTowerRepo();
}
function showMode() {
  const tower = execution() === 'tower';
  $('towerDirectory').hidden = !tower || !state.status?.canCheckTower;
  $('towerCustom').hidden = !!$('towerRepo').value;
  $('towerNew').hidden = !state.selected;
  $('towerChange').hidden = !checkedRepo || checkedRepo === state.status?.workspace;
  $('teamOptions').hidden = execution() === 'normal';
  $('freshTowerRow').hidden = !tower || !state.status?.binding?.towerRunId || checkedRepo !== state.status.workspace;
  $('modeHint').textContent = tower
    ? '实验 · 在独立 Git 副本内开发与审查。子 Agent 自动执行，主控权限仅约束主控。建议并发不保证上限。' +
      (state.selected ? ' 请先选择新开会话。' : '')
    : '并行处理多项检查或分析，再由主控汇总。子任务共享当前工作区。';
  $('concurrencyTitle').textContent = tower ? '建议并发' : '最大并发';
  $('permissionSelector').hidden =
    execution() === 'normal' && state.status?.cliCapabilities?.promptAcceptsPermissionFlags !== true;
}
function teamButton(label, fn, style = 'btn btn-quiet') {
  const b = el('button', style, label);
  b.type = 'button';
  b.onclick = () => action(b, fn);
  return b;
}
const teamText = (v) => el('p', 'hint', v);
function teamRow(key, title, value, tone = '') {
  const row = el('details', 'team-item');
  row.dataset.key = key;
  row.dataset.tone = tone;
  const header = el('summary');
  header.append(el('span', '', title), el('span', '', value));
  row.append(header);
  return row;
}
function teamError(message = '', field) {
  const alert = $('teamDialogError');
  for (const node of $('teamDialogBody').querySelectorAll('[aria-invalid=true]')) {
    node.removeAttribute('aria-invalid');
    node.removeAttribute('aria-describedby');
  }
  alert.textContent = message;
  alert.hidden = !message;
  if (field) {
    field.setAttribute('aria-invalid', 'true');
    field.setAttribute('aria-describedby', alert.id);
    field.focus();
  }
}
function teamDialog(title, content, buttons) {
  teamError();
  notice('');
  $('teamDialogTitle').textContent = title;
  $('teamDialogBody').replaceChildren(...content);
  $('teamDialogBody').scrollTop = 0;
  $('teamDialogFoot').replaceChildren(...buttons);
  openDialog($('teamDialog'));
}
function teamControls(entry, team) {
  const runId = entry.runId;
  const scope = state.convId,
    workspace = state.status.workspace,
    revision = bindingRevision();
  const verify = () => {
    if (scope !== state.convId || workspace !== state.status.workspace || revision !== bindingRevision())
      throw Error('当前绑定已变更，请重新操作');
  };
  const send = async (action, params = {}) => {
    verify();
    try {
      await post('/api/team/control', { runId, action, ...params });
      notice('主控已收到操作，请查看任务状态', 'success');
    } finally {
      $('teamDialog').close();
    }
    await poll();
  };
  const manage = (action, params = {}) => {
    verify();
    return post('/api/team/manage', { action, runId, bindingRevision: revision, ...params });
  };
  const finish = async (action, digest) => {
    try {
      await manage(action, { confirm: runId, digest });
    } finally {
      $('teamDialog').close();
    }
    await poll();
    notice(action === 'apply' ? '已应用至原项目，改动未暂存、未提交。' : '已移入废纸篓。', 'success');
  };
  const diff = async (missionId) => {
    const { diff: d } = await manage('diff', { missionId });
    verify();
    const message = d.reason || (d.unreviewed
      ? '未核实独立审查或整合提交，禁止应用。'
      : d.truncated
        ? '改动过大，仅预览前 512 KiB。'
        : d.blocked
          ? '仅供预览。请检查审查状态、文件类型及副本中的未提交改动。'
          : '将修改当前原项目的工作区，不暂存、不提交。');
    teamDialog(
      missionId ? '分支改动 · ' + missionId : '验收 Tower 成果',
      [
        teamText(workspace),
        teamText(d.files.length + ' 个文件 · ' + message),
        el('pre', 'team-patch', d.patch || '暂无已提交的差异'),
      ],
      !missionId && !d.blocked && !entry.appliedAt && entry.status === 'done'
        ? [teamButton('确认应用到原项目', () => finish('apply', d.digest), 'btn btn-primary')]
        : [],
    );
  };
  const steer = (task) => {
    const input = el('textarea');
    input.placeholder = '输入本次补充要求';
    input.maxLength = 8000;
    teamDialog(
      task ? '补充给子任务' : '补充给主控',
      [teamText(task?.name || executionName(team.execution)), input],
      [teamButton('发送', () => input.value.trim()
        ? send('steer', { taskId: task?.id, text: input.value })
        : teamError('请输入补充要求', input), 'btn btn-primary')],
    );
  };
  const interaction = (item) => {
    const body = [],
      buttons = [];
    const id = item.interaction_id;
    if (item.kind === 'approval') {
      body.push(
        teamText('本次操作 · ' + item.agent_id),
        el('pre', 'team-patch', JSON.stringify(item.request, null, 2)),
      );
      for (const allow of [false, true])
        buttons.push(
          teamButton(allow ? '仅允许本次' : '拒绝', () => send('answer', { interactionId: id, allow })),
        );
    } else if (item.kind === 'question') {
      const fields = [];
      for (const [index, q] of item.request.questions.entries()) {
        const label = el('label', '', q.question);
        const select = el('select');
        select.id = 'teamQuestion' + index;
        label.htmlFor = select.id;
        select.multiple = !!q.multi_select;
        for (const o of q.options) select.add(new Option([o.label, o.description].filter(Boolean).join(' · '), o.id));
        select.selectedIndex = -1;
        const other = el('textarea');
        other.placeholder = '或输入其他回答';
        other.setAttribute('aria-label', q.question + ' · 其他回答');
        body.push(label, select);
        if (q.allow_other) body.push(other);
        fields.push({ id: q.id, select, other });
        select.onchange = other.oninput = () => {
          if (select.hasAttribute('aria-invalid') && (other.value.trim() || select.selectedOptions.length)) teamError();
        };
      }
      buttons.push(teamButton('提交回答', () => {
        const answers = Object.create(null);
        for (const [index, { id: key, select, other }] of fields.entries()) {
          const ids = [...select.selectedOptions].map(o => o.value);
          const text = other.value.trim();
          if (!text && !ids.length) return teamError('请回答第 ' + (index + 1) + ' 个问题', select);
          answers[key] = text ? { kind: 'other', text } : select.multiple
            ? { kind: 'multi', option_ids: ids } : { kind: 'single', option_id: ids[0] };
        }
        return send('answer', { interactionId: id, answers });
      }, 'btn btn-primary'));
    } else throw Error('暂不支持此交互，请停止任务并核对会话');
    teamDialog('等待你的决定', body, buttons);
  };
  const retry = (t) => {
    verify();
    if (!/^[\w-]+$/.test(t.id)) throw Error('子任务编号不合法');
    return deliver(
      '请仅重试当前对话的 Kimi 子任务 [重试子任务 ' + runId + ' ' + t.id + ']，核实原目标后执行，不重复已完成项。',
      '重试请求已生成',
    );
  };
  return {
    send,
    diff,
    steer,
    interaction,
    retry,
    trash: async () => {
      const preview = await manage('trash-preview');
      verify();
      if (!preview.digest) throw Error('未能核实副本，请刷新后重试');
      teamDialog(
        '清理独立副本',
        [teamText(runId + ' · ' + storageSize(preview.bytes)), teamText(towerCleanupNote)],
        [teamButton('确认移入废纸篓', () => finish('trash', preview.digest), 'btn btn-danger')],
      );
      notice('');
    },
  };
}
const stages = {
  active: '进行中',
  planned: '已计划',
  completed: '待整合',
  merged: '已整合',
  blocked: '受阻',
  paused: '暂停',
  abandoned: '已放弃',
};
function deliveryStatus(run) {
  if (!run?.towerKey) return '';
  if (run.cleanedAt) return run.appliedAt ? '已应用 · 副本已移入废纸篓' : '副本已移入废纸篓';
  if (run.appliedAt) return '成果已应用至原项目';
  return '';
}
function paintTeam(entry, { team, newest, dir }) {
  const box = $('teamBody');
  const openKeys = new Set([...box.querySelectorAll('details[open]')].map((x) => x.dataset.key));
  box.replaceChildren();
  if (!team) {
    box.append(teamText(['starting', 'running'].includes(entry.status)
      ? '等待主控建立连接…' : '未找到该次协作记录，请核对任务日志。'));
    return;
  }
  const live = entry.status === 'running' && !team.finishedAt,
    tower = entry.execution === 'tower';
  const ops = teamControls(entry, team);
  const tasks = team.tasks.filter((t) => t.kind === 'subagent');
  const done = tasks.filter((t) => t.outcome === 'completed').length;
  const active = tasks.filter((t) => t.status === 'running').length;
  const count = tower
    ? team.missions.length + ' 个任务 · ' + tasks.length + ' 个子 Agent'
    : done + ' / ' + tasks.length + ' 个子任务成功';
  const review = team.issues?.total && !live;
  box.append(el('p', 'team-count', (review ? '待复核 · ' : '') + count + (live ? ' · ' + active + ' 个运行中' : '')));
  if (tasks.length && !tower) {
    const bar = el('progress');
    bar.max = tasks.length;
    bar.value = done;
    bar.setAttribute('aria-label', count);
    box.append(bar);
  }
  box.append(
    teamText(
      deliveryStatus(entry) ||
        (review && team.issues.message) || team.error ||
        (team.delivery?.blocked && '仅供预览，无法自动应用。请检查最终 Diff。') ||
        (live || entry.status === 'done' ? team.phase : '已中断，请核对保留的任务记录'),
    ),
  );
  if (team.issues?.total) {
    const issues = teamRow('tool-issues', '未成功的操作', team.issues.total + ' 次', 'warn');
    const items = team.issues.items || [];
    for (const item of items)
      issues.append(teamText([item.agent, item.tool, item.reason].join(' · ')));
    if (team.issues.total > items.length) issues.append(teamText('仅列出前 ' + items.length + ' 次'));
    box.append(issues);
    if (team.error && team.error !== team.issues.message) box.append(teamText(team.error));
  }
  if (team.interactions.length && live)
    for (const item of team.interactions)
      box.append(
        teamButton(
          item.kind === 'approval' ? '查看审批' : '回答问题',
          () => ops.interaction(item),
          'btn btn-primary',
        ),
      );
  for (const m of team.missions) {
    const row = teamRow(
      'm' + m.id,
      m.id + ' · ' + m.title,
      stages[m.status] || m.status,
      m.status === 'merged' ? 'done' : m.status === 'blocked' ? 'warn' : '',
    );
    row.append(
      teamText(
        [m.branch, ...(m.deps?.length ? ['依赖 ' + m.deps.join('、')] : []), ...(m.scope || [])].join(' · '),
      ),
    );
    for (const a of m.agents)
      row.append(teamText((a.kind === 'reviewer' ? '审查' : '开发') + ' · ' + a.name + ' · ' + a.id));
    for (const r of m.reviews || [])
      row.append(
        teamText('审查 #' + r.seq + ' · ' + r.reviewer + ' · ' + r.status + ' / ' + r.merge + '\n' + r.body),
      );
    for (const t of m.tasks || []) row.append(teamText((t.done ? '✓ ' : '○ ') + t.text));
    for (const note of [...(m.blockers || []), ...(m.notes || [])]) row.append(teamText(String(note)));
    if (!live && newest && dir && m.branch && m.status !== 'merged')
      row.append(teamButton('查看分支 Diff', () => ops.diff(m.id)));
    box.append(row);
  }
  for (const t of tasks.sort((a, b) => (a.index || 0) - (b.index || 0))) {
    const success = t.outcome === 'completed',
      running = live && t.status === 'running';
    const phase = success
      ? '完成'
      : running
        ? '运行中'
        : t.outcome === 'killed'
          ? '已停止'
          : t.status === 'ended'
            ? '失败'
            : '待核对';
    const row = teamRow('t' + t.id, t.name || t.id, phase, success ? 'done' : running ? '' : 'warn');
    const seconds = Math.round(((Date.parse(t.endedAt) || team.updatedAt) - Date.parse(t.startedAt)) / 1000);
    row.append(
      teamText(
        [t.model || '模型未返回', t.effort, t.agent, seconds >= 0 ? seconds + ' 秒' : '']
          .filter(Boolean)
          .join(' · '),
      ),
    );
    if (t.prompt) row.append(teamText('任务要求\n' + t.prompt));
    if (t.tools?.length)
      row.append(
        teamText(
          '工具调用 · ' +
            t.tools
              .map((x) => x.name + (x.outcome && x.outcome !== 'completed' ? ' (' + x.outcome + ')' : ''))
              .join('、'),
        ),
      );
    if (t.result) row.append(teamText(t.result));
    if (running)
      row.append(
        teamButton('补充要求', () => ops.steer(t)),
        teamButton('停止此项', () => ops.send('stop', { taskId: t.id }), 'btn btn-danger'),
      );
    if (!success && !live && t.status === 'ended' && !entry.cleanedAt && !entry.appliedAt && (newest || !tower))
      row.append(teamButton('仅重试此项', () => ops.retry(t)));
    box.append(row);
  }
  const usage = team.usage;
  if (usage?.missing) box.append(teamText('缺少 ' + usage.missing + ' 份服务商回执，实际用量未知。'));
  if (usage?.pending) box.append(teamText(live
    ? '等待 ' + usage.pending + ' 份回执' + (usage.reserved ? '，已预留 ' + usage.reserved.toLocaleString() + ' tokens' : '')
    : '有 ' + usage.pending + ' 份回执未核实，实际用量未知。'));
  if (usage?.rows?.length) {
    const estimated = usage.rows.some((r) => r.source === 'estimated');
    const unknown = usage.rows.some((r) => !r.source || r.source === 'unknown');
    const row = teamRow(
      'usage',
      (usage.incomplete || usage.pending ? '已知用量' : '已记录用量') +
        (estimated ? ' · 含估算' : '') + (unknown ? ' · 来源未标明' : ''),
      usage.total.toLocaleString() + ' tokens',
    );
    if (usage.budgetUsed != null) {
      row.append(
        teamText(
          '计入预算 ' +
            usage.budgetUsed.toLocaleString() +
            (team.budget ? ' / ' + team.budget.toLocaleString() : '（不限）') +
            ' · ' +
            budgetLabel(team) +
            '\n' + (usage.cacheUnspecified ? '部分回执未单列缓存，按全部输入计入预算。已知缓存读取 ' : '缓存读取 ') +
            usage.cacheRead.toLocaleString(),
        ),
      );
    }
    row.append(teamText(usage.metered ? '已核对 ' + usage.received + ' 份服务商回执，费用以账单为准。'
      : '仅统计本次有记录的请求，不代表实际账单。'));
    for (const u of usage.rows)
      row.append(
        teamText(
          [u.agent, u.model, u.source === 'provider' ? '服务商' : u.source, u.requests + ' 次'].join(' · ') +
            '\n输入 ' +
            u.input +
            ' · 输出 ' +
            u.output +
            ' · 缓存读 ' +
            (u.cacheUnspecified ? '未完整上报' : u.read) +
            ' / 写 ' +
            u.write,
        ),
      );
    box.append(row);
  } else if (usage?.blocked && usage.total === 0) box.append(teamText('本轮未向服务商发送模型请求。'));
  else if (!usage?.pending && !usage?.missing) box.append(teamText('暂无可核实的用量记录'));
  if (dir) {
    const pathRow = teamRow('path', '独立副本', '查看路径');
    pathRow.append(
      teamText(dir),
      teamButton('复制路径', () => copy(dir, '已复制副本路径')),
    );
    box.append(pathRow);
  }
  const actions = el('div', 'team-actions');
  if (live) actions.append(teamButton('补充给主控', () => ops.steer()));
  else if (state.status?.projectOperation) actions.append(teamText('当前项目正在处理协作成果，完成后可继续操作。'));
  else if (tower && newest && dir && !entry.cleanedAt) {
    actions.append(teamButton('查看最终 Diff', () => ops.diff(), 'btn btn-primary'));
    if (!entry.appliedAt && state.status.binding?.towerRunId !== entry.runId)
      actions.append(
        teamButton('继续此副本', () =>
          deliver(
            '请继续本项目的 Kimi Tower 副本 [继续副本 ' + entry.runId + ']，先复核历史和原授权范围。',
            '已生成续接请求',
          ),
        ),
      );
    actions.append(teamButton('清理副本', ops.trash));
  }
  box.append(actions);
  for (const d of box.querySelectorAll('details')) d.open = openKeys.has(d.dataset.key);
}
let teamRequest = 0,
  teamHead = '',
  teamKey = '';
async function refreshTeam(force = false) {
  const b = state.status?.binding;
  $('startTeam').hidden =
    !state.status?.canStartTeam ||
    !state.convId ||
    !['swarm', 'tower'].includes(b?.execution) ||
    !!state.status.activeRun ||
    !!state.status.projectOperation ||
    !!b.forceResumeApproval;
  const list = state.status?.teams || [],
    select = $('teamHistory');
  $('teamPanel').hidden = !list.length;
  if (!list.length) {
    ++teamRequest;
    teamHead = '';
    teamKey = '';
    $('teamBody').replaceChildren();
    return;
  }
  if (state.tab !== 'task') return;
  const selected = teamHead === list[0].runId ? select.value : '';
  teamHead = list[0].runId;
  if (select.options.length !== list.length || list.some((r, i) => select.options[i]?.value !== r.runId)) {
    select.replaceChildren(
      ...list.map(
        (r) =>
          new Option(
            executionName(r.execution) +
              ' · ' +
              new Date(r.startedAt).toLocaleString() +
              ' · ' +
              r.runId.slice(-4),
            r.runId,
          ),
      ),
    );
    if (list.some((r) => r.runId === selected)) select.value = selected;
  }
  const entry = list.find((r) => r.runId === select.value) || list[0];
  $('teamHeading').textContent = executionName(entry.execution) + ' 协作';
  const key = JSON.stringify([entry, state.convId, state.status.workspace, bindingRevision(), state.status.projectOperation]);
  if (!force && teamKey === key && !['running', 'starting'].includes(entry.status)) return;
  if (teamKey !== key) $('teamBody').replaceChildren();
  const seq = ++teamRequest;
  try {
    const data = await api('/api/team?' + query({ runId: entry.runId }));
    if (seq !== teamRequest) return;
    paintTeam(entry, data);
    teamKey = data.team ? key : '';
  } catch (e) {
    if (seq === teamRequest) $('teamBody').replaceChildren(teamText(e.message));
  }
}
$('teamClose').onclick = () => $('teamDialog').close();
$('teamHistory').onchange = () => refreshTeam(true);
$('executionSelector').addEventListener('change', (event) => {
  clearConfirmations();
  if (event.target.name === 'execution') {
    if (execution() === 'tower') checkTowerRepo(true);
    else {
      cancelTowerCheck();
      restoreTowerPermission();
    }
  }
  checkMismatch();
});
for (const id of ['teamBudget', 'concurrency']) $(id).addEventListener('input', checkMismatch);

$('startTeam').onclick = () => {
  const b = state.status.binding;
  const scope = state.convId;
  if (draftDirty()) return notice('请先应用或还原配置草稿', 'error');
  if (b.execution === 'tower' && checkedRepo !== b.workspace)
    return notice('请先在「配置与会话」检查 Tower 执行目录。', 'error');
  const input = el('textarea');
  input.placeholder = '输入本次任务、范围和验收要求';
  input.maxLength = 8000;
  const submit = teamButton(
    '确认派活',
    async () => {
      if (scope !== state.convId || b.revision !== bindingRevision() || b.workspace !== state.status.workspace) {
        $('teamDialog').close();
        throw Error('绑定已变化，请重新核对');
      }
      if (!input.value.trim()) return teamError('请填写本次任务', input);
      const result = await post('/api/team/start', {
        prompt: input.value,
        confirm: b.execution,
        model: b.model,
        bindingRevision: b.revision,
      });
      if (!result.runId) throw Error('未收到运行编号，请核对记录，勿重复发送');
      $('teamDialog').close();
      notice('已创建任务 ' + result.runId + '，正在核实执行状态', 'success');
      await poll();
    },
    'btn btn-primary',
  );
  teamDialog(
    '从侧栏派活 · ' + executionName(b.execution),
    [
      teamText(b.workspace),
      teamText(
        b.model + ' · ' + b.permissionMode + ' · 预算 ' + (b.budget || '不限') + '（' + budgetLabel(b) + '）',
      ),
      teamText(
        '直接使用生效配置调用 Kimi，可能消耗额度。' +
          (b.execution === 'tower' ? '子 Agent 会在独立副本内自动执行。' : '子任务共享当前工作区。'),
      ),
      input,
    ],
    [submit],
  );
  input.focus();
};
