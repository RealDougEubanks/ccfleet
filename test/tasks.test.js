'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { fakeLogger, tempDir } = require('./helpers');
const { MAX_FILES, MAX_FILE_BYTES, createTasks, taskStatus } = require('../lib/tasks');

const NOW = new Date(2026, 11, 22, 12, 0).getTime();
const HOUR = 60 * 60 * 1000;
const iso = (t) => new Date(t).toISOString();
const today = (h, m = 0) => new Date(2026, 11, 22, h, m).getTime();

let state;
let logger;

beforeEach(() => {
  state = tempDir('tasks');
  process.env.CCFLEET_STATE_DIR = state;
  logger = fakeLogger();
});

afterEach(() => {
  delete process.env.CCFLEET_STATE_DIR;
  fs.rmSync(state, { recursive: true, force: true });
});

const run = (startedAt, over = {}) => ({
  started_at: iso(startedAt), finished_at: iso(startedAt + 52000), result: 'ok', summary: 'All good', ...over,
});

function task(over = {}) {
  return {
    version: 1, id: 'morning', project: 'work/app', name: 'Morning briefing', description: 'Checks things',
    scheduler: 'launchd', cron: '0 7 * * *', grace_minutes: 30, enabled: true, last_run: run(today(7)), ...over,
  };
}

