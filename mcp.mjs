import { createInterface } from 'node:readline';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { origin, root } from './settings.mjs';

const str = description => ({ type: 'string', minLength: 1, description });
const runId = { runId: str('Run identifier returned by submit_run or list_runs') };
const taskId = { ...runId, taskId: str('Task identifier within the run, obtained from get_run') };
const instructions = [
  'Bridge to the local multi-agent task orchestration service.',
  'Typical workflow:',
  '1. Call list_projects to inspect registered projects (projectId) and available task teams (teamId).',
  '2. Call submit_run with projectId, request, and optional teamId (defaults to the active team) to queue a run for the configured architect.',
  '3. Call get_run with runId to track run status, per-task progress, taskIds, and final summary; use list_runs to browse recent runs.',
  '4. Call get_task_result or get_task_diff with runId and taskId to inspect a specific task output, Git branch, or diff against baseline.',
  '5. Call cancel_run with runId to abort queued or in-progress work.',
].join('\n');
const definitions = [
  ['list_projects', 'List registered projects (with projectId) and available task teams (with teamId and default teamId)', '/state', {}, []],
  ['submit_run', 'Queue a development or analysis request for the configured architect in a registered project', '/submit', {
    projectId: str('Target project identifier from list_projects'),
    request: str('Detailed task prompt or requirements to submit to the architect'),
    teamId: str('Optional task team identifier from list_projects; omit to use the default team'),
  }, ['projectId', 'request']],
  ['get_run', 'Get run status, individual task IDs/progress, and final summary for a run', '/run', runId],
  ['list_runs', 'List recent runs with their runIds and current statuses', '/runs', {}],
  ['get_task_result', 'Get an individual task result, status, and Git branch name', '/task', taskId],
  ['get_task_diff', 'Get the code diff for an individual task relative to its baseline commit', '/diff', taskId],
  ['cancel_run', 'Cancel queued and currently running work in a run', '/cancel', runId],
];
const tools = definitions.map(([name, description, , properties, required = Object.keys(properties)]) =>
  ({ name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } }));
const send = packet => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...packet }) + '\n');
const versions = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
async function dispatch(packet) {
  const { id, method, params = {} } = packet;
  if (id === undefined) return;
  const answer = result => send({ id, result });
  const fail = (code, message) => send({ id, error: { code, message } });
  if (packet.jsonrpc !== '2.0') return fail(-32600, 'Invalid request');
  if (method === 'initialize') return answer({ protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions.at(-1),
    capabilities: { tools: {} }, serverInfo: { name: 'local-agent-mcp', version: '0.1.0' }, instructions });
  if (method === 'ping') return answer({});
  if (method === 'tools/list') return answer({ tools });
  if (method !== 'tools/call') return fail(-32601, 'Method not found');
  const index = tools.findIndex(tool => tool.name === params.name);
  if (index < 0) return fail(-32602, 'Unknown tool');
  const args = params.arguments ?? {};
  const { properties, required } = tools[index].inputSchema;
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      required.some(key => !(key in args)) || Object.entries(args).some(([key, val]) => !Object.hasOwn(properties, key) || typeof val !== 'string' || !val.trim())) return fail(-32602, 'Invalid tool arguments');
  try {
    const route = definitions[index][2];
    const token = await readFile(path.join(root, 'access-token'), 'utf8');
    const options = { headers: { 'x-agent-token': token }, signal: AbortSignal.timeout(150000) };
    if (route !== '/state') Object.assign(options, { method: 'POST', body: JSON.stringify(args) });
    const response = await fetch(origin + route, options);
    let result = await response.json();
    if (!response.ok) throw Error(result.error || '本地服务请求失败');
    if (route === '/state') result = {
      projects: result.projects, teamId: result.team.id,
      teams: result.teams.map(({ id, name }) => ({ id, name })),
    };
    answer({ content: [{ type: 'text', text: JSON.stringify(result) }] });
  } catch (error) {
    answer({ isError: true, content: [{ type: 'text', text: error.message + '。请确认本地调度服务已启动。' }] });
  }
}
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let packet;
  try { packet = JSON.parse(line); }
  catch { send({ id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
  if (!packet || typeof packet !== 'object' || Array.isArray(packet)) {
    send({ id: null, error: { code: -32600, message: 'Invalid request' } });
    continue;
  }
  void dispatch(packet).catch(() => send({ id: packet.id ?? null, error: { code: -32603, message: 'Internal error' } }));
}

