'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { MAX_PER_HOUR, createAlerts, parseAlertConfig } = require('../lib/alerts');
const { fakeLogger, until } = require('./helpers');

const URL_SECRET = 'topic-secret';
const ENV = { CCFLEET_ALERT_PROVIDER: 'ntfy', CCFLEET_ALERT_URL: `https://ntfy.example/${URL_SECRET}` };

test('alerts are off unless a provider is set', () => {
  assert.equal(parseAlertConfig({}), null);
  assert.equal(parseAlertConfig({ CCFLEET_ALERT_PROVIDER: '', CCFLEET_ALERT_URL: 'x' }), null);
});

test('defaults leave out the project and long turns', () => {
  assert.deepEqual(parseAlertConfig(ENV), { provider: 'ntfy', url: ENV.CCFLEET_ALERT_URL, token: null, longTurnMs: 0, includeProject: false });
  const c = parseAlertConfig({ ...ENV, CCFLEET_ALERT_LONG_TURN_MINUTES: '10', CCFLEET_ALERT_INCLUDE_PROJECT: 'true' });
  assert.equal(c.longTurnMs, 600000);
  assert.equal(c.includeProject, true);
});

test('bad settings are refused without quoting the URL or token', () => {
  const bad = [
    { CCFLEET_ALERT_PROVIDER: 'sms' },
    { CCFLEET_ALERT_URL: '' },
    { CCFLEET_ALERT_URL: `not a url ${URL_SECRET}` },
    { CCFLEET_ALERT_URL: `https://u:${URL_SECRET}@ntfy.example/t` },
    { CCFLEET_ALERT_URL: `http://ntfy.example/${URL_SECRET}` },
    { CCFLEET_ALERT_URL: `file:///${URL_SECRET}` },
    { CCFLEET_ALERT_URL: 'https://ntfy.example/' },
    { CCFLEET_ALERT_URL: `https://ntfy.example/${'a'.repeat(2048)}` },
    { CCFLEET_ALERT_TOKEN: `${URL_SECRET}\r\nX: y` },
    { CCFLEET_ALERT_LONG_TURN_MINUTES: '-1' },
    { CCFLEET_ALERT_LONG_TURN_MINUTES: '1441' },
    { CCFLEET_ALERT_INCLUDE_PROJECT: 'yes' },
  ];
  for (const fields of bad) {
    assert.throws(() => parseAlertConfig({ ...ENV, ...fields }), (err) => err.code === 'ALERTS_INVALID' && !err.message.includes(URL_SECRET), JSON.stringify(fields).slice(0, 80));
  }
  assert.ok(parseAlertConfig({ ...ENV, CCFLEET_ALERT_URL: 'http://127.0.0.1:8080/topic' }));
});

function harness({ env = {}, responses = [200], state = 'needs_input' } = {}) {
  const calls = [];
  const waits = [];
  const logger = fakeLogger();
  const h = { calls, waits, logger, state, t: 1e9 };
  h.alerts = createAlerts({
    config: parseAlertConfig({ ...ENV, ...env }),
    logger,
    now: () => h.t,
    debounceMs: 5,
    wait: async (ms) => { waits.push(ms); },
    currentState: async () => h.state,
    fetchImpl: async (url, options) => {
      calls.push({ url, ...options });
      const r = responses[Math.min(calls.length, responses.length) - 1];
      if (r instanceof Error) throw r;
      return new Response(null, { status: r });
    },
  });
  h.needsInput = (project = 'app', pid = 10) => h.alerts.handle({ type: 'needs_input', reason: 'permission', project, pid }, null);
  h.logged = (event) => logger.logs.filter((l) => l.event === event);
  return h;
}
const settle = () => new Promise((resolve) => { setTimeout(resolve, 40); });

test('the default message names no project', async () => {
  const h = harness({ env: { CCFLEET_ALERT_TOKEN: 'tok' } });
  h.needsInput('client-x');
  await until(() => h.logged('alert_sent').length);
  assert.equal(h.calls.length, 1);
  const [c] = h.calls;
  assert.equal(c.url, ENV.CCFLEET_ALERT_URL);
  assert.equal(c.body, 'A Claude Code session needs input');
  assert.equal(c.headers.Authorization, 'Bearer tok');
  assert.equal(c.redirect, 'manual');
  assert.ok(!JSON.stringify([c.headers, h.logger.logs]).includes('client-x'));
  assert.ok(!JSON.stringify(h.logger.logs).includes(URL_SECRET) && !JSON.stringify(h.logger.logs).includes('tok"'));
});

test('a webhook gets JSON, with the project only when asked for', async () => {
  for (const include of ['false', 'true']) {
    const h = harness({ env: { CCFLEET_ALERT_PROVIDER: 'webhook', CCFLEET_ALERT_INCLUDE_PROJECT: include } });
    h.needsInput('app');
    await until(() => h.logged('alert_sent').length);
    const body = JSON.parse(h.calls[0].body);
    assert.equal(body.event, 'needs_input');
    assert.equal(body.project, include === 'true' ? 'app' : undefined);
    assert.equal(body.message.includes('app'), include === 'true');
  }
});

