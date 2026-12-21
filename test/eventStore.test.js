'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { FILE_NAME, createEventStore, storeConfig } = require('../lib/eventStore');
const { fakeLogger, tempDir } = require('./helpers');

const DAY = 24 * 60 * 60 * 1000;
let dir;
let file;
let saved;
let clock;
let stores;

beforeEach(() => {
  stores = [];
  saved = process.env.CCFLEET_STATE_DIR;
  dir = tempDir('events');
  process.env.CCFLEET_STATE_DIR = dir;
  file = path.join(dir, FILE_NAME);
  clock = Date.parse('2026-06-01T00:00:00Z');
});

afterEach(async () => {
  // Writes finish in the background; let them land before the folder changes.
  await Promise.all(stores.map((s) => s.flush()));
  if (saved === undefined) delete process.env.CCFLEET_STATE_DIR;
  else process.env.CCFLEET_STATE_DIR = saved;
  fs.rmSync(dir, { recursive: true, force: true });
});

function open(options = {}) {
  const logger = fakeLogger();
  const store = createEventStore({ logger, retentionMs: 30 * DAY, maxBytes: 1024 * 1024, now: () => clock, ...options });
  stores.push(store);
  return { logger, store };
}

const turn = (project = 'app', type = 'turn_started') => ({ type, project, source: 'hook', claude_session_id: 's1' });
const all = (store, filter = {}) => store.query({ limit: 200, ...filter });
const readLines = () => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);

test('events survive a restart and only the owner can read the file', async () => {
  const a = open().store;
  await a.append(turn());
  await a.append({ type: 'project_renamed', project: 'new', source: 'ccfleet', previous_project: 'old' });
  await a.flush();
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const { events } = await all(open().store);
  assert.deepEqual(events.map((e) => e.type), ['project_renamed', 'turn_started']);
  assert.equal(events[0].previous_project, 'old');
  assert.deepEqual(events[1], { id: clock, at: '2026-06-01T00:00:00.000Z', type: 'turn_started', source: 'hook', project: 'app', claude_session_id: 's1', reason: null });
});

test('ids keep rising within a millisecond and after the clock goes back', async () => {
  const { store } = open();
  const a = await store.append(turn());
  const b = await store.append(turn());
  clock -= 5000;
  const c = await store.append(turn());
  assert.ok(a.id < b.id && b.id < c.id);
});

test('damaged and half-written lines are skipped and the next event gets its own line', async () => {
  const first = open().store;
  await first.append(turn('one'));
  await first.flush();
  fs.appendFileSync(file, 'not json\n{"id":5}\n{"id":99999999999999,"at":"2026-06-0');
  const { store, logger } = open();
  clock += 1000;
  await store.append(turn('two'));
  await store.flush();
  assert.equal(logger.logs.find((l) => l.event === 'events_lines_skipped').skipped, 3);
  const { events } = await all(open().store);
  assert.deepEqual(events.map((e) => e.project), ['two', 'one']);
});

test('an unreadable history file starts empty and is logged', async () => {
  fs.mkdirSync(file);
  const { store, logger } = open();
  assert.deepEqual((await all(store)).events, []);
  await store.append(turn());
  await store.flush();
  assert.equal((await all(store)).events.length, 1);
  assert.deepEqual(logger.logs.map((l) => l.event), ['events_unreadable', 'events_write_failed']);
});

test('the file never passes its size cap and keeps the newest events', async () => {
  const maxBytes = 4000;
  const { store } = open({ maxBytes });
  for (let i = 0; i < 100; i += 1) {
    clock += 1;
    await store.append(turn(`p${i}`));
    await store.flush();
    assert.ok(fs.statSync(file).size <= maxBytes);
  }
  const { events } = await all(store);
  assert.equal(events[0].project, 'p99');
  assert.ok(events.length > 10 && events.length < 100);
  assert.equal(readLines().length, events.length);
  assert.deepEqual(fs.readdirSync(dir), [FILE_NAME]);
});

