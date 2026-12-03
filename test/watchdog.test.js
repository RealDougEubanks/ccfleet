'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MAX_CRASHES, createWatchdog } = require('../lib/watchdog');

function harness({ keys = ['app'], startError = null } = {}) {
  let t = 1000000;
  const running = new Set();
  const started = [];
  const logs = [];
  const logger = { info: (o) => logs.push(o), warn: (o) => logs.push(o), error: (o) => logs.push(o) };
  const w = createWatchdog({
    logger,
    now: () => t,
    keepRunningKeys: async () => keys,
    runningKeys: async () => new Set(running),
    startSession: async (key) => {
      if (startError) throw Object.assign(new Error('x'), { code: startError });
      started.push(key);
      running.add(key);
    },
  });
  return { w, running, started, logs, advance: (ms) => { t += ms; } };
}

test('a session never seen running is left alone', async () => {
  const h = harness();
  await h.w.check();
  h.advance(60000);
  await h.w.check();
  assert.deepEqual(h.started, []);
});

test('a stopped session is restarted after a delay', async () => {
  const h = harness();
  h.running.add('app');
  await h.w.check();
  h.running.delete('app');
  await h.w.check();
  assert.equal(h.w.status('app').status, 'restarting');
  assert.deepEqual(h.started, []);
  h.advance(10000);
  await h.w.check();
  assert.deepEqual(h.started, ['app']);
  assert.equal(h.w.status('app').restarts, 1);
  assert.equal(h.w.status('app').status, 'watching');
});

test('a session killed with ccfleet stays stopped until started again', async () => {
  const h = harness();
  h.running.add('app');
  await h.w.check();
  h.w.noteKilled('app');
  h.running.delete('app');
  h.advance(120000);
  await h.w.check();
  assert.deepEqual(h.started, []);
  assert.equal(h.w.status('app').status, 'stopped_by_user');
  h.w.noteStarted('app');
  h.running.add('app');
  await h.w.check();
  h.running.delete('app');
  await h.w.check();
  h.advance(10000);
  await h.w.check();
  assert.deepEqual(h.started, ['app']);
});

test('repeated crashes mark the project failed', async () => {
  const h = harness();
  h.running.add('app');
  await h.w.check();
  for (let i = 0; i < MAX_CRASHES + 1; i++) {
    h.running.delete('app');
    await h.w.check();
    h.advance(60000);
    await h.w.check();
  }
  assert.equal(h.w.status('app').status, 'failed');
  assert.equal(h.w.status('app').error, 'CRASH_LOOP');
  const count = h.started.length;
  h.running.delete('app');
  h.advance(120000);
  await h.w.check();
  assert.equal(h.started.length, count);
  assert.ok(h.logs.some((l) => l.event === 'watchdog_gave_up'));
});

test('a failed restart is retried later and its code recorded', async () => {
  const h = harness({ startError: 'SESSION_NAME_CONFLICT' });
  h.running.add('app');
  await h.w.check();
  h.running.delete('app');
  await h.w.check();
  h.advance(10000);
  await h.w.check();
  assert.equal(h.w.status('app').error, 'SESSION_NAME_CONFLICT');
});

test('projects that turn keep_running off are forgotten', async () => {
  const keys = ['app'];
  const h = harness({ keys });
  h.running.add('app');
  await h.w.check();
  keys.length = 0;
  await h.w.check();
  assert.equal(h.w.status('app'), null);
});
