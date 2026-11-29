import { createServer } from 'node:http';
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { root, port, origin } from './settings.mjs';
import { Scheduler, roles, uid } from './scheduler.mjs';
import { ask, protect, capabilities, listCliModels, isReasoningEffort } from './runtime.mjs';

await mkdir(root, { recursive: true });
const tokenPath = path.join(root, 'access-token');
const lockPath = path.join(root, 'service.lock');
const lock = String(process.pid);
for (;;) {
  try {
    await writeFile(lockPath, lock, { flag: 'wx' });
    break;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const old = Number(await readFile(lockPath, 'utf8'));
    if (!Number.isSafeInteger(old) || old <= 0) throw Error('服务锁文件无效');
    try { process.kill(old, 0); } catch (state) {
      if (state.code !== 'ESRCH') throw state;
      await unlink(lockPath);
      continue;
    }
    throw Error('此数据目录已经有运行中的服务');
  }
}
const token = randomBytes(32).toString('hex');
await writeFile(tokenPath, token);
const queue = new Scheduler(root);
if (!queue.get('team', 'default')) {
  const connection = { id: uid(), name: 'Codex CLI', kind: 'codex', limit: 1, revision: uid(), health: 'untested' };
  queue.put('connection', connection);
  queue.put('team', { id: 'default', architect: [connection.id], senior: [], worker: [] });
}
for (const connection of queue.list('connection')) {
  if (connection.kind === 'codex' && connection.model?.trim() === 'deepseek-flash') {
    queue.put('connection', { ...connection, model: '', revision: uid(), health: 'untested', checked: undefined, healthDetail: undefined });
  }
}
const icons = new Set(['robot', 'wrench', 'spark', 'code', 'terminal', 'gear', 'bolt', 'cube']);
const visible = ({ secret, ...connection }) => ({
  ...connection, icon: connection.icon || 'robot', hasKey: Boolean(secret),
  capabilities: capabilities(connection), usage: queue.get('usage', connection.id) || null,
});
const probes = new Set();
const assets = new Map(await Promise.all([['/', 'index.html', 'text/html'], ['/app.js', 'app.js', 'text/javascript'], ['/style.css', 'style.css', 'text/css']]
  .map(async ([route, file, type]) => [route, { type, text: await readFile(new URL(file, import.meta.url), 'utf8') }])));