test('repeats send one alert, and a prompt answered in time sends none', async () => {
  const h = harness();
  h.needsInput();
  h.needsInput();
  await settle();
  assert.equal(h.calls.length, 1);

  const answered = harness();
  answered.needsInput();
  answered.alerts.handle({ type: 'turn_finished', reason: 'completed', project: 'app', pid: 10 }, 1000);
  await settle();
  assert.equal(answered.calls.length, 0);
});

test('another Claude in the same project does not cancel an alert', async () => {
  const h = harness();
  h.needsInput('app', 10);
  h.alerts.handle({ type: 'turn_finished', reason: 'completed', project: 'app', pid: 11 }, 1000);
  await settle();
  assert.equal(h.calls.length, 1);
});

test('nothing is sent when the session has moved on or is not in tmux', async () => {
  for (const state of ['working', null]) {
    const h = harness({ state });
    h.needsInput();
    await settle();
    assert.equal(h.calls.length, 0);
  }
  const h = harness();
  h.needsInput('app', undefined);
  h.alerts.handle({ type: 'needs_input', project: 'app' }, null);
  await settle();
  assert.equal(h.calls.length, 1);
});

test('long turns alert only when enabled, long enough and not interrupted', async () => {
  const finish = (h, reason, ms) => h.alerts.handle({ type: 'turn_finished', reason, project: 'app', pid: 10 }, ms);
  const env = { CCFLEET_ALERT_LONG_TURN_MINUTES: '10' };
  const cases = [[{}, 'completed', 3600000, 0], [env, 'completed', 599999, 0], [env, 'interrupted', 3600000, 0], [env, 'completed', null, 0], [env, 'completed', 600000, 1]];
  for (const [e, reason, ms, count] of cases) {
    const h = harness({ env: e, state: 'idle' });
    finish(h, reason, ms);
    await settle();
    assert.equal(h.calls.length, count, `${reason} ${ms}`);
  }
});

test('server errors and timeouts are retried with backoff', async () => {
  const timeout = Object.assign(new Error('x'), { name: 'TimeoutError' });
  const h = harness({ responses: [503, timeout, 200] });
  h.needsInput();
  await until(() => h.logged('alert_sent').length);
  assert.deepEqual(h.waits, [2000, 8000]);
  assert.equal(h.logged('alert_sent')[0].attempts, 3);

  const down = harness({ responses: [new Error('ECONNREFUSED')] });
  down.needsInput();
  await until(() => down.logged('alert_failed').length);
  assert.equal(down.calls.length, 3);
  assert.equal(down.logged('alert_failed')[0].code, 'UNREACHABLE');
});

test('refusals and redirects are not retried or followed', async () => {
  for (const status of [403, 302]) {
    const h = harness({ responses: [status] });
    h.needsInput();
    await until(() => h.logged('alert_failed').length);
    assert.equal(h.calls.length, 1);
    assert.equal(h.logged('alert_failed')[0].status, status);
  }
});

test('a project waits a minute between alerts and all projects share an hourly limit', async () => {
  const h = harness();
  h.needsInput();
  await until(() => h.calls.length === 1);
  h.needsInput();
  await settle();
  assert.equal(h.calls.length, 1);
  h.alerts.stop();
  for (let i = 0; i < MAX_PER_HOUR; i += 1) h.needsInput(`p${i}`, 100 + i);
  await until(() => h.logged('alert_rate_limited').length);
  assert.equal(h.calls.length, MAX_PER_HOUR);
});

test('a failure while checking the session is logged, not thrown', async () => {
  const logger = fakeLogger();
  const alerts = createAlerts({
    config: parseAlertConfig(ENV), logger, debounceMs: 1, fetchImpl: async () => { throw new Error('must not be called'); },
    currentState: async () => { throw Object.assign(new Error('x'), { code: 'TMUX' }); },
  });
  alerts.handle({ type: 'needs_input', project: 'app', pid: 10 }, null);
  await until(() => logger.logs.some((l) => l.event === 'alert_error' && l.code === 'TMUX'));
});

test('a real HTTP server receives the ntfy request', async () => {
  const got = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => { got.push({ url: req.url, title: req.headers.title, body }); res.end('{}'); });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  try {
    const alerts = createAlerts({
      config: parseAlertConfig({ ...ENV, CCFLEET_ALERT_URL: `http://127.0.0.1:${server.address().port}/topic` }),
      logger: fakeLogger(), debounceMs: 1, currentState: async () => 'needs_input',
    });
    alerts.handle({ type: 'needs_input', project: 'app', pid: 10 }, null);
    await until(() => got.length);
    assert.deepEqual(got, [{ url: '/topic', title: 'ccfleet', body: 'A Claude Code session needs input' }]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
