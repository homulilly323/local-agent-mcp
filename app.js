const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const token = $('meta[name=agent-token]').content;
const labels = { pool:'未分配', architect:'架构师', senior:'高级开发工程师', worker:'执行者' };
const status = { untested:'未检测', checking:'检测中', ready:'可用', limited:'限流', auth:'认证失败', timeout:'超时', error:'连接异常',
  queued:'排队中', planning:'规划中', running:'执行中', summarizing:'汇总中', done:'已完成', partial:'部分完成', paused:'已暂停',
  failed:'失败', blocked:'依赖未交付', cancelled:'已取消', conflict:'待解决冲突', interrupted:'已中断' };
const kindNames = { openai:'兼容 API', gemini:'Gemini API', codex:'Codex CLI', agy:'Antigravity CLI' };
const icons = { robot:['🤖','机器人'], wrench:['🔧','扳手'], spark:['✦','灵感'], code:['‹/›','代码'],
  terminal:['>_','终端'], gear:['⚙','齿轮'], bolt:['ϟ','闪电'], cube:['⬡','模块'] };
const workLabels = { planning:'正在拆解需求', summarizing:'正在汇总', starting:'正在准备工作目录',
  working:'正在执行', testing:'正在测试', delivering:'正在整理交付', cancelling:'正在取消' };
const workflowLabels = { queued:'等待架构师接单', planning:'架构师正在拆解任务', summarizing:'架构师正在汇总结果',
  done:'工作流已完成', partial:'部分任务已完成', paused:'工作流已暂停', cancelled:'工作流已取消' };
