'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createScheduler } = require('../lib/scheduler');

function harness({ session = { session_name: 'app', status: 'active' }, state = 'idle', startOk = true, sendError = null } = {}) {
  const calls = { sent: [], started: 0, recorded: [], logs: [] };
  let current = session;
  const deps = {
    schedules: {
      listSchedules: async () => [],
      recordRun: async (id, result, code) => { calls.recorded.push([id, result, code]); },
    },
    logger: {
      info: (o) => calls.logs.push(o), warn: (o) => calls.logs.push(o), error: (o) => calls.logs.push(o),
    },
    resolveProject: (key) => ({ key, sessionName: 'app' }),
    getSession: async () => current,
    readActivity: async () => ({ state }),
    startSession: async () => {
      calls.started += 1;
      if (startOk) current = { session_name: 'app', status: 'active' };
    },
    sendPrompt: async (name, text) => {
      if (sendError) throw Object.assign(new Error('boom'), { code: sendError });
      calls.sent.push([name, text]);
    },
    wait: async () => {},
  };
  return { deps, calls };
}

const schedule = (extra = {}) => ({ id: 'abcdefabcdef', project: 'app', cron: '* * * * *', prompt: 'run checks', enabled: true, start_if_stopped: false, ...extra });

test('runNow sends the prompt to an idle session and records it without logging the text', async () => {
  const { deps, calls } = harness();
  const r = await createScheduler(deps).runNow(schedule());
  assert.deepEqual(r, { result: 'sent', error_code: null });
  assert.deepEqual(calls.sent, [['app', 'run checks']]);
  assert.deepEqual(calls.recorded, [['abcdefabcdef', 'sent', null]]);
  assert.ok(!JSON.stringify(calls.logs).includes('run checks'));
});

test('runNow skips busy sessions and sessions waiting for input', async () => {
  for (const state of ['working', 'needs_input']) {
    const { deps, calls } = harness({ state });
    assert.equal((await createScheduler(deps).runNow(schedule())).result, 'skipped_busy');
    assert.equal(calls.sent.length, 0);
  }
});

test('runNow skips a session whose claude has exited', async () => {
  const { deps } = harness({ session: { session_name: 'app', status: 'idle' } });
  assert.deepEqual(await createScheduler(deps).runNow(schedule()), { result: 'skipped_not_ready', error_code: 'EXITED' });
});

test('runNow skips when no session is running unless asked to start one', async () => {
  let h = harness({ session: null });
  assert.equal((await createScheduler(h.deps).runNow(schedule())).result, 'skipped_no_session');
  assert.equal(h.calls.started, 0);

  h = harness({ session: null });
  assert.equal((await createScheduler(h.deps).runNow(schedule({ start_if_stopped: true }))).result, 'sent');
  assert.equal(h.calls.started, 1);
});

test('runNow gives up when a started session never becomes ready', async () => {
  const { deps } = harness({ session: null, startOk: false });
  let t = 0;
  deps.now = () => new Date((t += 10000));
  assert.deepEqual(await createScheduler(deps).runNow(schedule({ start_if_stopped: true })), { result: 'skipped_not_ready', error_code: 'START_TIMEOUT' });
});

test('runNow records failures with the error code', async () => {
  const { deps, calls } = harness({ sendError: 'ETIMEDOUT' });
  assert.deepEqual(await createScheduler(deps).runNow(schedule()), { result: 'failed', error_code: 'ETIMEDOUT' });
  assert.equal(calls.logs[0].result, 'failed');
});

test('start plans the next due time for enabled schedules only', async () => {
  const { deps } = harness();
  deps.schedules.listSchedules = async () => [schedule(), schedule({ id: 'bbbbbbbbbbbb', enabled: false })];
  const s = createScheduler(deps);
  await s.start();
  assert.deepEqual([...s._dueAt().keys()], ['abcdefabcdef']);
  s.stop();
});
