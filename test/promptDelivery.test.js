'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDelivery } = require('../lib/promptDelivery');

function harness({ state = 'idle', draft = false, sendError = null, settleMs = 0 } = {}) {
  const typed = [];
  const h = { state, draft, typed };
  h.deliver = createDelivery({
    settleMs,
    readActivity: async () => ({ state: h.state }),
    hasDraft: async () => h.draft,
    sendPrompt: async (name, text) => {
      if (sendError) throw sendError;
      typed.push([name, text]);
    },
  }).deliver;
  return h;
}
const session = { session_name: 'app', status: 'active' };

test('deliver types into an idle session with an empty input box', async () => {
  const h = harness();
  assert.deepEqual(await h.deliver(session, () => 'hi'), { sent: true, state: 'idle', draft: false });
  assert.deepEqual(h.typed, [['app', 'hi']]);
});

test('deliver never types, or composes, for a busy session or a draft', async () => {
  for (const opts of [{ state: 'working' }, { state: 'needs_input' }, { state: 'unknown' }, { draft: true }]) {
    const h = harness(opts);
    const r = await h.deliver(session, () => assert.fail('composed'));
    assert.equal(r.sent, false);
    assert.equal(r.draft, Boolean(opts.draft));
    assert.equal(h.typed.length, 0);
  }
  const h = harness();
  assert.equal((await h.deliver({ session_name: 'app', status: 'idle' }, () => 'hi')).state, 'exited');
});

test('deliver types nothing when compose refuses, and passes tmux errors on', async () => {
  const h = harness();
  await assert.rejects(h.deliver(session, () => { throw Object.assign(new Error('no'), { code: 'NO' }); }), { code: 'NO' });
  assert.equal(h.typed.length, 0);
  await assert.rejects(harness({ sendError: Object.assign(new Error('x'), { code: 'ETIMEDOUT' }) }).deliver(session, () => 'hi'), { code: 'ETIMEDOUT' });
});

test('two prompts to one session go one at a time, and the second sees the first at work', async () => {
  const h = harness({ settleMs: 20 });
  const first = h.deliver(session, () => 'one');
  const second = h.deliver(session, () => 'two');
  const other = h.deliver({ ...session, session_name: 'other' }, () => 'three');
  assert.equal((await first).sent, true);
  assert.equal((await other).sent, true);
  // The screen catches up while the session settles.
  h.state = 'working';
  assert.equal((await second).sent, false);
  assert.deepEqual(h.typed.map((t) => t[1]).sort(), ['one', 'three']);
});
