'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { nextRun, parseCron, previousRun } = require('../lib/cron');

const at = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi);

test('nextRun finds the next matching minute after the given time', () => {
  assert.deepEqual(nextRun('0 9 * * *', at(2026, 12, 3, 8, 59)), at(2026, 12, 3, 9, 0));
  assert.deepEqual(nextRun('0 9 * * *', at(2026, 12, 3, 9, 0)), at(2026, 12, 4, 9, 0));
  assert.deepEqual(nextRun('*/15 * * * *', at(2026, 12, 3, 10, 7)), at(2026, 12, 3, 10, 15));
  assert.deepEqual(nextRun('30 8-10/2 * * *', at(2026, 12, 3, 9, 0)), at(2026, 12, 3, 10, 30));
});

test('nextRun handles weekdays, Sunday as 7 and lists', () => {
  // 2026-12-03 is a Thursday.
  assert.deepEqual(nextRun('0 9 * * 1-5', at(2026, 12, 4, 10)), at(2026, 12, 7, 9));
  assert.deepEqual(nextRun('0 0 * * 7', at(2026, 12, 3)), at(2026, 12, 6));
  assert.deepEqual(nextRun('0 12 1,15 * *', at(2026, 12, 3)), at(2026, 12, 15, 12));
});

test('nextRun matches either day field when both are restricted', () => {
  // The 10th, or any Monday: Monday 7 Dec comes first.
  assert.deepEqual(nextRun('0 0 10 * 1', at(2026, 12, 3)), at(2026, 12, 7));
});

test('nextRun returns null for a date that never occurs', () => {
  assert.equal(nextRun('0 0 30 2 *', at(2026, 1, 1)), null);
});

test('parseCron rejects malformed and out-of-range expressions', () => {
  for (const bad of ['', '* * * *', '* * * * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', '* * * * 8',
    '5-1 * * * *', '*/0 * * * *', 'a * * * *', '@daily', 'MON * * * *', null, 42, 'x'.repeat(101)]) {
    assert.throws(() => parseCron(bad), { code: 'INVALID_CRON' }, String(bad));
  }
});

test('previousRun finds the last matching minute at or before the given time', () => {
  assert.deepEqual(previousRun('0 9 * * *', at(2026, 12, 3, 9, 0)), at(2026, 12, 3, 9, 0));
  assert.deepEqual(previousRun('0 9 * * *', at(2026, 12, 3, 8, 59)), at(2026, 12, 2, 9, 0));
  assert.deepEqual(previousRun('*/15 * * * *', at(2026, 12, 3, 10, 7)), at(2026, 12, 3, 10, 0));
  assert.deepEqual(previousRun('0 9 * * 1-5', at(2026, 12, 6, 12)), at(2026, 12, 4, 9));
  assert.deepEqual(previousRun('0 0 1 1 *', at(2026, 12, 3)), at(2026, 1, 1));
  assert.equal(previousRun('0 0 30 2 *', at(2026, 1, 1)), null);
});

test('nextRun and previousRun cross daylight saving changes', () => {
  const { execFileSync } = require('child_process');
  // The time zone is fixed when node starts, so this runs in its own process.
  const script = `
    const { nextRun, previousRun } = require('./lib/cron');
    const iso = (d) => d.toISOString();
    console.log(JSON.stringify([
      iso(previousRun('30 2 * * *', new Date('2026-03-08T12:00:00Z'))),
      iso(nextRun('30 2 * * *', new Date('2026-03-08T00:00:00-05:00'))),
      iso(previousRun('0 7 * * *', new Date('2026-03-08T12:00:00Z'))),
      iso(previousRun('0 7 * * *', new Date('2026-11-01T13:00:00Z'))),
    ]));`;
  const out = execFileSync(process.execPath, ['-e', script], { cwd: require('path').join(__dirname, '..'), env: { ...process.env, TZ: 'America/New_York' } });
  assert.deepEqual(JSON.parse(out), [
    // 2:30 does not exist on March 8.
    '2026-03-07T07:30:00.000Z',
    '2026-03-09T06:30:00.000Z',
    // 7:00 is an hour earlier in UTC after the spring change, later after the autumn one.
    '2026-03-08T11:00:00.000Z',
    '2026-11-01T12:00:00.000Z',
  ]);
});