async function body(req) {
  const parts = [];
  let length = 0;
  for await (const part of req) {
    length += part.length;
    if (length > 120000) throw Error('请求过大');
    parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8') || '{}');
}
function authorized(req) {
  const got = Buffer.from(req.headers['x-agent-token'] || '');
  return got.length === token.length && timingSafeEqual(Buffer.from(token), got);
}
function checkExecutable(executable) {
  if (typeof executable !== 'string' || executable.length > 1000 ||
      (executable && (!path.isAbsolute(executable) || !/\.exe$/i.test(executable)))) {
    throw Error('CLI 路径必须是 .exe 文件的绝对路径');
  }
}
function saveConnection(input) {
  const old = input.id && queue.get('connection', input.id);
  if (input.id && !old) throw Error('找不到连接');
  const { kind, name, url = '', executable = '', model = '', limit = 1, key, icon = old?.icon || 'robot', reasoningEffort = '' } = input;
  if (!['codex', 'agy', 'openai', 'gemini'].includes(kind) || typeof name !== 'string' || !name.trim() || name.length > 80 ||
      !icons.has(icon) || !Number.isInteger(limit) || limit < 1 || limit > 5 ||
      [url, executable, model].some(field => typeof field !== 'string' || field.length > 1000)) throw Error('连接配置无效');
  if (url) {
    const target = new URL(url);
    if (target.username || target.password || target.search || target.hash ||
      (target.protocol !== 'https:' && !(target.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)))) throw Error('请输入 HTTPS API 地址或本机 HTTP 地址');
  }
  if (['openai', 'gemini'].includes(kind) && !model.trim()) throw Error('请填写模型 ID');
  checkExecutable(executable);
  if (reasoningEffort !== '' && !isReasoningEffort(reasoningEffort)) throw Error('思考强度无效');
  const retained = old?.kind === kind && old?.url === url ? old.secret : undefined;
  const secret = key ? protect(String(key)) : input.clearKey ? undefined : retained;
  const modelId = model.trim();
  const configuration = {
    kind, url, executable, model: kind === 'codex' && modelId === 'deepseek-flash' ? '' : modelId,
    reasoningEffort: kind === 'codex' ? reasoningEffort : '', secret,
  };
  const changed = !old || Object.entries(configuration).some(([key, value]) => (old[key] || '') !== (value || ''));
  const connection = { ...old, ...configuration, id: old?.id || uid(), name: name.trim(), icon, limit,
    ...(changed ? { revision: uid(), health: 'untested', checked: undefined, healthDetail: undefined } : {}) };
  queue.put('connection', connection);
  return visible(connection);
}
function requireTeam(id = 'default') {
  const team = queue.get('team', id);
  if (!team || team.deleted) throw Error('找不到可用的任务团队');
  return team;
}
function copyConnection(id, teamId) {
  const source = queue.get('connection', id);
  if (!source) throw Error('找不到连接');
  const names = new Set(queue.list('connection').map(item => item.name));
  const stem = source.name.slice(0, 65);
  let number = 2;
  while (names.has(stem + ' · ' + number)) number++;
  const copy = { ...source, id: uid(), revision: uid(), name: stem + ' · ' + number,
    health: 'untested', checked: undefined, healthDetail: undefined };
  const team = requireTeam(teamId);
  const existingRole = ['senior', 'worker'].find(role => team[role].includes(id));
  queue.db.exec('BEGIN');
  try {
    queue.put('connection', copy);
    if (existingRole) {
      team[existingRole].splice(team[existingRole].indexOf(id) + 1, 0, copy.id);
      queue.put('team', team);
    }
    queue.db.exec('COMMIT');
  } catch (error) {
    queue.db.exec('ROLLBACK');
    throw error;
  }
  return visible(copy);
}
async function handle(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.headers.host !== new URL(origin).host || (req.headers.origin && req.headers.origin !== origin)) {
    res.writeHead(403).end(); return;
  }
  const route = new URL(req.url, origin).pathname;
  const send = (data, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
  const asset = assets.get(route);
  if (req.method === 'GET' && asset) {
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.writeHead(200, { 'Content-Type': asset.type + '; charset=utf-8' }).end(asset.text.replace('__ACCESS_TOKEN__', token));
    return;
  }
  if (!authorized(req)) { send({ error: '本地服务凭据无效' }, 403); return; }
  if (req.method === 'GET' && route === '/state') {
    const runs = queue.list('run');
    const work = queue.workByConnection(runs);
    const allTeams = queue.list('team').reverse();
    const teams = allTeams.filter(team => !team.deleted).map(team => ({ ...team, name: team.name || '默认团队' }));
    const deletedTeams = allTeams.filter(team => team.deleted).map(({ id, name }) => ({ id, name }));
    send({ connections: queue.list('connection').map(item => ({ ...visible(item), health: probes.has(item.id) ? 'checking' : item.health })),
      projects: queue.list('project'), team: requireTeam(), teams, deletedTeams, work, runs: runs.map(item => queue.view(item)) });
    return;
  }
  if (req.method !== 'POST') { send({ error: '未知路由' }, 404); return; }
  const input = await body(req);
  switch (route) {
    case '/connection': return send(saveConnection(input));
    case '/connection/models': {
      const { kind, executable = '' } = input;
      if (!['codex', 'agy'].includes(kind)) throw Error('请选择支持模型发现的 CLI');
      checkExecutable(executable);
      const models = await listCliModels({ kind, executable }, { cwd: root });
      if (!models.length) throw Error('CLI 未返回可选模型，请检查安装和登录状态');
      return send({ models });
    }
    case '/connection/copy': return send(copyConnection(input.id, input.teamId));
    case '/connection/delete': {
      queue.db.exec('BEGIN');
      try {
        for (const team of queue.list('team')) {
          for (const role of roles) team[role] = team[role].filter(id => id !== input.id);
          queue.put('team', team);
        }
        queue.db.prepare("DELETE FROM records WHERE kind='connection' AND id=?").run(input.id);
        queue.db.exec('COMMIT');
      } catch (error) {
        queue.db.exec('ROLLBACK');
        throw error;
      }
      return send({});
    }
    case '/probe': {
      const connection = queue.get('connection', input.id);
      if (!connection || probes.has(input.id)) throw Error('找不到连接或正在检测');
      probes.add(input.id);
      try {
        await ask(connection, 'Reply only with OK.', { probe: true, cwd: root, onUsage: usage => queue.addUsage(connection.id, usage) });
        queue.health(connection);
      } catch (error) { queue.health(connection, error); }
      finally { probes.delete(input.id); }
      return send(visible(queue.get('connection', input.id) || connection));
    }
    case '/team': {
      const team = requireTeam(input.teamId);
      const used = new Set();
      for (const role of roles) {
        const ids = input[role];
        if (!Array.isArray(ids) || (role === 'architect' && ids.length > 1)) throw Error('角色配置无效');
        for (const id of ids) {
          if (used.has(id) || !queue.get('connection', id)) throw Error('连接重复或不存在');
          used.add(id);
        }
        team[role] = ids;
      }
      queue.put('team', team);
      return send(team);
    }
    case '/team/create': {
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      if (!name || name.length > 80 || name === '默认团队' || queue.list('team').some(team => team.name === name)) {
        throw Error('请输入不重复的任务名称，最多 80 个字符');
      }
      const defaults = requireTeam();
      const team = { id: uid(), name };
      for (const role of roles) team[role] = input.copyDefault ? [...defaults[role]] : [];
      queue.put('team', team);
      return send(team, 201);
    }
    case '/team/copy-default': {
      const team = requireTeam(input.teamId);
      const defaults = requireTeam();
      for (const role of roles) team[role] = [...defaults[role]];
      queue.put('team', team);
      return send(team);
    }
    case '/team/delete': {
      if (!input.teamId || input.teamId === 'default') throw Error('默认团队不能删除');
      const team = requireTeam(input.teamId);
      if (queue.list('run').some(run => run.team?.id === team.id && ['queued', 'planning', 'running', 'summarizing'].includes(run.state))) {
        throw Error('这个任务还有在途运行。请先等待完成或取消运行。');
      }
      team.deleted = new Date().toISOString();
      queue.put('team', team);
      return send({ id: team.id });
    }
    case '/team/restore': {
      const team = queue.get('team', input.teamId);
      if (!team?.deleted) throw Error('找不到已删除的任务');
      delete team.deleted;
      queue.put('team', team);
      return send(team);
    }
    case '/project': return send(await queue.addProject(input));
    case '/submit': return send(await queue.submit(input));
    case '/run': return send(queue.view(queue.requireRun(input.runId)));
    case '/runs': return send(queue.list('run').slice(0, 50).map(({ id, state, created, project }) => ({ id, state, created, project: project.name })));
    case '/task': return send(queue.task(input.runId, input.taskId));
    case '/diff': return send(await queue.diff(input.runId, input.taskId));
    case '/cancel': return send(queue.cancel(input.runId));
    case '/retry': return send(await queue.retry(input.runId, input.taskId));
    default: return send({ error: '未知路由' }, 404);
  }
}
const server = createServer((req, res) => handle(req, res).catch(error => {
  if (!res.headersSent) res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: String(error.message).slice(0, 12000) }));
}));
server.on('error', async error => {
  await unlink(lockPath).catch(() => {});
  console.error(error.message);
  process.exit(1);
});
server.listen(port, '127.0.0.1', () => { console.log(origin); queue.tick(); });
let stopping = false;
for (const event of ['SIGINT', 'SIGTERM']) process.on(event, async () => {
  if (stopping) return;
  stopping = true;
  queue.stopping = true;
  server.close();
  for (const active of queue.active.values()) active.control.abort();
  for (let i = 0; i < 40 && queue.active.size; i++) await new Promise(resolve => setTimeout(resolve, 100));
  await unlink(lockPath).catch(() => {});
  process.exit(0);
});

