'use strict';

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccfleet-am-'));
process.env.CCFLEET_STATE_DIR = dir;
const file = path.join(dir, 'agent-messages.json');
const messages = require('../lib/agentMessages');

beforeEach(() => fs.rmSync(file, { force: true }));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const HOUR = 60 * 60 * 1000;
const T0 = Date.parse('2026-01-01T00:00:00Z');
const put = (over = {}, now = T0) => messages.reserve({ project: 'b', sender: 'a', hop: 1, text: 'secret words', ...over }, now);

test('reserve records size and hash but never the text', async () => {
  const m = await put();
  assert.match(m.id, /^[a-f0-9]{32}$/);
  assert.equal(m.chars, 12);
  assert.ok(!fs.readFileSync(file, 'utf8').includes('secret'));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(await messages.getMessage(m.id), m);
  assert.equal(await messages.getMessage('0'.repeat(32)), null);
  assert.equal(await messages.getMessage('../x'), null);
});

test('hops grow along a chain and stop at the limit', async () => {
  assert.equal(await messages.nextHop('a', T0), 1);
  await put({ sender: 'a', project: 'b', hop: 1 });
  assert.equal(await messages.nextHop('b', T0), 2);
  await put({ sender: 'b', project: 'c', hop: 2 });
  assert.equal(await messages.nextHop('c', T0), 3);
  assert.throws(() => put({ sender: 'c', project: 'd', hop: 3 }), { code: 'HOP_LIMIT' });
  // A second, shorter chain does not lower the count.
  await put({ sender: 'a', project: 'c', hop: 1 });
  assert.equal(await messages.nextHop('c', T0), 3);
  assert.equal(await messages.nextHop('c', T0 + messages.CHAIN_MS), 1);
});

test('the sender limit counts one sender over all targets, for an hour', async () => {
  for (let i = 0; i < messages.LIMITS.sender; i += 1) await put({ project: `p${i}` });
  await assert.rejects(put({ project: 'z' }), { code: 'RATE_LIMITED', message: /from this sender/ });
  await put({ project: 'z', sender: 'other' });
  await put({ project: 'z' }, T0 + HOUR);
});

test('the target and host limits hold whatever the sender claims', async () => {
  for (let i = 0; i < messages.LIMITS.target; i += 1) await put({ sender: `s${i}` });
  await assert.rejects(put({ sender: 'new' }), { code: 'RATE_LIMITED', message: /to this project/ });
  for (let i = messages.LIMITS.target; i < messages.LIMITS.total; i += 1) await put({ sender: `s${i}`, project: `p${i}` });
  await assert.rejects(put({ sender: 'x', project: 'y' }), { code: 'RATE_LIMITED', message: /on this host/ });
});

test('concurrent sends cannot slip past a limit', async () => {
  const all = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => put({ sender: `s${i}` })));
  assert.equal(all.filter((r) => r.status === 'fulfilled').length, messages.LIMITS.target);
});

test('a rename keeps ids, limits and hops', async () => {
  const m = await put();
  await messages.moveProject('b', 'b2');
  await messages.moveProject('a', 'a2');
  assert.deepEqual(await messages.getMessage(m.id), { ...m, project: 'b2', sender: 'a2' });
  assert.equal(await messages.nextHop('b2', T0), 2);
});

test('messages are dropped after a week', async () => {
  const m = await put();
  await put({}, T0 + 8 * 24 * HOUR);
  assert.equal(await messages.getMessage(m.id), null);
});

test('a corrupt record refuses sends and is left alone', async () => {
  fs.writeFileSync(file, '{"version":1,"messages":[{}]}');
  await assert.rejects(put(), { code: 'AGENT_MESSAGES_FILE_INVALID' });
  assert.equal(fs.readFileSync(file, 'utf8'), '{"version":1,"messages":[{}]}');
});
