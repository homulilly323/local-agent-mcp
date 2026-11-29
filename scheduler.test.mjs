import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Scheduler, validatePlan } from './scheduler.mjs';
import { normalizeUsage, processRun, protect } from './runtime.mjs';
import { setTimeout as wait } from 'node:timers/promises';

const task = (id, depends = [], mode = 'write') => ({ id, role: 'worker', mode, goal: 'work ' + id, acceptance: 'verified', depends });
test('rejects cycles and missing dependencies', () => {
  assert.throws(() => validatePlan({ tasks: [task('A', ['B']), task('B', ['A'])] }), /循环/);
  assert.throws(() => validatePlan({ tasks: [task('A', ['B'])] }), /未知依赖/);
});
test('Windows secrets round trip without saving plaintext', { skip: process.platform !== 'win32' }, () => {
  const plaintext = 'probe-value-中文';
  const encrypted = protect(plaintext);
  assert.notEqual(encrypted, plaintext);
  assert.equal(protect(encrypted, true), plaintext);
});
test('normalizes provider usage without treating missing tokens as zero', () => {
  assert.deepEqual(normalizeUsage({ input_tokens: 15, output_tokens: 5 }), { input: 15, output: 5, total: 20 });
  assert.deepEqual(normalizeUsage({ prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }), { input: 20, output: 10, total: 30 });
  assert.deepEqual(normalizeUsage({ promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 30 }), { input: 10, output: 4, total: 30 });
  assert.equal(normalizeUsage({}), null);
});

async function fixture(t, tasks, agent, model) {
  const temp = await mkdtemp(path.resolve(process.env.AGENT_MCP_TEST_ROOT || os.tmpdir(), '.agent-test-'));
  const repo = path.join(temp, 'repo');
  const data = path.join(temp, 'data');
  await mkdir(repo);
  await mkdir(data);
  const git = (args, cwd = repo) => processRun('git', args, { cwd });
  await git(['init', '-b', 'main']);
  await writeFile(path.join(repo, 'base.txt'), 'original\n');
  await git(['add', '.']);
  await git(['-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-m', 'baseline']);
  const scheduler = new Scheduler(data, { model: model || (async (_, prompt) => prompt.includes('Return only JSON') ? JSON.stringify({ tasks }) : 'Summary'), agent });
  t.after(() => scheduler.db.close());
  for (const id of ['architect', 'backup', 'A', 'B', 'C', 'D']) {
    scheduler.put('connection', { id, name: id, kind: 'openai', limit: 1, revision: id, health: 'ready' });
  }
  scheduler.put('team', { id: 'default', architect: ['architect'], worker: ['A', 'B', 'C', 'D'], senior: [] });
  const project = await scheduler.addProject({ directory: repo });
  const { runId } = await scheduler.submit({ projectId: project.id, request: 'Generic task' });
  const until = async predicate => {
    for (let i = 0; i < 360; i++) {
      const run = scheduler.requireRun(runId);
      if (predicate(run)) return run;
      await wait(50);
    }
    throw Error(JSON.stringify(scheduler.requireRun(runId)));
  };
  return { repo, git, scheduler, runId, until };
}

test('four independent writes run in parallel and dependent task sees inherited commits', async t => {
  const seen = new Set();
  let concurrent = 0, peak = 0;
  const tasks = ['A', 'B', 'C', 'D'].map(id => task(id));
  tasks.push(task('E', ['A', 'B', 'C', 'D']));
  const { repo, git, scheduler, runId, until } = await fixture(t, tasks, async (member, prompt, { cwd }) => {
    const id = prompt.match(/^work (\w)/)[1];
    if (id === 'E') {
      for (const item of ['A', 'B', 'C', 'D']) assert.equal(await readFile(path.join(cwd, item + '.txt'), 'utf8'), item);
    } else {
      concurrent++;
      peak = Math.max(peak, concurrent);
      seen.add(member.id);
      for (let n = 0; seen.size < 4 && n < 120; n++) await wait(50);
      concurrent--;
    }
    await writeFile(path.join(cwd, id + '.txt'), id);
    return 'work complete';
  });
  const result = await until(run => ['done', 'partial'].includes(run.state));
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.equal(peak, 4);
  assert.equal(await git(['status', '--porcelain']), '');
  assert.equal(await readFile(path.join(repo, 'base.txt'), 'utf8'), 'original\n');
  const diff = await scheduler.diff(runId, 'E');
  assert.match(diff.diff, /E\.txt/);
  assert.doesNotMatch(diff.diff, /A\.txt/);
});

