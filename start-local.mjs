import { spawn } from 'node:child_process';
import { mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { origin, port, root } from './settings.mjs';

if (process.platform !== 'win32' || Number(process.versions.node.split('.')[0]) < 24) {
  throw Error('Local Agent MCP requires Windows and Node.js 24 or later.');
}
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('AGENT_MCP_PORT must be between 1 and 65535.');
const url = origin + '/';
async function serverResponds() {
  let reply;
  try {
    reply = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(1200) });
  } catch (error) {
    if (['ECONNREFUSED', 'ETIMEDOUT'].includes(error.cause?.code) || error.name === 'TimeoutError') return false;
    throw error;
  }
  if (!reply.ok || !(await reply.text()).includes('name="agent-token"')) {
    throw Error(`Port ${port} is in use. Choose another port.`);
  }
  return true;
}

if (!(await serverResponds())) {
  const entry = fileURLToPath(new URL('./server.mjs', import.meta.url));
  await mkdir(root, { recursive: true });
  const stderr = path.join(root, 'service.err.log');
  const out = await open(path.join(root, 'service.out.log'), 'a');
  const err = await open(stderr, 'a');
  const child = spawn(process.execPath, [entry], {
    cwd: path.dirname(entry), env: { ...process.env, AGENT_MCP_DATA: root, NO_PROXY: '127.0.0.1' },
    windowsHide: true, detached: true, stdio: ['ignore', out.fd, err.fd],
  });
  try {
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
  } finally {
    await Promise.all([out.close(), err.close()]);
  }
  for (let attempt = 0; ; attempt++) {
    if (await serverResponds()) break;
    if (attempt >= 19 || child.exitCode !== null) throw Error(`Scheduler did not start. Inspect ${stderr}.`);
    await delay(250);
  }
}
console.log(url);
