'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { awards, buildDay } = require('../lib/dayTimeline');

const MIN = 60 * 1000;
const from = Date.parse('2026-06-01T00:00:00.000Z');
const ev = (min, type, extra = {}) => ({ at: new Date(from + min * MIN).toISOString(), type, project: 'app', claude_session_id: 's1', reason: null, ...extra });
const day = (events, { now = 600, live = [] } = {}) => buildDay(events, { from, now: from + now * MIN, live: new Map(live) });
const segs = (row) => row.segments.map((s) => [s.state, (Date.parse(s.from) - from) / MIN, (Date.parse(s.to) - from) / MIN]);

test('a turn with a question splits into working, waiting and working', () => {
  const { rows } = day([ev(10, 'turn_started'), ev(20, 'needs_input'), ev(26, 'needs_input'), ev(35, 'input_received'), ev(50, 'turn_finished')]);
  assert.deepEqual(segs(rows[0]), [['working', 10, 20], ['working', 35, 50], ['waiting', 20, 35]]);
  assert.equal(rows[0].working_ms, 25 * MIN);
  assert.equal(rows[0].waiting_ms, 15 * MIN);
  assert.equal(rows[0].longest_turn_ms, 40 * MIN);
  assert.equal(rows[0].turns_finished, 1);
});

test('an open turn runs to now while the session is live', () => {
  const events = [ev(10, 'turn_started'), ev(30, 'subagent_started')];
  assert.deepEqual(segs(day(events, { live: [['app', 'working']] }).rows[0]), [['working', 10, 600]]);
});

test('an open turn whose finish was missed ends at the last event', () => {
  const events = [ev(10, 'turn_started'), ev(30, 'subagent_started')];
  assert.deepEqual(segs(day(events, { live: [['app', null]] }).rows[0]), [['working', 10, 30]]);
});

test('killing a session ends its turn, and a late answer does not open one', () => {
  const { rows } = day([ev(10, 'turn_started'), ev(20, 'session_killed', { claude_session_id: null }), ev(25, 'input_received')], { live: [['app', 'working']] });
  assert.deepEqual(segs(rows[0]), [['working', 10, 20]]);
  assert.equal(rows[0].turns_finished, 0);
});

test('two conversations in one project are joined, not added twice', () => {
  const other = { claude_session_id: 's2' };
  const { rows } = day([ev(10, 'turn_started'), ev(20, 'turn_started', other), ev(30, 'turn_finished'), ev(40, 'turn_finished', other)]);
  assert.deepEqual(segs(rows[0]), [['working', 10, 40]]);
  assert.equal(rows[0].turns_finished, 2);
});

test('schedule runs are counted by result and give no row', () => {
  const { rows, schedules } = day([ev(1, 'schedule_run', { reason: 'sent' }), ev(2, 'schedule_run', { reason: 'failed' }), ev(3, 'schedule_run', { reason: 'skipped_busy' })]);
  assert.deepEqual(rows, []);
  assert.deepEqual(schedules, { ran: 1, failed: 1, skipped: 1 });
});

test('awards name the leader and leave out empty categories', () => {
  const b = { project: 'b' };
  const { rows } = day([
    ev(0, 'turn_started'), ev(5, 'turn_finished'), ev(6, 'turn_started'), ev(9, 'turn_finished'),
    ev(10, 'turn_started', b), ev(90, 'turn_finished', b),
  ]);
  assert.deepEqual(awards(rows), [
    { id: 'longest_turn', project: 'b', value: 80 * MIN },
    { id: 'most_turns', project: 'app', value: 2 },
  ]);
  assert.deepEqual(awards([]), []);
});