const number = new Intl.NumberFormat('zh-CN');
let state, dragging, page = 'team', refreshing = false;
let teamId = localStorage.getItem('agent-mcp-active-team') || 'default';
const drafts = new Map();
const openRuns = new Set();
const pending = new Set();
function make(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}
const badge = value => make('span', status[value] || value, 'status ' + value);
function button(text, action) {
  const element = make('button', text);
  element.type = 'button';
  element.onclick = () => perform(action);
  return element;
}
async function api(route, data) {
  const options = { headers: { 'x-agent-token': token } };
  if (data !== undefined) Object.assign(options, { method: 'POST', body: JSON.stringify(data) });
  const response = await fetch(route, options);
  const result = await response.json();
  if (!response.ok) throw Error(result.error);
  return result;
}
async function perform(action) {
  $('#notice').hidden = true;
  try { await action(); }
  catch (error) { $('#notice').textContent = error.message; $('#notice').hidden = false; }
}
async function refresh({ live = false } = {}) {
  if (live && refreshing) return;
  refreshing = true;
  try {
    state = await api('/state');
    if (!state.teams.some(team => team.id === teamId)) selectTeam('default');
    drawTabs();
    if (page === 'team' && live) {
      for (const item of state.connections) {
        const readout = document.getElementById('readout-' + item.id);
        if (readout) drawReadout(readout, item);
      }
      if (!$('#workflow').contains(document.activeElement)) drawWorkflow();
    } else if (page === 'team' && !dragging) {
      drawTeam();
    }
    if (page === 'runs' && (!live || !$('#runs').contains(document.activeElement))) drawRuns();
  } finally { refreshing = false; }
}
const currentTeam = () => state.teams.find(team => team.id === teamId);
const currentRuns = () => state.runs.filter(run => (run.team?.id || 'default') === teamId);
function selectTeam(id) {
  if (id === teamId) return;
  const form = $('#submit-run');
  drafts.set(teamId, { request: form.elements.request.value, projectId: form.elements.projectId.value });
  teamId = id;
  localStorage.setItem('agent-mcp-active-team', id);
  const draft = drafts.get(id);
  form.elements.request.value = draft?.request || '';
  drawTabs();
  drawTeam();
  drawRuns();
  form.elements.projectId.value = draft?.projectId || state.projects[0]?.id || '';
  document.getElementById('team-tab-' + id)?.focus();
}
function drawTabs() {
  const team = currentTeam();
  $('#team-context').textContent = team.name + ' · 角色变更用于这组任务的下一次运行。';
  $('#run-context').textContent = team.name + ' · 选择仓库并使用这组团队执行需求。';
  $('#copy-default').hidden = teamId === 'default';
  $('#delete-team').hidden = teamId === 'default';
  $('#show-deleted-teams').hidden = !state.deletedTeams.length;
  const tabs = $('#task-tabs');
  const signature = JSON.stringify([teamId, state.teams.map(({ id, name }) => [id, name])]);
  if (tabs.dataset.signature === signature) return;
  tabs.dataset.signature = signature;
  tabs.replaceChildren(...state.teams.map(item => {
    const tab = button(item.name, () => selectTeam(item.id));
    tab.id = 'team-tab-' + item.id;
    if (item.id === teamId) tab.setAttribute('aria-current', 'true');
    return tab;
  }));
}
async function move(id, role) {
  const selected = currentTeam();
  const team = Object.fromEntries(Object.keys(labels).slice(1).map(key => [key, selected[key].filter(item => item !== id)]));
  if (role === 'architect') team.architect = [id];
  else if (role !== 'pool') team[role].push(id);
  await api('/team', { ...team, teamId: selected.id });
  await refresh();
  document.getElementById('assign-' + id)?.focus();
}
function drawTeam() {
  const team = currentTeam();
  for (const [role, title] of Object.entries(labels)) {
    const list = role === 'pool' ? state.connections.filter(item => ![...team.architect, ...team.senior, ...team.worker].includes(item.id))
      : team[role].map(id => state.connections.find(item => item.id === id)).filter(Boolean);
    const cards = document.getElementById(role);
    cards.replaceChildren(...list.map(item => card(item, role)));
    if (!list.length) cards.append(make('div', '暂无' + (title === '未分配' ? '连接' : '成员'), 'empty'));
  }
  drawWorkflow();
}
function drawReadout(el, item) {
  const activity = state.work?.[item.id] || [];
  const signature = JSON.stringify([pending.has(item.id), item.health, item.checked, item.healthDetail, item.usage, activity]);
  if (el.dataset.signature === signature) return;
  el.dataset.signature = signature;
  const health = badge(pending.has(item.id) ? 'checking' : item.health);
  if (item.checked) health.title = '检测于 ' + new Date(item.checked).toLocaleString();
  if (item.healthDetail) health.title = [health.title, item.healthDetail].filter(Boolean).join('\n');
  const output = [health];
  if (item.healthDetail) output.push(make('small', item.healthDetail));
  const work = make('div', '', 'card-work' + (activity.length ? ' busy' : ''));
  if (!activity.length) work.append(make('strong', '空闲'));
  for (const job of activity) {
    work.append(make('strong', workLabels[job.stage] || job.stage),
      make('small', [job.project, job.taskId, job.goal].filter(Boolean).join(' · ')));
  }
  output.push(work);
  const usage = item.usage;
  const usageBox = make('div', '', 'card-usage');
  usageBox.append(make('span', '累计用量'));
  const usageText = usage?.total != null ? number.format(usage.total) + ' tokens'
    : usage?.metered ? '总 Token 未上报' : '暂无 Token 数据';
  usageBox.append(make('strong', usageText));
  if (usage) {
    const tokenSplit = ['input', 'output'].filter(key => usage[key] != null)
      .map(key => (key === 'input' ? '输入 ' : '输出 ') + number.format(usage[key]));
    if (tokenSplit.length) usageBox.append(make('small', tokenSplit.join(' · ')));
    usageBox.append(make('small', number.format(usage.replies) + ' 次响应'
      + (usage.metered < usage.replies ? ' · ' + number.format(usage.replies - usage.metered) + ' 次未上报用量' : '')));
  }
  output.push(usageBox);
  el.replaceChildren(...output);
}
function drawWorkflow() {
  const area = $('#workflow');
  const history = currentRuns();
  const active = history.filter(run => !['done', 'partial', 'cancelled'].includes(run.state));
  const runs = active.length ? active : history.slice(0, 1);
  area.replaceChildren();
  if (!runs.length) {
    area.append(make('p', '暂无运行。提交需求后可在这里查看进度。', 'empty'));
    return;
  }
  if (!active.length) area.append(make('p', '最近一次运行', 'workflow-label'));
  for (const run of runs) {
    const panel = make('article', '', 'workflow-run');
    const ongoing = run.tasks.filter(task => task.state === 'running').length;
    const settled = run.tasks.filter(task => ['done','failed','blocked','cancelled'].includes(task.state)).length;
    const done = run.tasks.filter(task => task.state === 'done').length;
    const blocked = run.tasks.some(task => ['conflict', 'interrupted'].includes(task.state));
    const phase = workflowLabels[run.state] || (blocked && !ongoing ? '等待处理冲突或中断' :
      ongoing ? '等待子 Agent 交付' : '等待依赖或可用 Agent');
    panel.append(make('p', run.project.name, 'workflow-label'), make('strong', phase, 'workflow-phase'),
      make('p', run.request.slice(0, 110), 'workflow-request'));
    if (run.tasks.length) {
      const progress = make('progress');
      progress.max = run.tasks.length;
      progress.value = settled;
      progress.setAttribute('aria-label', '已结束任务 ' + settled + '/' + run.tasks.length);
      panel.append(progress, make('small', '已交付 ' + done + '/' + run.tasks.length + ' · 执行中 ' + ongoing));
    }
    panel.append(button('查看任务', () => {
      openRuns.add(run.id);
      $('nav [data-tab=runs]').click();
    }));
    area.append(panel);
  }
}
function card(item, role) {
  const el = make('article', '', 'card');
  el.draggable = true;
  el.ondragstart = event => { dragging = item.id; event.dataTransfer.setData('text/plain', item.id); event.dataTransfer.effectAllowed = 'move'; };
  el.ondragend = () => { dragging = undefined; };
  const title = make('div', '', 'card-title');
  const glyph = make('span', (icons[item.icon] || icons.robot)[0], 'card-icon');
  glyph.setAttribute('aria-hidden', 'true');
  title.append(glyph, make('strong', item.name));
  el.append(title, make('small', [kindNames[item.kind], item.model, item.reasoningEffort].filter(Boolean).join(' · ')),
    make('small', (item.capabilities.includes('write') ? '规划 · 分析 · 写入' : '规划 · 分析') + ' · 并发 ' + item.limit));
  const readout = make('div', '', 'card-readout');
  readout.id = 'readout-' + item.id;
  drawReadout(readout, item);
  el.append(readout);
  const actions = make('div', '', 'tools');
  const probe = button('测试连接', async () => {
    pending.add(item.id);
    drawTeam();
    try { await api('/probe', { id: item.id }); }
    finally { pending.delete(item.id); await refresh(); }
  });
  probe.disabled = pending.has(item.id);
  actions.append(probe, button('编辑', () => edit(item)), button('复制', async () => {
    const copy = await api('/connection/copy', { id: item.id, teamId });
    await refresh();
    document.getElementById('assign-' + copy.id)?.focus();
  }), button('删除', async () => {
    if (!confirm('从所有团队删除连接「' + item.name + '」？')) return;
    await api('/connection/delete', { id: item.id }); await refresh();
  }));
  const choose = make('select');
  choose.id = 'assign-' + item.id;
  choose.setAttribute('aria-label', '分配角色：' + item.name);
  for (const [value, title] of Object.entries(labels)) choose.add(new Option(title, value, false, role === value));
  choose.onchange = () => perform(() => move(item.id, choose.value));
  actions.append(choose);
  el.append(actions);
  return el;
}
for (const lane of $$('.lane')) {
  lane.ondragover = event => { if (dragging) { event.preventDefault(); lane.classList.add('drop'); } };
  lane.ondragleave = event => { if (!lane.contains(event.relatedTarget)) lane.classList.remove('drop'); };
  lane.ondrop = event => {
    event.preventDefault(); lane.classList.remove('drop');
    if (!dragging) return;
    const id = dragging; dragging = undefined;
    perform(() => move(id, lane.dataset.role));
  };
}
const cf = $('#connection-form');
const isCliKind = kind => kind === 'codex' || kind === 'agy';
let modelLoad = 0;
let cliModels = [];
const effortLabel = value => value === 'xhigh' ? 'XHigh' : value ? value[0].toUpperCase() + value.slice(1) : '';
for (const [value, [glyph, title]] of Object.entries(icons)) {
  const label = make('label', '', 'icon-option');
  const input = make('input');
  input.type = 'radio';
  input.name = 'icon';
  input.value = value;
  input.setAttribute('aria-label', title);
  const display = make('span', glyph);
  display.title = title;
  display.setAttribute('aria-hidden', 'true');
  label.append(input, display);
  $('#icon-options').append(label);
}
function kindFields() {
  const kind = cf.elements.kind.value;
  const isApi = !isCliKind(kind);
  $$('[data-api]').forEach(el => { el.hidden = !isApi; });
  $$('[data-cli]').forEach(el => { el.hidden = isApi; });
  cf.elements.model.required = isApi;
  cf.elements.model.disabled = !isApi;
  cf.elements.cliModel.disabled = isApi;
  $('#reasoning-field').hidden = kind !== 'codex';
  cf.elements.reasoningEffort.disabled = kind !== 'codex';
  cf.elements.url.placeholder = kind === 'gemini' ? 'https://generativelanguage.googleapis.com/v1beta' : 'https://api.deepseek.com';
}
function drawReasoningEfforts(selected = '', retainDuringLoad = false) {
  const picker = cf.elements.reasoningEffort;
  const model = cf.elements.cliModel.value;
  const info = cliModels.find(item => model ? item.id === model : item.isDefault);
  const defaults = info?.defaultReasoningEffort;
  const options = [...(info?.reasoningEfforts || [])];
  if (retainDuringLoad && selected && !options.includes(selected)) options.push(selected);
  picker.replaceChildren(new Option('使用模型默认强度' + (defaults ? ' · ' + effortLabel(defaults) : ''), ''),
    ...options.map(value => new Option(effortLabel(value), value)));
  picker.value = options.includes(selected) ? selected : '';
}
async function loadCliModels(selected = cf.elements.cliModel.value, effort = cf.elements.reasoningEffort.value) {
  const request = ++modelLoad;
  const kind = cf.elements.kind.value;
  cliModels = [];
  if (!isCliKind(kind)) return;
  const picker = cf.elements.cliModel;
  const feedback = $('#model-status');
  const defaults = new Option('使用 CLI 默认模型', '');
  const legacy = kind === 'codex' && selected === 'deepseek-flash';
  const retained = legacy ? '' : selected;
  picker.replaceChildren(defaults);
  if (retained) picker.add(new Option(retained, retained, false, true));
  drawReasoningEfforts(effort, true);
  $('#reload-models').disabled = true;
  feedback.textContent = '正在从本机 CLI 加载模型…';
  try {
    const reply = await api('/connection/models', { kind, executable: cf.elements.executable.value.trim() });
    if (request !== modelLoad) return;
    cliModels = reply.models;
    picker.replaceChildren(defaults, ...reply.models.map(model =>
      new Option(model.label === model.id ? model.id : model.label + ' · ' + model.id, model.id)));
    const found = reply.models.some(model => model.id === retained);
    picker.value = found ? retained : '';
    const recommended = reply.models.find(model => model.isDefault);
    if (recommended) defaults.textContent = '使用 CLI 默认模型 · ' + recommended.label;
    drawReasoningEfforts(!selected || found ? cf.elements.reasoningEffort.value : '');
    feedback.textContent = selected && !found ? '原模型不在列表中，已选用 CLI 默认模型。' : '已加载 ' + reply.models.length + ' 个模型。';
  } catch (error) {
    if (request === modelLoad) feedback.textContent = '加载失败：' + error.message;
  } finally {
    if (request === modelLoad) $('#reload-models').disabled = false;
  }
}
$('#reload-models').onclick = () => { void loadCliModels(); };
cf.elements.cliModel.onchange = () => drawReasoningEfforts();
cf.elements.executable.onchange = () => { void loadCliModels(); };
cf.elements.kind.onchange = () => {
  cf.elements.model.value = cf.elements.kind.value === 'openai' ? 'deepseek-flash' : '';
  cf.elements.url.value = '';
  cf.elements.key.value = '';
  cf.elements.executable.value = '';
  kindFields();
  void loadCliModels('', '');
};
function edit(item = {}) {
  cf.reset();
  for (const [key, value] of Object.entries({ id:'', name:'', kind:'openai', model:isCliKind(item.kind) ? '' : 'deepseek-flash', url:'', executable:'', limit:1, icon:'robot', ...item })) {
    if (cf.elements.namedItem(key)) cf.elements.namedItem(key).value = value ?? '';
  }
  cf.elements.key.placeholder = item.hasKey ? '留空保留当前地址的密钥' : '在本机填写';
  $('#connection-title').textContent = item.id ? '编辑连接' : '添加连接';
  kindFields();
  $('#connection-dialog').showModal();
  void loadCliModels(item.model || '', item.reasoningEffort || '');
}
function submitForm(form, action) {
  form.onsubmit = event => {
    event.preventDefault();
    const submit = form.querySelector('button:not([type]), button[type=submit]');
    submit.disabled = true;
    void perform(async () => {
      form.querySelector('[role=alert]')?.remove();
      try { await action(Object.fromEntries(new FormData(form))); }
      catch (error) {
        if (!form.closest('dialog')?.open) throw error;
        const feedback = make('p', error.message);
        feedback.setAttribute('role', 'alert');
        form.insertBefore(feedback, form.querySelector('.actions'));
      }
      finally { submit.disabled = false; }
    });
  };
}
submitForm(cf, async data => {
  data.limit = Number(data.limit);
  data.clearKey = !!data.clearKey;
  if (!data.id) delete data.id;
  if (isCliKind(data.kind)) { data.model = data.cliModel || ''; data.url = ''; data.key = ''; }
  delete data.cliModel;
  await api('/connection', data); $('#connection-dialog').close(); await refresh();
});
$('#add').onclick = () => edit();
$('#add-project').onclick = () => $('#project-dialog').showModal();
$('#add-team').onclick = () => { $('#team-form').reset(); $('#team-dialog').showModal(); };
$('#delete-team').onclick = () => perform(async () => {
  const team = currentTeam();
  if (!confirm('删除任务「' + team.name + '」？可以从「已删除任务」恢复团队和运行记录。')) return;
  await api('/team/delete', { teamId: team.id });
  if (teamId === team.id) selectTeam('default');
  await refresh();
});
function drawDeletedTeams() {
  const list = $('#deleted-teams');
  list.replaceChildren(...state.deletedTeams.map(team => {
    const row = make('div', '', 'deleted-team');
    row.append(make('span', team.name), button('恢复', async () => {
      await api('/team/restore', { teamId: team.id });
      await refresh();
      $('#deleted-teams-dialog').close();
      selectTeam(team.id);
    }));
    return row;
  }));
}
$('#show-deleted-teams').onclick = () => {
  drawDeletedTeams();
  $('#deleted-teams-dialog').showModal();
};
$('#copy-default').onclick = () => perform(async () => {
  if (!confirm('用默认团队的角色分配覆盖「' + currentTeam().name + '」？')) return;
  await api('/team/copy-default', { teamId });
  await refresh();
});
$$('[data-close]').forEach(el => el.onclick = () => el.closest('dialog').close());
submitForm($('#team-form'), async ({ name, copyDefault }) => {
  const team = await api('/team/create', { name, copyDefault: Boolean(copyDefault) });
  $('#team-dialog').close();
  await refresh();
  selectTeam(team.id);
});
submitForm($('#project-form'), async ({ name, directory, exe, args }) => {
  await api('/project', { name, directory, test: exe ? { exe, args: JSON.parse(args || '[]') } : undefined });
  $('#project-dialog').close(); $('#project-form').reset(); await refresh();
});
submitForm($('#submit-run'), async data => {
  const submittedTeam = teamId;
  const result = await api('/submit', { ...data, teamId: submittedTeam });
  openRuns.add(result.runId);
  if (teamId === submittedTeam) $('#submit-run').elements.request.value = '';
  else if (drafts.has(submittedTeam)) drafts.get(submittedTeam).request = '';
  await refresh();
});
function drawRuns() {
  const picker = $('#submit-run').elements.projectId;
  const selected = picker.value;
  const options = state.projects.map(project => new Option(project.name, project.id));
  if (!options.length) options.push(new Option('请先登记本地项目', ''));
  picker.replaceChildren(...options);
  if (state.projects.some(project => project.id === selected)) picker.value = selected;
  const runs = currentRuns();
  $('#runs').replaceChildren(...runs.map(run => {
    const details = make('details', '', 'run');
    details.open = openRuns.has(run.id);
    details.addEventListener('toggle', () => {
      if (details.open) openRuns.add(run.id);
      else openRuns.delete(run.id);
    });
    const title = make('summary', run.project.name + ' · ' + run.request.slice(0, 90) + ' ');
    title.append(badge(run.state));
    details.append(title, make('p', new Date(run.created).toLocaleString() + ' · ' + run.base.slice(0, 12)));
    if (run.error) details.append(make('pre', run.error));
    if (run.summary) details.append(make('pre', run.summary));
    if (run.state === 'paused') details.append(button('继续运行', async () => { await api('/retry', { runId: run.id }); await refresh(); }));
    if (!['done', 'partial', 'cancelled'].includes(run.state)) details.append(button('取消运行', async () => {
      if (confirm('取消这次运行？')) { await api('/cancel', { runId: run.id }); await refresh(); }
    }));
    for (const task of run.tasks) {
      const block = make('section', '', 'task');
      block.append(make('strong', task.id + ' · ' + labels[task.role] + ' '), badge(task.state), make('p', task.goal),
        make('p', '验收：' + task.acceptance));
      if (task.state === 'running' && task.stage) block.append(make('p', workLabels[task.stage]));
      if (task.depends.length) block.append(make('p', '依赖：' + task.depends.join('、')));
      for (const [key, label] of [['connection','连接'], ['branch','分支'], ['cwd','工作目录'], ['commit','提交'], ['base','任务基线']]) {
        if (task[key]) block.append(make('p', label + '：' + task[key]));
      }
      if (task.result || task.error || task.testOutput) block.append(make('pre', [task.result, task.error, task.testOutput].filter(Boolean).join('\n\n')));
      if (task.cwd) block.append(button('查看 diff', async () => {
        const reply = await api('/diff', { runId: run.id, taskId: task.id });
        $('#diff').textContent = (reply.diff || reply.reason || '无文本变更') + (reply.untracked ? '\n\n未跟踪文件\n' + reply.untracked : '') +
          (reply.truncated ? '\n\n显示已截断' : '');
        $('#diff-dialog').showModal();
      }));
      if (run.state !== 'cancelled' && ['failed', 'blocked', 'conflict', 'interrupted'].includes(task.state)) block.append(button('重试', async () => {
        await api('/retry', { runId: run.id, taskId: task.id }); await refresh();
      }));
      details.append(block);
    }
    return details;
  }));
  if (!runs.length) $('#runs').append(make('p', '这个任务标签暂无运行记录。', 'empty'));
}
$$('nav button').forEach(el => el.onclick = () => {
  page = el.dataset.tab;
  $$('nav button').forEach(tab => tab === el ? tab.setAttribute('aria-current', 'page') : tab.removeAttribute('aria-current'));
  $('#team-view').hidden = page !== 'team';
  $('#runs-view').hidden = page !== 'runs';
  perform(refresh);
});
perform(refresh);
setInterval(() => {
  if (!document.hidden) void refresh({ live: true }).catch(() => {});
}, 2500);