function write(content, name = 'morning.json') {
  const dir = path.join(state, 'tasks');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

const read = (now = NOW) => createTasks({ logger, now: () => now }).list();

async function rejected(content, code = 'TASK_FILE_INVALID') {
  write(content);
  assert.deepEqual(await read(), { tasks: [], invalid: [{ file: 'morning.json', error_code: code }] });
}

test('a valid file is listed with its status and next run', async () => {
  write(task());
  const { tasks, invalid } = await read();
  assert.deepEqual(invalid, []);
  assert.deepEqual(tasks, [{ ...task(), status: 'ok', next_run_at: iso(new Date(2026, 11, 23, 7)) }]);
});

test('no tasks folder means no tasks', async () => {
  assert.deepEqual(await read(), { tasks: [], invalid: [] });
});

test('status: the results of the last run', () => {
  assert.equal(taskStatus(task(), 0, NOW), 'ok');
  assert.equal(taskStatus(task({ last_run: run(today(7), { result: 'review' }) }), 0, NOW), 'review');
  assert.equal(taskStatus(task({ last_run: run(today(7), { result: 'failed' }) }), 0, NOW), 'failed');
  assert.equal(taskStatus(task({ enabled: false, last_run: null }), 0, NOW), 'paused');
  assert.equal(taskStatus(task({ cron: null, last_run: run(NOW - 1000 * HOUR) }), 0, NOW), 'ok');
});

test('status: running for up to 6 hours, then failed', () => {
  const unfinished = (startedAt) => task({ cron: null, last_run: run(startedAt, { finished_at: null, result: null, summary: null }) });
  assert.equal(taskStatus(unfinished(NOW - 6 * HOUR + 1), 0, NOW), 'running');
  assert.equal(taskStatus(unfinished(NOW - 6 * HOUR), 0, NOW), 'failed');
});

test('status: a run that is still going is running, not missed, when the next one comes due', () => {
  const t = task({ cron: '0 * * * *', grace_minutes: 5, last_run: run(NOW - 2 * HOUR, { finished_at: null, result: null }) });
  assert.equal(taskStatus(t, 0, NOW), 'running');
});

test('status: missed once the grace after the due time is over', () => {
  const t = task({ last_run: run(today(7) - 24 * HOUR) });
  assert.equal(taskStatus(t, 0, today(7, 29)), 'ok');
  assert.equal(taskStatus(t, 0, today(7, 30)), 'missed');
  assert.equal(taskStatus(task({ last_run: run(today(7)) }), 0, today(7, 30)), 'ok');
});

test('status: a task due more often than its grace can still be missed', () => {
  const t = task({ cron: '*/15 * * * *', grace_minutes: 30, last_run: run(NOW - 3 * HOUR) });
  assert.equal(taskStatus(t, 0, NOW), 'missed');
});

test('status: a task that never ran is missed only for due times after the file was written', () => {
  const t = task({ last_run: null });
  assert.equal(taskStatus(t, today(8), NOW), 'waiting');
  assert.equal(taskStatus(t, today(6), NOW), 'missed');
  assert.equal(taskStatus(task({ cron: null, last_run: null }), 0, NOW), 'waiting');
});

test('every field is checked', async () => {
  const bad = [
    { version: 2 }, { id: 'Morning' }, { id: 'x'.repeat(65) }, { project: '../app' }, { project: 'a/b/c' },
    { name: '' }, { name: ' \u200b' }, { name: 'x'.repeat(81) }, { description: 'x'.repeat(201) }, { description: null },
    { scheduler: 'at' }, { cron: '@daily' }, { cron: '0 0 30 2 *' }, { cron: '' },
    { grace_minutes: 0 }, { grace_minutes: 1441 }, { grace_minutes: 1.5 }, { enabled: 'yes' }, { extra: 1 }, { last_run: undefined },
    { last_run: run(NOW, { started_at: '2026-12-21 12:00' }) },
    { last_run: run(NOW, { started_at: '2026-12-21T12:00:00+00:00' }) },
    { last_run: run(NOW, { finished_at: iso(NOW - 1) }) },
    { last_run: run(NOW, { finished_at: null }) },
    { last_run: run(NOW, { result: null }) },
    { last_run: run(NOW, { result: 'good' }) },
    { last_run: run(NOW, { summary: 'x'.repeat(201) }) },
    { last_run: run(NOW, { extra: 1 }) },
  ];
  for (const over of bad) await rejected(task(over));
});

test('values at their limits are accepted', async () => {
  for (const over of [
    { name: 'x'.repeat(80) }, { description: '' }, { description: 'x'.repeat(200) }, { cron: null, scheduler: 'other' },
    { grace_minutes: 1 }, { grace_minutes: 1440 }, { project: 'app' }, { last_run: null },
    { last_run: run(NOW, { summary: 'x'.repeat(200) }) }, { last_run: run(NOW, { summary: null }) },
  ]) {
    write(task(over));
    assert.deepEqual((await read()).invalid, [], JSON.stringify(over));
  }
  write(task({ grace_minutes: undefined }));
  assert.equal((await read()).tasks[0].grace_minutes, 30);
  write(task({ id: 'x'.repeat(64) }), `${'x'.repeat(64)}.json`);
  assert.equal((await read()).tasks.length, 2);
});

test('corrupt, oversized and misnamed files are invalid', async () => {
  await rejected('{"version": 1,');
  await rejected('');
  await rejected('null');
  await rejected(JSON.stringify(task()) + ' '.repeat(MAX_FILE_BYTES), 'TASK_FILE_TOO_LARGE');
  await rejected(task({ id: 'evening' }), 'TASK_ID_MISMATCH');
  const exact = JSON.stringify(task());
  write(exact + ' '.repeat(MAX_FILE_BYTES - Buffer.byteLength(exact)));
  assert.equal((await read()).tasks.length, 1);
});

test('symlinks, folders and pipes are not read, and other files are ignored', async () => {
  const real = path.join(state, 'elsewhere.json');
  fs.writeFileSync(real, JSON.stringify(task({ id: 'link' })));
  write(task());
  const dir = path.join(state, 'tasks');
  fs.symlinkSync(real, path.join(dir, 'link.json'));
  fs.mkdirSync(path.join(dir, 'folder.json'));
  execFileSync('mkfifo', [path.join(dir, 'pipe.json')]);
  write('half a file', 'morning.json.123.tmp');
  const { tasks, invalid } = await read();
  assert.deepEqual(tasks.map((t) => t.id), ['morning']);
  assert.deepEqual(invalid, ['folder', 'link', 'pipe'].map((n) => ({ file: `${n}.json`, error_code: 'TASK_FILE_UNREADABLE' })));
});

test('an unreadable tasks folder is reported, not thrown', async () => {
  fs.writeFileSync(path.join(state, 'tasks'), 'a file');
  assert.deepEqual(await read(), { tasks: [], invalid: [{ file: 'tasks', error_code: 'TASK_FILE_UNREADABLE' }] });
});

test('at most 100 files are read', async () => {
  for (let i = 0; i <= MAX_FILES; i += 1) {
    const id = `t${String(i).padStart(3, '0')}`;
    write(task({ id }), `${id}.json`);
  }
  const { tasks, invalid } = await read();
  assert.equal(tasks.length, 100);
  assert.deepEqual(invalid, [{ file: 't100.json', error_code: 'TASK_LIMIT_REACHED' }]);
});

test('text is cleaned but markup is left as text', async () => {
  write(task({ name: 'A\u0007 \u202eB', last_run: run(today(7), { summary: '<img src=x>\nnext' }) }));
  const [t] = (await read()).tasks;
  assert.equal(t.name, 'A B');
  assert.equal(t.last_run.summary, '<img src=x> next');
});

test('failed and missed tasks come first, and alerts name the worst per project', async () => {
  write(task({ id: 'ok' }), 'ok.json');
  write(task({ id: 'missed', last_run: run(today(7) - 48 * HOUR) }), 'missed.json');
  write(task({ id: 'failed', last_run: run(today(7), { result: 'failed' }) }), 'failed.json');
  write(task({ id: 'other', project: 'site', last_run: run(today(7) - 48 * HOUR) }), 'other.json');
  write(task({ id: 'fine', project: 'fine' }), 'fine.json');
  const tasks = createTasks({ logger, now: () => NOW });
  assert.deepEqual((await tasks.list()).tasks.map((t) => t.status), ['failed', 'missed', 'missed', 'ok', 'ok']);
  assert.deepEqual([...await tasks.alerts()], [['work/app', 'failed'], ['site', 'missed']]);
});

test('a bad file is logged once until its problem changes', async () => {
  let now = NOW;
  const tasks = createTasks({ logger, now: () => now });
  const next = async () => { now += 5000; await tasks.list(); };
  write('nope');
  await next();
  await next();
  assert.equal(logger.logs.length, 1);
  assert.deepEqual(logger.logs[0], { level: 'warn', msg: 'a scheduled task file was not used', event: 'task_file_rejected', file: 'morning.json', code: 'TASK_FILE_INVALID' });
  write(task({ id: 'x' }));
  await next();
  assert.equal(logger.logs.length, 2);
  write(task());
  await next();
  write('nope');
  await next();
  assert.equal(logger.logs.length, 3);
});
