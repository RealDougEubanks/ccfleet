'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const express = require('express');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const { createEventFeed, isLocalRequest } = require('../lib/eventFeed');
const { ensureEndpoint } = require('../lib/hookEndpoint');
const { MAX_CLIENTS, createEventStream } = require('../lib/eventStream');
const { fakeLogger, tempDir, until } = require('./helpers');

const HOOK = path.join(__dirname, '..', 'bin', 'ccfleet-hook.js');
const saved = { ...process.env };
const SECRET = 'private words from the conversation';
const ALERT_ENV = { CCFLEET_ALERT_PROVIDER: 'ntfy', CCFLEET_ALERT_URL: 'https://ntfy.example/topic' };
let dir;
let stateDir;
let feed;
let logger;
let server;
let base;
let token;

before(async () => {
  dir = tempDir('feed');
  stateDir = path.join(dir, 'state');
  fs.mkdirSync(path.join(dir, 'git', 'app'), { recursive: true });
  Object.assign(process.env, { GIT_ROOT: path.join(dir, 'git'), CCFLEET_ROOTS: '', CCFLEET_STATE_DIR: stateDir });
  logger = fakeLogger();
  feed = createEventFeed({ logger, currentActivity: async () => null, env: {} });
  const app = express();
  app.use('/api/hooks/claude', feed.intake);
  app.use('/api/events', feed.api);
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await feed.stop();
  server.closeAllConnections();
  server.close();
  for (const k of ['GIT_ROOT', 'CCFLEET_ROOTS', 'CCFLEET_STATE_DIR']) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

const stop = () => ({ hook_event_name: 'Stop', session_id: 's1', cwd: path.join(dir, 'git', 'app') });

function send(body, headers = {}) {
  return fetch(`${base}/api/hooks/claude`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const list = async (query = '') => (await fetch(`${base}/api/events${query}`)).json();

test('hook events are refused until the feed has started', async () => {
  assert.equal((await send(stop())).status, 503);
  await feed.start(server.address().port);
  const endpoint = JSON.parse(fs.readFileSync(path.join(stateDir, 'hook-endpoint.json'), 'utf8'));
  assert.equal(fs.statSync(path.join(stateDir, 'hook-endpoint.json')).mode & 0o777, 0o600);
  assert.equal(endpoint.port, server.address().port);
  token = endpoint.token;
});

test('the token survives a restart and a damaged endpoint file is replaced', async () => {
  const file = path.join(stateDir, 'hook-endpoint.json');
  const original = fs.readFileSync(file, 'utf8');
  assert.equal(await ensureEndpoint(4000, logger), token);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).port, 4000);
  fs.writeFileSync(file, '{"port":');
  assert.match(await ensureEndpoint(4000, logger), /^[a-f0-9]{64}$/);
  fs.writeFileSync(file, original);
});

test('a valid hook event is recorded with its project', async () => {
  const res = await send(stop());
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { recorded: true });
  const { events } = await list();
  const { id, at, ...rest } = events[0];
  assert.ok(id > 0 && !Number.isNaN(Date.parse(at)));
  assert.deepEqual(rest, { type: 'turn_finished', source: 'hook', project: 'app', claude_session_id: 's1', reason: 'completed' });
});

test('events that are ignored or outside every project say so', async () => {
  assert.deepEqual(await (await send({ ...stop(), hook_event_name: 'Notification', notification_type: 'idle_prompt' })).json(), { recorded: false, reason: 'IGNORED' });
  assert.deepEqual(await (await send({ ...stop(), session_id: 'other', cwd: dir })).json(), { recorded: false, reason: 'UNKNOWN_PROJECT' });
});

test('bad requests get a client error and are logged by code only', async () => {
  const cases = [
    [stop(), { Authorization: 'Bearer nope' }, 401], [stop(), { Authorization: '' }, 401],
    [stop(), { 'Content-Type': 'text/plain' }, 415], ['{"broken', {}, 400], ['[]', {}, 400],
    [{ ...stop(), prompt: SECRET }, {}, 400], [{ ...stop(), cwd: 'x'.repeat(20000) }, {}, 413],
    [stop(), { 'X-Forwarded-For': '203.0.113.5' }, 403], [stop(), { 'CF-Connecting-IP': '203.0.113.5' }, 403],
  ];
  for (const [body, headers, status] of cases) assert.equal((await send(body, headers)).status, status, `${status} ${JSON.stringify(headers)}`);
  assert.equal(logger.logs.filter((l) => l.event === 'hook_rejected').length, cases.length + 1);
  assert.ok(!JSON.stringify(logger.logs).includes(SECRET));
  assert.ok(!JSON.stringify(logger.logs).includes(token));
});

test('only direct loopback requests count as local', () => {
  const req = (remoteAddress, headers = { host: 'localhost:3001' }) => ({ socket: { remoteAddress }, headers });
  for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.equal(isLocalRequest(req(ip)), true, ip);
  for (const ip of ['192.168.1.5', '::ffff:10.0.0.1', '1127.0.0.1', undefined]) assert.equal(isLocalRequest(req(ip)), false, String(ip));
  for (const host of ['fleet.example.com', 'localhost.example.com', undefined]) assert.equal(isLocalRequest(req('127.0.0.1', { host })), false, String(host));
});

test('the event list filters, pages and refuses bad filters', async () => {
  await feed.record('session_killed', 'app', { reason: 'user' });
  await feed.record('project_renamed', 'fresh', { previousProject: 'app' });
  assert.equal((await list('?type=session_killed,project_renamed')).events.length, 2);
  assert.equal((await list('?project=fresh')).events[0].previous_project, 'app');
  assert.equal((await list('?since=2999-01-01T00:00:00Z')).events.length, 0);
  assert.equal((await list('?since=2020-01-01T00:00:00%2B02:00')).events.length, 3);
  const first = await list('?limit=2');
  assert.equal(first.events.length, 2);
  assert.deepEqual((await list(`?limit=2&before=${first.next_cursor}`)).events.map((e) => e.type), ['turn_finished']);
  for (const q of ['limit=0', 'limit=201', 'limit=x', 'type=nope', 'type=', 'project=../x', 'since=yesterday', 'before=-1', 'bogus=1', 'project=a&project=b', `type=${'a'.repeat(500)}`]) {
    const res = await fetch(`${base}/api/events?${q}`);
    assert.equal(res.status, 400, q);
    assert.equal((await res.json()).code, 'INVALID_FILTER');
  }
});

test('an event that cannot be stored is logged and does not throw', async () => {
  assert.equal(await feed.record('schedule_run', 'app', { reason: 'Not A Code' }), false);
  assert.ok(logger.logs.some((l) => l.event === 'event_not_recorded' && l.code === 'EVENT_INVALID'));
});

// Opens a stream and collects its text.
function openStream(query = '', headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${base}/api/events/stream${query}`, { headers }, (res) => {
      const s = { res, text: '', close: () => req.destroy() };
      res.setEncoding('utf8');
      res.on('data', (d) => { s.text += d; });
      res.on('error', () => {});
      resolve(s);
    });
    req.on('error', reject);
  });
}

test('the stream sends new events that match its filter', async () => {
  const s = await openStream('?project=app&type=session_created');
  try {
    assert.match(s.res.headers['content-type'], /^text\/event-stream/);
    assert.match(s.res.headers['cache-control'], /no-store/);
    await feed.record('session_created', 'other', { reason: 'user' });
    await feed.record('session_killed', 'app', { reason: 'user' });
    await feed.record('session_created', 'app', { reason: 'user' });
    await until(() => s.text.includes('session_created'));
    const data = s.text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
    assert.deepEqual(data.map((e) => [e.project, e.type]), [['app', 'session_created']]);
    assert.ok(s.text.includes(`id: ${data[0].id}\n`));
  } finally {
    s.close();
  }
});

test('a reconnecting client gets what it missed, and a gap notice when that is too much', async () => {
  const [{ id }] = (await list('?limit=1')).events;
  await feed.record('session_killed', 'app', { reason: 'user' });
  const s = await openStream('', { 'Last-Event-ID': String(id) });
  await until(() => s.text.includes('session_killed'));
  assert.ok(!s.text.includes('event: gap'));
  s.close();
  for (let i = 0; i < 201; i += 1) await feed.record('session_reloaded', 'app', { reason: 'user' });
  const late = await openStream('', { 'Last-Event-ID': '1' });
  await until(() => late.text.includes('event: gap'));
  late.close();
  assert.equal((await fetch(`${base}/api/events/stream`, { headers: { 'Last-Event-ID': 'x' } })).status, 400);
  assert.equal((await fetch(`${base}/api/events/stream?since=1`)).status, 400);
});

test('open streams are capped and a closed one frees its place', async () => {
  const open = await Promise.all(Array.from({ length: MAX_CLIENTS }, () => openStream()));
  const refused = await fetch(`${base}/api/events/stream`);
  assert.equal(refused.status, 503);
  assert.equal((await refused.json()).code, 'STREAM_LIMIT');
  open.pop().close();
  const s = await until(async () => {
    const next = await openStream();
    if (next.res.statusCode === 200) return next;
    next.close();
    return null;
  });
  for (const o of [...open, s]) o.close();
});

test('the stream sends heartbeats and drops a client that stops reading', async () => {
  const handlers = {};
  const res = {
    writableLength: 0, written: [], destroyed: false,
    status() { return this; }, set() { return this; }, flushHeaders() {},
    on(name, fn) { handlers[name] = fn; }, write(t) { this.written.push(t); }, destroy() { this.destroyed = true; }, end() {},
  };
  const stream = createEventStream({ logger, heartbeatMs: 5 });
  stream.add(res, { matches: () => true });
  await until(() => res.written.includes(': ping\n\n'));
  res.writableLength = 1024 * 1024;
  stream.send({ id: 1 });
  assert.equal(res.destroyed, true);
  assert.equal(stream.size(), 0);
  stream.add(res, { matches: () => true });
  handlers.close();
  assert.equal(stream.size(), 0);
});

// ---- the hook script ----

function runHook(input, state = stateDir) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [HOOK, '--state-dir', state], { stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    child.stdin.on('error', () => {});
    child.on('close', (code) => resolve({ code, output, ms: Date.now() - started }));
    child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
}
const QUIET = { code: 0, output: '' };
const outcome = ({ code, output }) => ({ code, output });

test('the hook script reports an event and never forwards conversation text', async () => {
  const input = {
    ...stop(), session_id: 'from-script', transcript_path: '/t', prompt: SECRET, last_assistant_message: SECRET.repeat(5000),
    tool_name: 'Bash', tool_input: { command: SECRET }, background_tasks: [{ description: SECRET }],
  };
  assert.deepEqual(outcome(await runHook(input)), QUIET);
  const [event] = (await list('?limit=1')).events;
  assert.equal(event.claude_session_id, 'from-script');
  assert.equal(event.reason, 'background_running');
  // The hook's parent, here this test process, stands for Claude.
  assert.equal(feed.isFrom({ pane_pid: process.pid }, { pid: process.pid }), true);
  await feed.stop();
  assert.ok(!fs.readFileSync(path.join(stateDir, 'events.jsonl'), 'utf8').includes(SECRET));
});

test('the hook script sends the real path of a symlinked folder', async () => {
  const link = path.join(dir, 'link-to-app');
  fs.symlinkSync(path.join(dir, 'git', 'app'), link);
  assert.deepEqual(outcome(await runHook({ ...stop(), session_id: 'via-link', cwd: link })), QUIET);
  const [event] = (await list('?limit=1')).events;
  assert.equal(event.claude_session_id, 'via-link');
  assert.equal(event.project, 'app');
});

test('activity uses the hook state for the session that reported it', async () => {
  await runHook({ ...stop(), hook_event_name: 'UserPromptSubmit' });
  const session = { pane_pid: process.pid, last_activity_at: new Date().toISOString() };
  const working = feed.activity(session, 'nothing the parser knows');
  assert.equal(working.state, 'working');
  assert.equal(working.source, 'hook');
  assert.equal(feed.activity({ ...session, pane_pid: 2 }, 'nothing').source, 'pane');
});

test('the hook script stays quiet and exits 0 on bad input or without ccfleet', async () => {
  const internalAgent = { ...stop(), session_id: 'internal', hook_event_name: 'SubagentStop', agent_type: '' };
  for (const input of ['', 'not json', 'null', internalAgent]) assert.deepEqual(outcome(await runHook(input)), QUIET);
  assert.notEqual((await list('?limit=1')).events[0].claude_session_id, 'internal');
  assert.deepEqual(outcome(await runHook(stop(), path.join(dir, 'missing'))), QUIET);

  const down = path.join(dir, 'down');
  fs.mkdirSync(down);
  fs.writeFileSync(path.join(down, 'hook-endpoint.json'), JSON.stringify({ port: 1, token }));
  assert.deepEqual(outcome(await runHook(stop(), down)), QUIET);
});

test('the hook script gives up when ccfleet accepts but never answers', async () => {
  const silent = net.createServer(() => {});
  await new Promise((resolve) => { silent.listen(0, '127.0.0.1', resolve); });
  const hung = path.join(dir, 'hung');
  fs.mkdirSync(hung);
  fs.writeFileSync(path.join(hung, 'hook-endpoint.json'), JSON.stringify({ port: silent.address().port, token }));
  try {
    const r = await runHook(stop(), hung);
    assert.deepEqual(outcome(r), QUIET);
    assert.ok(r.ms < 5000, `${r.ms} ms`);
  } finally {
    silent.close();
  }
});

test('a bad alert setting turns alerts off and keeps the feed working', () => {
  const log = fakeLogger();
  createEventFeed({ logger: log, currentActivity: async () => null, env: { CCFLEET_ALERT_PROVIDER: 'ntfy', CCFLEET_ALERT_URL: 'http://x/secret-topic' } });
  const entry = log.logs.find((l) => l.code === 'ALERTS_INVALID');
  assert.ok(entry && !JSON.stringify(entry).includes('secret-topic'));
});

test('a hook event leads to an alert through the configured provider', async () => {
  const sent = [];
  const alertFeed = createEventFeed({
    logger: fakeLogger(), env: ALERT_ENV, alertDebounceMs: 5, currentActivity: async () => ({ state: 'needs_input' }),
    fetchImpl: async (url, options) => { sent.push(options.body); return new Response(null, { status: 200 }); },
  });
  await alertFeed.start(server.address().port);
  const app = express();
  app.use('/', alertFeed.intake);
  const s = await new Promise((resolve) => { const x = app.listen(0, '127.0.0.1', () => resolve(x)); });
  try {
    await fetch(`http://127.0.0.1:${s.address().port}/`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ ...stop(), hook_event_name: 'PermissionRequest', pid: 4242 }),
    });
    await until(() => sent.length);
    assert.deepEqual(sent, ['A Claude Code session needs input']);
  } finally {
    await alertFeed.stop();
    s.closeAllConnections();
    s.close();
  }
});
