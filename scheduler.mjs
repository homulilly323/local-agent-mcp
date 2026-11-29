import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { apiTask, ask, capabilities, parseJson, processRun } from './runtime.mjs';

export const roles = ['architect', 'senior', 'worker'];
export const uid = () => randomUUID();
const terminal = new Set(['done', 'failed', 'blocked', 'cancelled', 'conflict', 'interrupted']);
const git = (cwd, args, signal) => processRun('git', ['-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'), '-c', 'commit.gpgsign=false', ...args], { cwd, signal });
const failureState = error => {
  const message = String(error.message);
  if (error.status === 429 || /rate limit|too many requests|quota/i.test(message)) return 'limited';
  if ([401, 403].includes(error.status) || /authentication|login required|unauthorized/i.test(message)) return 'auth';
  if (error.name === 'TimeoutError' || /超时|timed out/i.test(message)) return 'timeout';
  return 'error';
};

export function validatePlan(plan) {
  if (!Array.isArray(plan?.tasks) || !plan.tasks.length || plan.tasks.length > 24) throw Error('计划必须包含 1–24 项任务');
  const found = new Map();
  for (const task of plan.tasks) {
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(task.id) || found.has(task.id) ||
      !['senior', 'worker'].includes(task.role) || !['read', 'write'].includes(task.mode) ||
      typeof task.goal !== 'string' || !task.goal.trim() || task.goal.length > 8000 ||
      typeof task.acceptance !== 'string' || task.acceptance.length > 4000 ||
      !Array.isArray(task.depends) || new Set(task.depends).size !== task.depends.length) throw Error('任务字段无效');
    found.set(task.id, task);
  }
  const visited = new Set(), visiting = new Set();
  const visit = id => {
    if (visited.has(id)) return;
    if (!found.has(id)) throw Error(`未知依赖 ${id}`);
    if (visiting.has(id)) throw Error('任务计划存在循环依赖');
    visiting.add(id);
    for (const dep of found.get(id).depends) visit(dep);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of found.keys()) visit(id);
  return plan.tasks.map(({ id, role, mode, goal, acceptance, depends }) =>
    ({ id, role, mode, goal, acceptance, depends, state: 'queued', excluded: [] }));
}

