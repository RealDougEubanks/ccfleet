'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSessionStatus, mergeActivity } = require('../lib/sessionStatus');

const T0 = 1000000000;
const MIN = 60 * 1000;

function tracker(parents = {}) {
  let t = T0;
  const status = createSessionStatus({ now: () => t, parentPid: async (pid) => parents[pid] ?? null });
  return { status, advance: (ms) => { t += ms; }, state: (pid) => (status.forPane(pid) || {}).state };
}

const pane = (state, extra = {}) => ({ state, detail: `${state} detail`, done_at: null, plan: null, ...extra });
const hook = (state, reason = null) => ({ state, reason, since: T0 });

test('events move a process between working, needs input and idle', () => {
  const h = tracker();
  const steps = [
    ['session_started', 'startup', 'idle'], ['turn_started', null, 'working'], ['needs_input', 'permission', 'needs_input'],
    ['turn_finished', 'completed', 'idle'], ['subagent_stopped', null, 'idle'],
  ];
  for (const [type, reason, expected] of steps) {
    h.advance(1000);
    h.status.apply({ type, reason, pid: 10 });
    assert.equal(h.state(10), expected, type);
  }
  h.status.apply({ type: 'session_ended', reason: 'other', pid: 10 });
  assert.equal(h.status.forPane(10), null);
});

test('compaction in the middle of a turn does not end it', () => {
  const h = tracker();
  h.status.apply({ type: 'turn_started', reason: null, pid: 10 });
  h.status.apply({ type: 'session_started', reason: 'compact', pid: 10 });
  assert.equal(h.state(10), 'working');
});

test('an event overtaken by a later one does not change the state', () => {
  const h = tracker();
  h.advance(1000);
  h.status.apply({ type: 'turn_finished', reason: 'completed', pid: 10, sentAt: T0 + 900 });
  h.status.apply({ type: 'turn_started', reason: null, pid: 10, sentAt: T0 + 100 });
  assert.equal(h.state(10), 'idle');
  // A start time that cannot be right is not used.
  h.status.apply({ type: 'turn_started', reason: null, pid: 10, sentAt: 5 });
  assert.equal(h.state(10), 'working');
});

test('the turn length covers time spent waiting for the user', () => {
  const h = tracker();
  assert.equal(h.status.apply({ type: 'turn_started', reason: null, pid: 10 }), null);
  h.advance(5 * MIN);
  h.status.apply({ type: 'needs_input', reason: 'permission', pid: 10 });
  h.advance(5 * MIN);
  assert.equal(h.status.apply({ type: 'turn_finished', reason: 'completed', pid: 10 }), 10 * MIN);
  assert.equal(h.status.apply({ type: 'turn_finished', reason: 'completed', pid: 10 }), null);
});

test('a pane matches Claude itself or a shell that started it, and nothing else', async () => {
  const h = tracker({ 20: 5, 30: 7 });
  h.status.apply({ type: 'turn_started', reason: null, pid: 20 });
  h.status.apply({ type: 'turn_finished', reason: 'completed', pid: 30 });
  await new Promise(setImmediate);
  assert.equal(h.status.forPane(20).pid, 20);
  assert.equal(h.status.forPane(5).pid, 20);
  assert.equal(h.status.forPane(7).state, 'idle');
  assert.equal(h.status.forPane(99), null);
  assert.equal(h.status.forPane(null), null);
  assert.equal(h.status.apply({ type: 'turn_started', reason: null }), null);
});

test('processes are bounded; the longest quiet one is forgotten', () => {
  const h = tracker();
  for (let pid = 10; pid < 511; pid += 1) h.status.apply({ type: 'turn_started', reason: null, pid });
  assert.equal(h.status.forPane(10), null);
  assert.equal(h.state(510), 'working');
});

test('without hook events the pane decides and every pane field is kept', () => {
  const p = pane('working', { plan: { five_hour_pct: 5 } });
  assert.deepEqual(mergeActivity(p, null), { ...p, source: 'pane', since: null, reason: null });
});

test('a current hook state is used and names its source', () => {
  const out = mergeActivity(pane('idle', { done_at: '5:21 PM' }), hook('needs_input', 'question'), { lastActivityAt: T0, now: () => T0 + 1000 });
  assert.deepEqual(out, { state: 'needs_input', detail: null, done_at: '5:21 PM', plan: null, source: 'hook', since: new Date(T0).toISOString(), reason: 'question' });
  assert.equal(mergeActivity(pane('working'), hook('working'), { now: () => T0 }).detail, 'working detail');
});

// [hook state, pane state, seconds since the event, seconds from the event to the last pane output, state, source]
const CASES = [
  ['working', 'idle', 10, 10, 'working', 'hook', 'a footer cut off by a narrow pane'],
  ['working', 'idle', 3600, 3599, 'working', 'hook', 'a long turn still drawing'],
  ['working', 'idle', 120, 60, 'idle', 'pane', 'a missed finish'],
  ['working', 'idle', 20, -500, 'working', 'hook', 'a turn that just began'],
  ['working', 'idle', 300, null, 'working', 'hook', 'no activity time, recent'],
  ['working', 'idle', 700, null, 'idle', 'pane', 'no activity time, old'],
  ['working', 'working', 13 * 3600, 13 * 3600, 'working', 'pane', 'a state past its limit'],
  ['working', 'needs_input', 5, 5, 'needs_input', 'pane', 'a dialog no event reported'],
  ['needs_input', 'working', 1, 1, 'needs_input', 'hook', 'the dialog is about to be drawn'],
  ['needs_input', 'working', 5, 5, 'working', 'pane', 'the dialog was answered'],
  ['needs_input', 'idle', 600, 20, 'needs_input', 'hook', 'a dialog the pane parser does not know'],
  ['needs_input', 'idle', 600, 90, 'idle', 'pane', 'a missed answer and finish'],
  ['idle', 'needs_input', 600, 600, 'needs_input', 'pane', 'a startup dialog or menu'],
  ['idle', 'working', 600, 2, 'idle', 'hook', 'old text on screen'],
  ['idle', 'working', 600, 599, 'working', 'pane', 'a missed turn start'],
];
for (const [h, p, age, output, state, source, why] of CASES) {
  test(`hook ${h} with pane ${p} gives ${state}: ${why}`, () => {
    const out = mergeActivity(pane(p), hook(h), { now: () => T0 + age * 1000, lastActivityAt: output === null ? null : T0 + output * 1000 });
    assert.equal(out.state, state);
    assert.equal(out.source, source);
  });
}
