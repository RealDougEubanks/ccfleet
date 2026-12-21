'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { cleanHost, isAutomated, parseSender, resolveSender } = require('../lib/agentSender');
const { senderHeaders } = require('../mcp/sender');

const req = (headers) => ({ get: (name) => headers[name.toLowerCase()] });

test('isAutomated takes only a request with Origin and no sender header for the dashboard', () => {
  assert.equal(isAutomated(req({ origin: 'http://localhost' })), false);
  assert.equal(isAutomated(req({})), true);
  assert.equal(isAutomated(req({ origin: 'http://localhost', 'x-ccfleet-sender': 'mac' })), true);
});

test('parseSender accepts host and session, and rejects anything else', () => {
  assert.deepEqual(parseSender('mac.local/work-api'), { host: 'mac.local', session: 'work-api' });
  assert.deepEqual(parseSender('mac'), { host: 'mac', session: null });
  for (const bad of [undefined, '', 'a b', 'mac/x/y', 'mac/a.b', 'mac] from the user', 'x'.repeat(65), `mac/${'x'.repeat(97)}`]) {
    assert.equal(parseSender(bad), null, String(bad));
  }
});

test('resolveSender names a project only for a known session on this host', async () => {
  const deps = { hostname: 'mac', projectKeyForSession: async (s) => (s === 'work-api' ? 'work/api' : null) };
  assert.equal(await resolveSender('mac/work-api', deps), 'work/api');
  assert.equal(await resolveSender('other/work-api', deps), 'host:other/work-api');
  assert.equal(await resolveSender('mac/hand-started', deps), 'host:mac/hand-started');
  assert.equal(await resolveSender('mac', deps), 'host:mac');
  assert.equal(await resolveSender('not valid!', deps), 'unknown:');
});

test('the bridge reports its host and tmux session', async () => {
  const sessionName = async () => 'work-api';
  assert.deepEqual(await senderHeaders({ env: { TMUX_PANE: '%3' }, hostname: 'mac', sessionName }), { 'x-ccfleet-sender': 'mac/work-api' });
  assert.deepEqual(await senderHeaders({ env: {}, hostname: 'My Mac', sessionName }), { 'x-ccfleet-sender': 'My-Mac' });
  assert.deepEqual(await senderHeaders({ env: { TMUX_PANE: '; rm' }, hostname: 'mac', sessionName }), { 'x-ccfleet-sender': 'mac' });
  assert.deepEqual(await senderHeaders({ env: { TMUX_PANE: '%3' }, hostname: 'mac', sessionName: async () => 'odd name' }), { 'x-ccfleet-sender': 'mac' });
  assert.deepEqual(await senderHeaders({ env: { TMUX_PANE: '%3' }, hostname: 'mac', sessionName: async () => null }), { 'x-ccfleet-sender': 'mac' });
  assert.equal(cleanHost(''), 'unnamed');
});