export class Scheduler {
  constructor(root, { model = ask, agent = apiTask } = {}) {
    this.root = root;
    this.model = model;
    this.agent = agent;
    this.db = new DatabaseSync(path.join(root, 'state.sqlite'));
    this.db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS records (kind TEXT, id TEXT, value TEXT, PRIMARY KEY(kind,id));");
    this.active = new Map();
    for (const run of this.list('run')) {
      if (['planning', 'summarizing'].includes(run.state)) {
        run.resume = run.state === 'planning' ? 'queued' : 'running';
        run.state = 'paused';
        run.error = '服务重启，需重新运行架构师步骤';
      }
      for (const task of run.tasks) {
        if (task.state === 'running') {
          task.state = 'interrupted';
          task.error = '服务重启，检查 worktree 后可重试';
        }
      }
      this.put('run', run);
    }
  }
  get(kind, id) {
    const row = this.db.prepare('SELECT value FROM records WHERE kind=? AND id=?').get(kind, id);
    return row ? JSON.parse(row.value) : undefined;
  }
  list(kind) {
    return this.db.prepare('SELECT value FROM records WHERE kind=? ORDER BY rowid DESC').all(kind).map(row => JSON.parse(row.value));
  }
  put(kind, value) {
    this.db.prepare('INSERT INTO records VALUES (?,?,?) ON CONFLICT(kind,id) DO UPDATE SET value=excluded.value').run(kind, value.id, JSON.stringify(value));
  }
  patchRun(id, fn) {
    const run = this.get('run', id);
    fn(run);
    this.put('run', run);
    return run;
  }
  async addProject({ name, directory, test }) {
    if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new Error('请输入绝对仓库路径');
    const root = await git(directory, ['rev-parse', '--show-toplevel']);
    if (test && (typeof test.exe !== 'string' || !path.isAbsolute(test.exe) ||
        !Array.isArray(test.args) || test.args.some(arg => typeof arg !== 'string'))) throw Error('测试命令需要绝对可执行路径和参数数组');
    const project = { id: uid(), name: String(name || path.basename(root)), directory: root, test };
    this.put('project', project);
    return project;
  }
  async submit({ projectId, request, teamId = 'default' }) {
    const project = this.get('project', projectId);
    const team = this.get('team', teamId);
    if (!project || team?.deleted || !team?.architect?.length || typeof request !== 'string' || !request.trim() || request.length > 24000) throw Error('需要有效项目、架构师和需求');
    const base = await git(project.directory, ['rev-parse', 'HEAD']);
    if (this.get('team', teamId)?.deleted) throw Error('任务团队已删除');
    const connections = [...new Set(roles.flatMap(role => team[role] || []))].map(id => this.get('connection', id)).filter(Boolean);
    const run = { id: uid(), created: new Date().toISOString(), project, base, team, connections, request, tasks: [], state: 'queued' };
    this.put('run', run);
    this.tick();
    return { runId: run.id };
  }
  health(connection, error) {
    const current = this.get('connection', connection.id);
    if (current?.revision !== connection.revision) return;
    this.put('connection', { ...current, checked: new Date().toISOString(),
      health: error ? failureState(error) : 'ready', healthDetail: error ? String(error.message).slice(0, 300) : '' });
  }
  addUsage(id, usage) {
    const stats = this.get('usage', id) || { id, replies: 0, metered: 0, input: null, output: null, total: null };
    stats.replies++;
    if (usage) {
      stats.metered++;
      for (const key of ['input', 'output', 'total']) {
        if (Number.isSafeInteger(usage[key]) && usage[key] >= 0) stats[key] = (stats[key] ?? 0) + usage[key];
      }
    }
    this.put('usage', stats);
  }
  workByConnection(runs) {
    const work = {};
    const ids = new Map(runs.map(run => [run.id, run]));
    for (const [key, { connection, control }] of this.active) {
      const [runId, step] = key.split('/');
      const run = ids.get(runId);
      if (!run) continue;
      const architectStep = step === '@plan' || step === '@summary';
      const task = architectStep ? null : run.tasks.find(item => item.id === step);
      (work[connection] ??= []).push({
        runId, project: run.project.name, taskId: task?.id, goal: task?.goal,
        stage: control.signal.aborted ? 'cancelling' :
          step === '@plan' ? 'planning' : step === '@summary' ? 'summarizing' : task?.stage || 'starting',
      });
    }
    return work;
  }
  connection(run, role, mode, excluded = []) {
    const candidates = (run.team[role] || []).map(id => run.connections.find(item => item.id === id))
      .filter(item => item && !excluded.includes(item.id) && capabilities(item).includes(mode))
      .filter(item => {
        const current = this.get('connection', item.id);
        return current?.revision !== item.revision || !['limited', 'auth', 'timeout', 'error'].includes(current.health);
      });
    return {
      available: candidates.length,
      next: candidates.find(item => [...this.active.values()].filter(active => active.connection === item.id).length < item.limit),
    };
  }
  launch(run, connection, taskId, action) {
    const key = run.id + '/' + taskId;
    const control = new AbortController();
    this.active.set(key, { connection: connection.id, control });
    action(control.signal).catch(error => console.error(error.message)).finally(() => {
      this.active.delete(key);
      queueMicrotask(() => this.tick());
    });
  }
  tick() {
    if (this.stopping || this.active.size >= 5) return;
    for (const run of this.list('run').reverse()) {
      if (this.active.size >= 5) break;
      if (run.state === 'queued') {
        const candidate = this.connection(run, 'architect', 'read');
        if (!candidate.available) this.pause(run.id, 'queued', '架构师连接不可用，检测恢复后继续');
        if (candidate.next) {
          this.patchRun(run.id, item => { item.state = 'planning'; });
          this.launch(run, candidate.next, '@plan', signal => this.architect(run, candidate.next, signal, true));
        }
      }
      if (run.state !== 'running') continue;
      const tasks = run.tasks;
      if (tasks.every(task => terminal.has(task.state))) {
        if (tasks.some(task => ['conflict', 'interrupted'].includes(task.state))) continue;
        const candidate = this.connection(run, 'architect', 'read');
        if (!candidate.available) this.pause(run.id, 'running', '架构师连接不可用，检测恢复后继续汇总');
        if (candidate.next) {
          this.patchRun(run.id, item => { item.state = 'summarizing'; });
          this.launch(run, candidate.next, '@summary', signal => this.architect(run, candidate.next, signal, false));
        }
        continue;
      }
      let dirty = false;
      for (const task of tasks.filter(item => item.state === 'queued')) {
        if (this.active.size >= 5) break;
        const deps = task.depends.map(id => tasks.find(item => item.id === id));
        if (deps.some(dep => ['failed', 'blocked', 'cancelled'].includes(dep.state))) {
          this.patchTask(run.id, task.id, { state: 'blocked', error: '上游任务未交付' });
          dirty = true;
          continue;
        }
        if (deps.some(dep => dep.state !== 'done')) continue;
        const candidate = this.connection(run, task.role, task.mode, task.excluded);
        if (!candidate.available) {
          this.patchTask(run.id, task.id, { state: 'failed', error: task.error || '该角色暂无可用连接' });
          dirty = true;
        }
        if (!candidate.next) continue;
        this.patchTask(run.id, task.id, { state: 'running', stage: 'starting', connection: candidate.next.name, connectionId: candidate.next.id, error: '' });
        this.launch(run, candidate.next, task.id, signal => this.execute(run, task, candidate.next, signal));
      }
      if (dirty) queueMicrotask(() => this.tick());
    }
  }
  patchTask(runId, taskId, data) {
    this.patchRun(runId, run => {
      if (run.state !== 'cancelled') Object.assign(run.tasks.find(task => task.id === taskId), data);
    });
  }
  pause(id, resume, error) {
    this.patchRun(id, run => {
      if (run.state !== 'cancelled') Object.assign(run, { state: 'paused', resume, error });
    });
  }
  async architect(run, connection, signal, planning) {
    const notes = planning
      ? 'Return only JSON: {"tasks":[{"id":"short-id","role":"worker or senior","mode":"read or write","goal":"concrete task","acceptance":"success criterion","depends":["existing-task-id"]}]}. Independent tasks should run in parallel. Available roles and capabilities: ' +
        JSON.stringify(Object.fromEntries(['senior', 'worker'].map(role => [role, run.team[role].flatMap(id => {
          const member = run.connections.find(item => item.id === id);
          return member ? capabilities(member) : [];
        })])))
      : 'Summarize actual results in the user language, including failed work and branches to merge. Results: ' +
        JSON.stringify(run.tasks.map(({ id, state, result, error, branch, commit, testOutput }) =>
          ({ id, state, result: result?.slice(0, 1600), error, branch, commit, testOutput: testOutput?.slice(-600) })));
    try {
      const result = await this.model(connection, run.request + '\n\n' + notes, {
        cwd: run.project.directory, signal, onUsage: usage => this.addUsage(connection.id, usage),
      });
      this.health(connection);
      let tasks;
      if (planning) {
        tasks = validatePlan(parseJson(result));
        for (const task of tasks) {
          if (!run.team[task.role].some(id => run.connections.some(item => item.id === id && capabilities(item).includes(task.mode)))) {
            throw Error(`角色或能力未配置：${task.role}/${task.mode}`);
          }
        }
      }
      this.patchRun(run.id, item => {
        if (item.state === 'cancelled') return;
        Object.assign(item, planning ? { tasks, state: 'running' } : {
          summary: result, state: item.tasks.every(task => task.state === 'done') ? 'done' : 'partial'
        }, { error: '' });
      });
    } catch (error) {
      if (signal.aborted) return;
      if (error.status || /ENOENT|authentication|login|required|quota|rate limit/i.test(error.message)) this.health(connection, error);
      this.pause(run.id, planning ? 'queued' : 'running', error.message);
    }
  }
  async execute(run, task, connection, signal) {
    const cwd = task.cwd || path.join(this.root, 'worktrees', run.id.slice(0, 12), task.id + '-' + uid().slice(0, 6));
    const branch = task.branch || 'agent/' + run.id.slice(0, 12) + '/' + path.basename(cwd);
    let phase = 'setup';
    let startedWriting = task.mode === 'write' && Boolean(task.startedModel && task.cwd);
    try {
      const identity = ['-c', 'user.name=Local Agent MCP', '-c', 'user.email=agent@localhost'];
      if (!task.cwd) {
        await mkdir(path.dirname(cwd), { recursive: true });
        await git(run.project.directory, ['worktree', 'add', '-b', branch, cwd, run.base], signal);
        this.patchTask(run.id, task.id, { cwd, branch });
      }
      if (!task.base) {
        for (const dep of task.depends) {
          const upstream = this.get('run', run.id).tasks.find(item => item.id === dep);
          if (!upstream.commit) continue;
          phase = 'merge';
          await git(cwd, [...identity, 'merge', '--no-edit', upstream.commit], signal);
        }
      }
      const base = await git(cwd, ['rev-parse', 'HEAD'], signal);
      phase = 'model';
      this.patchTask(run.id, task.id, { base, startedModel: true, stage: 'working' });
      const dependencyNotes = this.get('run', run.id).tasks.filter(item => task.depends.includes(item.id))
        .map(({ id, result }) => ({ id, result: result?.slice(0, 3500) }));
      const prompt = task.goal + '\nAcceptance: ' + task.acceptance + '\nDependencies: ' + JSON.stringify(dependencyNotes) +
        '\nGeneral project request: ' + run.request +
        '\nWork inside the allocated checkout. Leave changes uncommitted. Report your work in the user language.';
      const useDirect = ['codex', 'agy'].includes(connection.kind) && task.mode === 'read';
      const options = {
        cwd, signal, write: task.mode === 'write', onWrite: () => { startedWriting = true; },
        onUsage: usage => this.addUsage(connection.id, usage),
      };
      const result = await (useDirect ? this.model : this.agent)(connection, prompt, options);
      this.health(connection);
      phase = 'test';
      this.patchTask(run.id, task.id, { result, stage: 'delivering' });
      let testOutput;
      if (run.project.test && task.mode === 'write') {
        this.patchTask(run.id, task.id, { stage: 'testing' });
        const { exe, args } = run.project.test;
        testOutput = await processRun(exe, args, { cwd, signal, timeout: 300000 });
      }
      phase = 'commit';
      this.patchTask(run.id, task.id, { stage: 'delivering' });
      if (task.mode === 'write') {
        await git(cwd, ['add', '-A'], signal);
        if (await git(cwd, ['status', '--porcelain'], signal)) await git(cwd, [...identity, 'commit', '-m', 'Agent task ' + task.id], signal);
      }
      const commit = await git(cwd, ['rev-parse', 'HEAD'], signal);
      if (task.mode === 'write' && commit === base) throw Error('写入任务未产生可交付的 Git 变更');
      this.patchTask(run.id, task.id, { state: 'done', commit, testOutput, result });
    } catch (error) {
      if (signal.aborted) return;
      if (phase === 'merge') {
        const conflict = await git(cwd, ['diff', '--name-only', '--diff-filter=U']).catch(() => '');
        this.patchTask(run.id, task.id, { state: conflict ? 'conflict' : 'failed', error: error.message });
        return;
      }
      const providerFailure = phase === 'model' && (error.status || /ENOENT|authentication|rate limit|quota|timed out|fetch failed|超时/i.test(error.message));
      if (providerFailure) this.health(connection, error);
      if (providerFailure && !startedWriting) {
        this.patchTask(run.id, task.id, { state: 'queued', startedModel: false, excluded: [...task.excluded, connection.id], error: error.message });
      } else this.patchTask(run.id, task.id, { state: 'failed', error: error.message, ...(phase === 'test' ? { testOutput: error.output } : {}) });
    }
  }
  cancel(id) {
    this.requireRun(id);
    this.patchRun(id, run => {
      if (['done', 'partial', 'cancelled'].includes(run.state)) return;
      run.state = 'cancelled';
      for (const task of run.tasks) if (!terminal.has(task.state)) task.state = 'cancelled';
    });
    for (const [key, active] of this.active) if (key.startsWith(id + '/')) active.control.abort();
    return { runId: id };
  }
  async retry(id, taskId) {
    const run = this.requireRun(id);
    if (run.state === 'cancelled') throw Error('已取消的运行不能重试');
    if ([...this.active.keys()].some(key => key === id + '/@summary' || key === id + '/@plan' || key === id + '/' + taskId)) throw Error('该步骤仍在执行');
    if (!taskId) {
      if (run.state !== 'paused') throw Error('运行未暂停');
      this.patchRun(id, item => Object.assign(item, { state: item.resume, error: '' }));
    } else {
      const task = run.tasks.find(item => item.id === taskId);
      if (!task || !['failed', 'blocked', 'interrupted', 'conflict'].includes(task.state)) throw Error('该任务不可重试');
      if (task.state === 'conflict') {
        if (await git(task.cwd, ['diff', '--name-only', '--diff-filter=U'])) throw Error('请先解决冲突并完成合并提交');
        const merge = await git(task.cwd, ['rev-parse', '--verify', 'MERGE_HEAD']).catch(() => '');
        if (merge) throw Error('请先完成合并提交');
      }
      this.patchRun(id, item => {
        Object.assign(item.tasks.find(member => member.id === taskId), { state: 'queued', excluded: [], error: '' });
        for (const member of item.tasks) if (member.state === 'blocked') member.state = 'queued';
        item.state = 'running';
      });
    }
    this.tick();
    return { runId: id };
  }
  requireRun(id) {
    const run = this.get('run', id);
    if (!run) throw Error('找不到运行');
    return run;
  }
  view(run) {
    const { connections, ...view } = run;
    return view;
  }
  task(id, taskId) {
    const task = this.requireRun(id).tasks.find(item => item.id === taskId);
    if (!task) throw Error('找不到任务');
    return task;
  }
  async diff(id, taskId) {
    const task = this.task(id, taskId);
    if (!task.cwd || !task.base) return { diff: '', reason: '尚无任务基线' };
    const args = ['diff', '--no-ext-diff', '--no-textconv', task.base, ...(task.commit ? [task.commit] : []), '--'];
    const result = await git(task.cwd, args);
    const untracked = task.commit ? '' : await git(task.cwd, ['ls-files', '--others', '--exclude-standard']);
    return { diff: result.slice(0, 100000), untracked, truncated: result.length > 100000 };
  }
}

