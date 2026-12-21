'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createWaitWatcher } = require('../lib/waitWatcher');
const { fakeLogger, until } = require('./helpers');

const waiting = (pid) => ({ type: 'needs_input', pid, project: 'app' });

function setup(read) {
  const answered = [];
  const logger = fakeLogger();
  const w = createWaitWatcher({ currentActivity: read, onAnswered: async (e) => { answered.push(e.pid); }, logger, intervalMs: 5 });
  return { answered, logger, w };
}
const settle = () => new Promise((resolve) => { setTimeout(resolve, 40); });

test('reports once when a waiting session goes back to work', async () => {
  let state = 'needs_input';
  const { answered, w } = setup(async () => ({ state }));
  w.handle(waiting(5));
  w.handle(waiting(5));
  await settle();
  assert.deepEqual(answered, []);
  state = 'working';
  await until(() => answered.length);
  await settle();
  assert.deepEqual(answered, [5]);
  assert.equal(w.size(), 0);
});

test('an event that ends the wait stops the checks without a report', async () => {
  let checks = 0;
  const { answered, w } = setup(async () => { checks += 1; return { state: 'needs_input' }; });
  w.handle(waiting(5));
  w.handle({ type: 'turn_finished', pid: 5 });
  await settle();
  assert.equal(checks, 0);
  assert.deepEqual(answered, []);
});

test('a session outside tmux or one that exited is dropped quietly', async () => {
  for (const activity of [null, { state: 'exited' }]) {
    const { answered, w } = setup(async () => activity);
    w.handle(waiting(5));
    await until(() => w.size() === 0);
    assert.deepEqual(answered, []);
  }
});

test('a failed check is logged and tried again, and stop() ends it', async () => {
  const { logger, w } = setup(async () => { throw Object.assign(new Error('x'), { code: 'TMUX' }); });
  w.handle(waiting(5));
  await until(() => logger.logs.filter((l) => l.event === 'wait_check_failed').length > 1);
  assert.equal(w.size(), 1);
  w.stop();
  assert.equal(w.size(), 0);
});
