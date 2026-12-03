'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const tmux = require('../lib/tmux');

const { classify } = tmux;

test('classify returns active for claude or node', () => {
  assert.equal(classify('claude'), 'active');
  assert.equal(classify('node'), 'active');
});

test('classify returns idle for known shells', () => {
  assert.equal(classify('zsh'), 'idle');
  assert.equal(classify('bash'), 'idle');
  assert.equal(classify('-zsh'), 'idle');
});

test('classify returns unknown for empty or unfamiliar', () => {
  assert.equal(classify(''), 'unknown');
  assert.equal(classify(undefined), 'unknown');
  assert.equal(classify('vim'), 'unknown');
});

test('capturePane refuses invalid session names before running tmux', async () => {
  for (const bad of ['', 'a b', 'x;rm -rf /', '../x', 'a.b', 'x'.repeat(200)]) {
    await assert.rejects(tmux.capturePane(bad), { code: 'INVALID_SESSION' }, JSON.stringify(bad));
  }
});
