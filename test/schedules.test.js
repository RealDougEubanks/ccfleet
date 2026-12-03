'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');

let dir;
let schedules;

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ccfleet-sched-'));
  process.env.CCFLEET_STATE_DIR = dir;
  schedules = require('../lib/schedules');
});

after(async () => { await fs.rm(dir, { recursive: true, force: true }); });

test('createSchedule stores a cleaned one-line prompt and computes the next run', async () => {
  const s = await schedules.createSchedule('app', { cron: ' 0  9 * * 1-5 ', prompt: 'Check\nthe\u001b[31m build\u202e  ' });
  assert.match(s.id, /^[a-f0-9]{12}$/);
  assert.equal(s.cron, '0 9 * * 1-5');
  assert.equal(s.prompt, 'Check the [31m build');
  assert.equal(s.enabled, true);
  assert.equal(s.start_if_stopped, false);
  assert.equal(s.wait_minutes, 0);
  assert.ok(Date.parse(s.next_run_at) > Date.now());
  const raw = JSON.parse(await fs.readFile(path.join(dir, 'schedules.json'), 'utf8'));
  assert.equal(raw.schedules.length, 1);
  assert.equal((await fs.stat(path.join(dir, 'schedules.json'))).mode & 0o777, 0o600);
});

test('createSchedule rejects bad input', async () => {
  const bad = [
    { cron: 'nope', prompt: 'x' },
    { cron: '0 0 30 2 *', prompt: 'x' },
    { cron: '* * * * *', prompt: ' \n\t ' },
    { cron: '* * * * *', prompt: 'x'.repeat(4001) },
    { cron: '* * * * *', prompt: 'x', extra: 1 },
    { cron: '* * * * *', prompt: 5 },
    null,
  ];
  for (const input of bad) {
    await assert.rejects(schedules.createSchedule('app', input), { code: 'INVALID_SCHEDULE' }, JSON.stringify(input));
  }
  await assert.rejects(schedules.createSchedule('../x', { cron: '* * * * *', prompt: 'x' }), { code: 'INVALID_PROJECT' });
});

test('updateSchedule, recordRun, moveProject and deleteSchedule', async () => {
  const s = await schedules.createSchedule('two', { cron: '0 * * * *', prompt: 'hello' });
  const u = await schedules.updateSchedule('two', s.id, { enabled: false });
  assert.equal(u.enabled, false);
  assert.equal(u.next_run_at, null);
  await assert.rejects(schedules.updateSchedule('other', s.id, { enabled: true }), { code: 'SCHEDULE_NOT_FOUND' });
  await schedules.recordRun(s.id, 'sent', null);
  assert.equal((await schedules.getSchedule(s.id)).last_run.result, 'sent');
  await schedules.moveProject('two', 'three');
  assert.equal((await schedules.listSchedules('three')).length, 1);
  await schedules.deleteSchedule('three', s.id);
  assert.equal(await schedules.getSchedule(s.id), null);
  await assert.rejects(schedules.deleteSchedule('three', s.id), { code: 'SCHEDULE_NOT_FOUND' });
  assert.equal(await schedules.getSchedule('../../etc'), null);
});

test('clearProject removes only that project', async () => {
  await schedules.createSchedule('keep', { cron: '0 * * * *', prompt: 'a' });
  await schedules.createSchedule('drop', { cron: '0 * * * *', prompt: 'b' });
  await schedules.clearProject('drop');
  assert.equal((await schedules.listSchedules('drop')).length, 0);
  assert.equal((await schedules.listSchedules('keep')).length, 1);
});

test('a corrupt schedules file is refused, not overwritten', async () => {
  const file = path.join(dir, 'schedules.json');
  const good = await fs.readFile(file, 'utf8');
  await fs.writeFile(file, '{"version":1,"schedules":[{"id":"bad"}]}');
  await assert.rejects(schedules.createSchedule('app', { cron: '* * * * *', prompt: 'x' }), { code: 'SCHEDULES_FILE_INVALID' });
  assert.equal(await fs.readFile(file, 'utf8'), '{"version":1,"schedules":[{"id":"bad"}]}');
  await fs.writeFile(file, good);
});

test('wait_minutes is stored, updated and bounded', async () => {
  const s = await schedules.createSchedule('waits', { cron: '0 9 * * *', prompt: 'hi', wait_minutes: 30 });
  assert.equal(s.wait_minutes, 30);
  assert.equal((await schedules.updateSchedule('waits', s.id, { wait_minutes: 0 })).wait_minutes, 0);
  for (const bad of [-1, 121, 1.5, '10', null]) {
    await assert.rejects(schedules.createSchedule('waits', { cron: '0 9 * * *', prompt: 'hi', wait_minutes: bad }), { code: 'INVALID_SCHEDULE' });
  }
  assert.equal(schedules.MAX_WAIT_MINUTES, 120);
});

test('a schedules file written before wait_minutes existed still loads, as no wait', async () => {
  const old = {
    id: 'aaaaaaaaaaaa', project: 'legacy', cron: '0 9 * * *', prompt: 'hi', enabled: true, start_if_stopped: false,
    created_at: new Date().toISOString(), last_run: null,
  };
  await fs.writeFile(path.join(dir, 'schedules.json'), JSON.stringify({ version: 1, schedules: [old] }), { mode: 0o600 });
  const updated = await schedules.updateSchedule('legacy', 'aaaaaaaaaaaa', { enabled: true });
  assert.equal(updated.wait_minutes, 0);
});
