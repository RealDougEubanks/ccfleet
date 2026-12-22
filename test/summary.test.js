'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { fakeLogger, tempDir, until } = require('./helpers');
const { WINDOW_MS, createSummary, summaryConfig } = require('../lib/summary');

const HOUR = 60 * 60 * 1000;
const SEVEN = new Date(2026, 11, 22, 7).getTime();

let state;
let logger;
beforeEach(() => {
  state = tempDir('summary');
  process.env.CCFLEET_STATE_DIR = state;
  logger = fakeLogger();
});
afterEach(() => {
  delete process.env.CCFLEET_STATE_DIR;
  fs.rmSync(state, { recursive: true, force: true });
});

const file = () => path.join(state, 'summary.json');
const event = (t, type, project, reason) => ({ at: new Date(t).toISOString(), type, project, claude_session_id: 's1', reason: reason ?? null });

function harness(over = {}) {
  const calls = { writes: [], since: [] };
  const clock = { t: SEVEN };
  const events = [
    event(SEVEN - 3 * HOUR, 'turn_started', 'app'), event(SEVEN - 2 * HOUR, 'turn_finished', 'app', 'completed'),
    event(SEVEN - HOUR, 'turn_started', 'work/site'), event(SEVEN - HOUR + 60000, 'turn_finished', 'work/site', 'server_error'),
    event(SEVEN - HOUR, 'schedule_run', 'cron-only', 'failed'), event(SEVEN - HOUR, 'schedule_run', 'fine', 'sent'),
  ];
  const deps = {
    config: { cron: '0 7 * * *' },
    history: async ({ since }) => { calls.since.push(since); return { events: [...events].reverse() }; },
    lights: async () => ({ lights: [{ key: 'app', color: 'off' }, { key: 'quiet', color: 'off' }, { key: 'nohook', color: 'green' }] }),
    recentTurns: async (key) => (['app', 'work/site', 'nohook'].includes(key) ? [{ asked: 'go', reply: `secret reply of ${key}` }] : []),
    write: async (input) => {
      calls.writes.push(input);
      return { headline: 'Good night.', projects: new Map([['app', { did: 'Fixed it.', needs: 'Merge it.' }]]) };
    },
    logger,
    now: () => clock.t,
    ...over,
  };
  return { summary: createSummary(deps), calls, clock };
}

test('combines ccfleet\'s facts with the written text and stores the result', async () => {
  const { summary, calls } = harness();
  await summary.request().done;
  const { summary: s, writing } = await summary.status();
  assert.equal(writing, false);
  assert.equal(Date.parse(s.to) - Date.parse(s.from), WINDOW_MS);
  assert.deepEqual(calls.since, [SEVEN - WINDOW_MS]);
  assert.equal(s.headline, 'Good night.');
  assert.deepEqual(s.projects.map((p) => [p.project, p.did, p.needs, p.working_ms, p.turns_finished, p.errors, p.schedules_failed]), [
    ['app', 'Fixed it.', 'Merge it.', HOUR, 1, 0, 0],
    ['work/site', null, null, 60000, 1, 1, 0],
    ['cron-only', null, null, 0, 0, 0, 1],
    ['nohook', null, null, 0, 0, 0, 0],
  ]);
  assert.deepEqual(calls.writes[0].projects.map((p) => [p.project, p.minutes_working, p.turns_stopped_on_an_error, p.still_working]), [['app', 60, 0, false], ['work/site', 1, 1, false], ['nohook', 0, 0, true]]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file(), 'utf8')), s);
  assert.equal(fs.statSync(file()).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(file(), 'utf8').includes('secret reply'));
  assert.ok(!JSON.stringify(logger.logs).includes('secret reply'));
  // A new process reads it back.
  assert.deepEqual((await harness().summary.status()).summary, s);
});

test('keeps the facts when claude fails', async () => {
  const { summary } = harness({ write: async () => { throw Object.assign(new Error('x'), { code: 'SUMMARY_TIMEOUT' }); } });
  await summary.request().done;
  const { summary: s } = await summary.status();
  assert.deepEqual([s.headline, s.error_code, s.projects.length], [null, 'SUMMARY_TIMEOUT', 4]);
  assert.ok(logger.logs.some((l) => l.event === 'summary_text_failed' && l.code === 'SUMMARY_TIMEOUT'));
});