test('only the end of an oversized file is read', async () => {
  const { store } = open();
  for (let i = 0; i < 50; i += 1) await store.append(turn(`p${i}`));
  await store.flush();
  const { events } = await all(open({ maxBytes: 1000 }).store);
  assert.equal(events[0].project, 'p49');
  assert.ok(events.length < 10);
});

test('expired events are hidden at once and dropped from the file later', async () => {
  const { store } = open();
  await store.append(turn('old'));
  clock += 30 * DAY + 1000;
  assert.deepEqual((await all(store)).events, []);
  clock += DAY;
  await store.append(turn('new'));
  await store.flush();
  assert.equal(readLines().length, 1);
  assert.match(readLines()[0], /"new"/);
});

test('an invalid event is refused with a code', async () => {
  const { store } = open();
  await assert.rejects(store.append({ ...turn(), reason: 'Free text!' }), { code: 'EVENT_INVALID' });
  await assert.rejects(store.append({ ...turn(), prompt: 'x' }), { code: 'EVENT_INVALID' });
});

test('query filters by project, type and time and pages without gaps', async () => {
  const { store } = open();
  for (let i = 0; i < 10; i += 1) {
    clock += 1000;
    await store.append(turn(i % 2 ? 'odd' : 'even', i < 5 ? 'turn_started' : 'turn_finished'));
  }
  assert.equal((await all(store, { project: 'odd' })).events.length, 5);
  assert.equal((await all(store, { types: ['turn_finished'] })).events.length, 5);
  assert.equal((await all(store, { since: clock - 2000 })).events.length, 3);
  const ids = [];
  let before;
  let pages = 0;
  do {
    const page = await store.query({ limit: 4, before });
    ids.push(...page.events.map((e) => e.id));
    before = page.next_cursor ?? undefined;
    pages += 1;
  } while (before !== undefined);
  assert.equal(pages, 3);
  assert.equal(new Set(ids).size, 10);
  assert.deepEqual(ids, [...ids].sort((a, b) => b - a));
  assert.equal((await store.query({ limit: 10 })).next_cursor, null);
});

test('after returns missed events oldest first and says when some are left out', async () => {
  const { store } = open();
  const ids = [];
  for (let i = 0; i < 5; i += 1) ids.push((await store.append(turn(`p${i}`))).id);
  assert.deepEqual(store.after(ids[2], 10).events.map((e) => e.id), ids.slice(3));
  assert.deepEqual(store.after(ids[4], 10), { events: [], more: false });
  const cut = store.after(0, 2);
  assert.deepEqual(cut.events.map((e) => e.id), ids.slice(3));
  assert.equal(cut.more, true);
});

test('storeConfig has defaults and refuses bad limits', () => {
  assert.deepEqual(storeConfig({}), { retentionMs: 30 * DAY, maxBytes: 5 * 1024 * 1024 });
  assert.equal(storeConfig({ CCFLEET_EVENTS_RETENTION_DAYS: '7' }).retentionMs, 7 * DAY);
  for (const v of ['0', '366', '1.5', 'x', '-1']) assert.throws(() => storeConfig({ CCFLEET_EVENTS_RETENTION_DAYS: v }), { code: 'EVENTS_CONFIG_INVALID' });
  assert.throws(() => storeConfig({ CCFLEET_EVENTS_MAX_MB: '101' }), { code: 'EVENTS_CONFIG_INVALID' });
});

test('events that arrive during a rewrite are saved once', async () => {
  const { store } = open({ maxBytes: 2000 });
  for (let i = 0; i < 60; i += 1) await store.append(turn(`p${i}`));
  await store.flush();
  const ids = readLines().map((l) => JSON.parse(l).id);
  assert.equal(new Set(ids).size, ids.length);
  const { store: reopened, logger } = open({ maxBytes: 2000 });
  assert.equal((await all(reopened)).events[0].project, 'p59');
  assert.deepEqual(logger.logs, []);
});
