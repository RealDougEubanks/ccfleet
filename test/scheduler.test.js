'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createScheduler } = require('../lib/scheduler');

function harness({ session = { session_name: 'app', status: 'active' }, state = 'idle', startOk = true, sendError = null, draft = false } = {}) {
  const calls = { sent: [], started: 0, recorded: [], logs: [], waits: 0 };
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
    readActivity: async () => ({ state: typeof state === 'function' ? state() : state }),
    hasDraft: async () => (typeof draft === 'function' ? draft() : draft),
    startSession: async () => {
      calls.started += 1;
      if (startOk) current = { session_name: 'app', status: 'active' };
    },
    sendPrompt: async (name, text) => {
      if (sendError) throw Object.assign(new Error('boom'), { code: sendError });
      calls.sent.push([name, text]);
    },
    wait: async () => { calls.waits += 1; },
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

test('a started session gets its prompt only once its input box is on screen', async () => {
  const { deps, calls } = harness({ session: null });
  let looks = 0;
  deps.hasInputBox = async () => (looks += 1) >= 3;
  const { sendPrompt } = deps;
  deps.sendPrompt = async (...args) => {
    assert.equal(looks, 3);
    return sendPrompt(...args);
  };
  assert.equal((await createScheduler(deps).runNow(schedule({ start_if_stopped: true }))).result, 'sent');
  assert.equal(calls.sent.length, 1);
});

test('a failed look at a starting session is logged and tried again', async () => {
  const { deps, calls } = harness({ session: null });
  let looks = 0;
  deps.hasInputBox = async () => {
    looks += 1;
    if (looks === 1) throw Object.assign(new Error('Command failed: tmux secret text'), { code: 1, cmd: 'tmux secret text', stderr: "can't find pane: app\n" });
    return true;
  };
  assert.equal((await createScheduler(deps).runNow(schedule({ start_if_stopped: true }))).result, 'sent');
  assert.deepEqual(calls.logs[0], { event: 'schedule_start_check_failed', schedule_id: 'abcdefabcdef', name: 'Error', code: 1, detail: "can't find pane: app" });
});

test('a failed tmux command is recorded as such, and its arguments are never logged', async () => {
  const { deps, calls } = harness();
  deps.sendPrompt = async () => { throw Object.assign(new Error('Command failed: tmux send-keys run checks'), { code: 1, cmd: 'tmux send-keys run checks', stderr: 'no current target\n' }); };
  assert.deepEqual(await createScheduler(deps).runNow(schedule()), { result: 'failed', error_code: 'COMMAND_FAILED' });
  assert.equal(calls.logs[0].detail, 'no current target');
  assert.ok(!JSON.stringify(calls.logs).includes('run checks'));
});

test('an unexpected error is logged with its message', async () => {
  const { deps, calls } = harness();
  deps.readActivity = async () => { throw new TypeError('x is not a function'); };
  assert.deepEqual(await createScheduler(deps).runNow(schedule()), { result: 'failed', error_code: 'ERROR' });
  assert.deepEqual([calls.logs[0].name, calls.logs[0].detail], ['TypeError', 'x is not a function']);
});

test('runNow gives up when a started session never becomes ready', async () => {
  const { deps } = harness({ session: null, startOk: false });
  let t = 0;
  deps.now = () => new Date((t += 10000));
  assert.deepEqual(await createScheduler(deps).runNow(schedule({ start_if_stopped: true })), { result: 'skipped_not_ready', error_code: 'START_TIMEOUT' });
});

test('a scheduler with a missing dependency is refused at startup', () => {
  for (const name of ['resolveProject', 'getSession', 'readActivity', 'startSession']) {
    const { deps } = harness();
    delete deps[name];
    assert.throws(() => createScheduler(deps), new RegExp(name));
  }
});

test('runNow records failures with the error code', async () => {
  const { deps, calls } = harness({ sendError: 'ETIMEDOUT' });
  assert.deepEqual(await createScheduler(deps).runNow(schedule()), { result: 'failed', error_code: 'ETIMEDOUT' });
  assert.deepEqual(calls.logs.map((l) => [l.event, l.result ?? l.code]), [['schedule_run_error', 'ETIMEDOUT'], ['schedule_run', 'failed']]);
});

test('start plans the next due time for enabled schedules only', async () => {
  const { deps } = harness();
  deps.schedules.listSchedules = async () => [schedule(), schedule({ id: 'bbbbbbbbbbbb', enabled: false })];
  const s = createScheduler(deps);
  await s.start();
  assert.deepEqual([...s._dueAt().keys()], ['abcdefabcdef']);
  s.stop();
});

test('runNow never types into an input box holding an unsent draft', async () => {
  const { deps, calls } = harness({ draft: true });
  assert.deepEqual(await createScheduler(deps).runNow(schedule()), { result: 'skipped_busy', error_code: 'INPUT_DRAFT' });
  assert.equal(calls.sent.length, 0);
});

test('runNow with wait_minutes sends once a busy session becomes idle', async () => {
  const states = ['working', 'needs_input', 'idle'];
  const { deps, calls } = harness({ state: () => states.shift() });
  let t = 0;
  deps.now = () => new Date(t);
  deps.wait = async (ms) => { t += ms; calls.waits += 1; };
  assert.deepEqual(await createScheduler(deps).runNow(schedule({ wait_minutes: 5 })), { result: 'sent', error_code: null });
  assert.equal(calls.waits, 2);
  assert.deepEqual(calls.sent, [['app', 'run checks']]);
});

test('runNow with wait_minutes waits out a draft, then sends', async () => {
  const drafts = [true, false];
  const { deps, calls } = harness({ draft: () => drafts.shift() });
  let t = 0;
  deps.now = () => new Date(t);
  deps.wait = async (ms) => { t += ms; };
  assert.equal((await createScheduler(deps).runNow(schedule({ wait_minutes: 1 }))).result, 'sent');
  assert.equal(calls.sent.length, 1);
});

test('runNow with wait_minutes gives up at the deadline', async () => {
  const { deps, calls } = harness({ state: 'working' });
  let t = 0;
  deps.now = () => new Date(t);
  deps.wait = async (ms) => { t += ms; calls.waits += 1; };
  assert.deepEqual(await createScheduler(deps).runNow(schedule({ wait_minutes: 2 })), { result: 'skipped_busy', error_code: 'WAIT_TIMEOUT' });
  // Checks at 0, 30, 60, 90 and 120 seconds; the next would pass 2 minutes.
  assert.equal(calls.waits, 4);
  assert.equal(calls.sent.length, 0);
});

test('runNow stops waiting when the session goes away', async () => {
  const { deps } = harness({ state: 'working' });
  let t = 0;
  deps.now = () => new Date(t);
  deps.wait = async (ms) => { t += ms; };
  const getSession = deps.getSession;
  let n = 0;
  deps.getSession = async () => (n++ === 0 ? getSession() : null);
  assert.deepEqual(await createScheduler(deps).runNow(schedule({ wait_minutes: 10 })), { result: 'skipped_no_session', error_code: 'SESSION_GONE' });
});

test('a second run of a schedule that is still waiting is skipped', async () => {
  let release;
  const { deps } = harness({ state: 'working' });
  deps.wait = () => new Promise((resolve) => { release = resolve; });
  deps.now = () => new Date(0);
  const sched = createScheduler(deps);
  const first = sched.runNow(schedule({ wait_minutes: 10 }));
  await new Promise((r) => { setImmediate(r); });
  assert.deepEqual(await sched.runNow(schedule({ wait_minutes: 10 })), { result: 'skipped_busy', error_code: 'ALREADY_RUNNING' });
  sched.stop();
  release();
  assert.deepEqual(await first, { result: 'skipped_not_ready', error_code: 'STOPPED' });
});

test('runNow records a failure when the input box cannot be read', async () => {
  const { deps, calls } = harness();
  deps.hasDraft = async () => { throw Object.assign(new Error('gone'), { code: 'TMUX_FAILED' }); };
  assert.deepEqual(await createScheduler(deps).runNow(schedule()), { result: 'failed', error_code: 'TMUX_FAILED' });
  assert.equal(calls.sent.length, 0);
});

test('each run is reported with its result', async () => {
  const seen = [];
  for (const state of ['idle', 'working']) {
    const { deps } = harness({ state });
    deps.onRun = (key, result) => seen.push([key, result]);
    await createScheduler(deps).runNow(schedule());
  }
  assert.deepEqual(seen, [['app', 'sent'], ['app', 'skipped_busy']]);
});