test('claude is not called when nothing happened', async () => {
  const { summary, calls } = harness({ history: async () => ({ events: [] }), recentTurns: async () => [] });
  await summary.request().done;
  assert.equal(calls.writes.length, 0);
  assert.deepEqual((await summary.status()).summary.projects, []);
});

test('an unreadable conversation or history does not throw', async () => {
  let h = harness({ recentTurns: async () => { throw Object.assign(new Error('x'), { code: 'UNKNOWN_ROOT' }); } });
  await h.summary.request().done;
  assert.equal((await h.summary.status()).summary.projects.length, 3);
  h = harness({ history: async () => { throw new Error('disk'); } });
  await h.summary.request().done;
  assert.ok(logger.logs.some((l) => l.event === 'summary_failed'));
});

test('long input is cut, oldest turns first', async () => {
  const { summary, calls } = harness({ recentTurns: async (key) => Array.from({ length: 6 }, (_, i) => ({ asked: `${key}${i}`, reply: 'x'.repeat(20000) })) });
  await summary.request().done;
  assert.ok(JSON.stringify(calls.writes[0]).length < 130000);
  assert.equal(calls.writes[0].projects[0].turns.at(-1).asked, 'app5');
});

test('requests share a running summary, then have to wait a minute', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { summary, clock } = harness({ write: async () => { await gate; return { headline: 'x', projects: new Map() }; } });
  const first = summary.request();
  assert.equal(summary.request().done, first.done);
  assert.equal((await summary.status()).writing, true);
  release();
  await first.done;
  assert.throws(() => summary.request(), { code: 'SUMMARY_TOO_SOON' });
  clock.t += 61000;
  await summary.request().done;
});

test('writes at the scheduled time, once, and catches up within six hours', async () => {
  for (const [offset, expected] of [[0, 1], [5 * HOUR, 1], [6 * HOUR, 0], [-1, 0]]) {
    fs.rmSync(file(), { force: true });
    const { summary, calls, clock } = harness();
    clock.t = SEVEN + offset;
    await summary.start();
    assert.equal(calls.writes.length, expected, `offset ${offset}`);
    summary.stop();
    if (!expected) continue;
    const again = harness();
    again.clock.t = clock.t + 1000;
    await again.summary.start();
    assert.equal(again.calls.writes.length, 0);
    again.summary.stop();
  }
});

test('without a schedule nothing is written on its own', async () => {
  const { summary, calls } = harness({ config: { cron: null } });
  await summary.start();
  assert.equal(calls.writes.length, 0);
  assert.deepEqual(await summary.status(), { summary: null, writing: false, next_run_at: null });
});

test('a damaged summary file is ignored and replaced', async () => {
  fs.writeFileSync(file(), '{"version":1,"headline":"<b>"}');
  const { summary } = harness();
  assert.equal((await summary.status()).summary, null);
  await summary.request().done;
  await until(() => JSON.parse(fs.readFileSync(file(), 'utf8')).headline === 'Good night.');
});

test('settings are checked', () => {
  assert.deepEqual(summaryConfig({}), { cron: null, model: 'sonnet' });
  assert.deepEqual(summaryConfig({ CCFLEET_SUMMARY_CRON: ' 0 7 * * 1-5 ', CCFLEET_SUMMARY_MODEL: 'haiku' }), { cron: '0 7 * * 1-5', model: 'haiku' });
  for (const env of [{ CCFLEET_SUMMARY_CRON: '7am' }, { CCFLEET_SUMMARY_CRON: '0 0 30 2 *' }, { CCFLEET_SUMMARY_MODEL: 'a b' }, { CCFLEET_SUMMARY_MODEL: 'x'.repeat(65) }]) {
    assert.throws(() => summaryConfig(env), { code: 'SUMMARY_CONFIG_INVALID' });
  }
});