test('conflicted dependency can resume after manual resolution', async t => {
  const { git, scheduler, runId, until } = await fixture(t, [task('A'), task('B'), task('C', ['A', 'B'])],
    async (_, prompt, { cwd }) => {
      const id = prompt.match(/^work (\w)/)[1];
      await writeFile(path.join(cwd, id === 'C' ? 'result.txt' : 'base.txt'), id + '\n');
      return 'complete';
    });
  const conflicted = await until(run => run.tasks.some(item => item.state === 'conflict'));
  const cwd = conflicted.tasks.find(item => item.id === 'C').cwd;
  await assert.rejects(scheduler.retry(runId, 'C'), /解决冲突/);
  await writeFile(path.join(cwd, 'base.txt'), 'merged\n');
  await git(['add', 'base.txt'], cwd);
  await git(['-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-m', 'merged'], cwd);
  await scheduler.retry(runId, 'C');
  assert.equal((await until(run => run.state === 'done')).state, 'done');
});

test('read work can move to another worker after rate limiting', async t => {
  const { until } = await fixture(t, [task('A', [], 'read')], async member => {
    if (member.id === 'A') throw Object.assign(Error('rate limit'), { status: 429 });
    return 'fallback ' + member.id;
  });
  const result = await until(run => run.state === 'done');
  assert.equal(result.tasks[0].result, 'fallback B');
});

test('a write failure preserves edits and does not change workers automatically', async t => {
  const attempted = [];
  const { until, scheduler, runId } = await fixture(t, [task('A')], async (member, _, { cwd, onWrite }) => {
    attempted.push(member.id);
    onWrite();
    await writeFile(path.join(cwd, 'draft.txt'), 'retained');
    throw Object.assign(Error('rate limit'), { status: 429 });
  });
  const result = await until(run => run.state === 'partial');
  assert.deepEqual(attempted, ['A']);
  assert.equal(await readFile(path.join(result.tasks[0].cwd, 'draft.txt'), 'utf8'), 'retained');
  assert.match((await scheduler.diff(runId, 'A')).untracked, /draft.txt/);
});

test('cancellation reaches the active worker signal and leaves dependent work cancelled', async t => {
  let cancelled = false;
  const { until, scheduler, runId } = await fixture(t, [task('A'), task('B', ['A'])], async (_, __, { signal }) => {
    try { await wait(60000, null, { signal }); }
    finally { cancelled = signal.aborted; }
  });
  await until(run => run.tasks[0]?.startedModel);
  scheduler.cancel(runId);
  for (let attempt = 0; scheduler.active.size && attempt < 100; attempt++) await wait(20);
  assert.equal(cancelled, true);
  assert.deepEqual(scheduler.requireRun(runId).tasks.map(item => item.state), ['cancelled', 'cancelled']);
});

test('live worker readout and cumulative usage stay tied to the connection ID', async t => {
  let finish;
  const hold = new Promise(resolve => { finish = resolve; });
  const { until, scheduler, runId } = await fixture(t, [task('plan', [], 'read'), task('summary', ['plan'], 'read')],
    async (connection, prompt, { onUsage }) => {
      if (prompt.startsWith('work plan')) {
        onUsage({ input: 10, output: 2, total: 12 });
        onUsage(null);
        await hold;
      }
      return 'ready';
    });
  try {
    const running = await until(run => run.tasks[0]?.stage === 'working' && scheduler.get('usage', 'A'));
    assert.equal(scheduler.workByConnection([running]).A[0].taskId, 'plan');
    assert.equal(scheduler.workByConnection([running]).A[0].stage, 'working');
    assert.deepEqual(scheduler.get('usage', 'A'), { id: 'A', replies: 2, metered: 1, input: 10, output: 2, total: 12 });
    assert.equal(scheduler.get('usage', 'B'), undefined);
  } finally { finish(); }
  await until(run => run.state === 'done');
  assert.deepEqual(scheduler.workByConnection([scheduler.requireRun(runId)]), {});
});

