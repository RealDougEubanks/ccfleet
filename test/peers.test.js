'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPeers, fetchPeer, parsePeersConfig } = require('../lib/peers');

test('parsePeersConfig reads keys, URLs and per-peer headers', () => {
  const peers = parsePeersConfig('studio=https://studio.example.com/, linux=http://100.64.0.7:3001',
    '{"studio":{"CF-Access-Client-Id":"id","CF-Access-Client-Secret":"s"}}');
  assert.deepEqual(peers, [
    { key: 'studio', url: 'https://studio.example.com', headers: { 'CF-Access-Client-Id': 'id', 'CF-Access-Client-Secret': 's' } },
    { key: 'linux', url: 'http://100.64.0.7:3001', headers: {} },
  ]);
  assert.deepEqual(parsePeersConfig('', ''), []);
});

test('parsePeersConfig rejects bad configuration', () => {
  const bad = [
    ['Studio=https://x'], ['=https://x'], ['a=ftp://x'], ['a=https://u:p@x'], ['a=not a url'], ['a=https://x,a=https://y'],
    ['a=https://x', 'not json'], ['a=https://x', '[1]'], ['a=https://x', '{"a":{"Bad Name":"v"}}'], ['a=https://x', '{"a":{"X":"a\\r\\nB: c"}}'],
  ];
  for (const [peersRaw, headers] of bad) assert.throws(() => parsePeersConfig(peersRaw, headers), { code: 'PEERS_INVALID' }, peersRaw + (headers || ''));
});

const peer = { key: 'p', url: 'https://p', headers: { 'X-Key': 'k' } };
const respond = (body, init = {}) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200, ...init });

test('fetchPeer returns cleaned sessions from a ccfleet peer', async () => {
  let seen;
  const r = await fetchPeer(peer, async (url, opts) => {
    seen = [url, opts];
    return new Response(JSON.stringify({
      sessions: [{ session_name: 'app', project_name: 'app\u202e', root: 'default', started_at: '2026-01-01T00:00:00Z', activity: { state: 'needs_input', detail: 'Do you want\u0007 to proceed?' }, extra: 1 }],
      other_sessions: [{ session_name: 'manual', activity: { state: 'bogus' }, started_at: 'nope' }],
    }));
  });
  assert.equal(seen[0], 'https://p/api/sessions');
  assert.equal(seen[1].headers['X-Key'], 'k');
  assert.equal(r.ok, true);
  assert.deepEqual(r.sessions[0], {
    session_name: 'app', project_name: 'app', root: 'default', started_at: '2026-01-01T00:00:00Z', last_activity_at: null,
    activity: { state: 'needs_input', detail: 'Do you want to proceed?' }, managed: true,
  });
  assert.equal(r.sessions[1].activity.state, 'unknown');
  assert.equal(r.sessions[1].started_at, null);
  assert.equal(r.sessions[1].managed, false);
});

test('fetchPeer reports failures by code', async () => {
  assert.equal((await fetchPeer(peer, respond('', { status: 302, headers: { Location: 'https://login' } }))).error, 'AUTH_REDIRECT');
  assert.equal((await fetchPeer(peer, respond({ error: 'x' }, { status: 401 }))).error, 'AUTH');
  assert.equal((await fetchPeer(peer, respond({}, { status: 500 }))).error, 'HTTP_ERROR');
  assert.equal((await fetchPeer(peer, respond('<html>'))).error, 'BAD_RESPONSE');
  assert.equal((await fetchPeer(peer, respond({ sessions: 'no' }))).error, 'BAD_RESPONSE');
  assert.equal((await fetchPeer(peer, async () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); })).error, 'TIMEOUT');
  assert.equal((await fetchPeer(peer, async () => { throw new Error('down'); })).error, 'UNREACHABLE');
});

test('createPeers caches results and shares concurrent requests', async () => {
  let calls = 0;
  const p = createPeers(() => [peer], { fetchImpl: async () => { calls += 1; return new Response('{"sessions":[]}'); } });
  const [a, b] = await Promise.all([p.list(), p.list()]);
  await p.list();
  assert.equal(calls, 1);
  assert.equal(a[0].ok, true);
  assert.deepEqual(a, b);
});
