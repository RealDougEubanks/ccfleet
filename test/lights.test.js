'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { countLights, lightFor } = require('../lib/lights');

const pr = (number, state, checks = {}) => ({
  number, url: `https://github.com/o/r/pull/${number}`, status: { number, state, checks: { passed: 0, failed: 0, pending: 0, skipped: 0, ...checks } },
});
const look = (activity, prs) => { const l = lightFor(activity, prs); return [l.color, l.label, l.pull_request && l.pull_request.number]; };

test('a session waiting for the user is red and says why', () => {
  assert.deepEqual(look({ state: 'needs_input', reason: 'question' }), ['red', 'Has a question', null]);
  assert.deepEqual(look({ state: 'needs_input', reason: null }), ['red', 'Needs an answer', null]);
  assert.deepEqual(look({ state: 'needs_input', reason: 'toString' }), ['red', 'Needs an answer', null]);
});

test('red and green win over a pull request', () => {
  const failing = [pr(1, 'open', { failed: 1 })];
  assert.equal(lightFor({ state: 'needs_input' }, failing).color, 'red');
  assert.equal(lightFor({ state: 'working' }, failing).color, 'green');
});

test('an idle session is yellow for an open pull request that is failing or ready', () => {
  const idle = { state: 'idle' };
  assert.deepEqual(look(idle, [pr(2, 'open', { passed: 3 })]), ['yellow', 'PR ready', 2]);
  assert.deepEqual(look(idle, [pr(2, 'open')]), ['yellow', 'PR open', 2]);
  assert.deepEqual(look(idle, [pr(2, 'open', { passed: 3 }), pr(1, 'open', { failed: 1, pending: 1 })]), ['yellow', 'Checks failed', 1]);
});

test('drafts, settled or unread pull requests and running checks leave the light off', () => {
  const quiet = [pr(1, 'draft', { passed: 1 }), pr(2, 'merged', { failed: 1 }), pr(3, 'closed'), pr(4, 'open', { pending: 1 }), { number: 5, url: 'x', status: null }];
  assert.deepEqual(look({ state: 'idle' }, quiet), ['off', 'Idle', null]);
});

test('an exited or unreadable session is worth a look', () => {
  assert.equal(lightFor({ state: 'exited' }).color, 'yellow');
  assert.equal(lightFor({ state: 'unknown' }).color, 'yellow');
});

test('countLights counts every color, zero included', () => {
  assert.deepEqual(countLights([{ color: 'red' }, { color: 'red' }, { color: 'off' }]), { red: 2, yellow: 0, green: 0, off: 1 });
});
