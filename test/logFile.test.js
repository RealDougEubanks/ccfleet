'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { once } = require('events');
const { createRotatingDestination, logFileConfig } = require('../lib/logFile');

async function tmpLogDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ccfleet-logs-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('logFileConfig is null without LOG_FILE, so logs go to stdout', () => {
  assert.equal(logFileConfig({}), null);
  assert.equal(logFileConfig({ LOG_FILE: '' }), null);
});

test('logFileConfig applies defaults and explicit limits', () => {
  assert.deepEqual(logFileConfig({ LOG_FILE: '/var/log/ccfleet.log' }), { file: '/var/log/ccfleet.log', maxBytes: 10 * 1024 * 1024, maxFiles: 5 });
  assert.deepEqual(
    logFileConfig({ LOG_FILE: '/var/log/ccfleet.log', LOG_MAX_SIZE_MB: '2', LOG_MAX_FILES: '9' }),
    { file: '/var/log/ccfleet.log', maxBytes: 2 * 1024 * 1024, maxFiles: 9 },
  );
});

test('logFileConfig rejects bad values', () => {
  for (const env of [
    { LOG_FILE: 'relative.log' },
    { LOG_FILE: '/x.log', LOG_MAX_SIZE_MB: '0' },
    { LOG_FILE: '/x.log', LOG_MAX_SIZE_MB: '1.5' },
    { LOG_FILE: '/x.log', LOG_MAX_SIZE_MB: '2000' },
    { LOG_FILE: '/x.log', LOG_MAX_FILES: 'lots' },
    { LOG_FILE: '/x.log', LOG_MAX_FILES: '51' },
  ]) {
    assert.throws(() => logFileConfig(env), { code: 'LOG_CONFIG_INVALID' }, JSON.stringify(env));
  }
});

test('rotation shifts files and keeps at most maxFiles old logs', async (t) => {
  const dir = await tmpLogDir(t);
  const file = path.join(dir, 'ccfleet.log');
  const dest = createRotatingDestination({ file, maxBytes: 100, maxFiles: 2 });
  for (let round = 1; round <= 4; round++) {
    const rotated = once(dest, 'rotated');
    dest.write(`${`round-${round}-`.padEnd(120, 'x')}\n`);
    await rotated;
  }
  dest.write('current\n');
  assert.deepEqual((await fs.readdir(dir)).sort(), ['ccfleet.log', 'ccfleet.log.1', 'ccfleet.log.2']);
  assert.equal(await fs.readFile(file, 'utf8'), 'current\n');
  assert.match(await fs.readFile(`${file}.1`, 'utf8'), /^round-4-/);
  assert.match(await fs.readFile(`${file}.2`, 'utf8'), /^round-3-/);
  dest.end();
});

test('log files are private to the owner', async (t) => {
  const dir = await tmpLogDir(t);
  const file = path.join(dir, 'sub', 'ccfleet.log');
  const dest = createRotatingDestination({ file, maxBytes: 50, maxFiles: 1 });
  const rotated = once(dest, 'rotated');
  dest.write(`${'x'.repeat(60)}\n`);
  await rotated;
  dest.write('after\n');
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(`${file}.1`)).mode & 0o777, 0o600);
  dest.end();
});

test('an existing oversized log is rotated on the first write', async (t) => {
  const dir = await tmpLogDir(t);
  const file = path.join(dir, 'ccfleet.log');
  await fs.writeFile(file, 'y'.repeat(500));
  const dest = createRotatingDestination({ file, maxBytes: 100, maxFiles: 3 });
  const rotated = once(dest, 'rotated');
  dest.write('first line\n');
  await rotated;
  assert.equal((await fs.stat(`${file}.1`)).size, 511);
  dest.end();
});

test('a failed rotation is reported and logging continues', async (t) => {
  const dir = await tmpLogDir(t);
  const file = path.join(dir, 'ccfleet.log');
  const dest = createRotatingDestination({ file, maxBytes: 10, maxFiles: 1 });
  // A directory where file.1 should go makes the final rename fail.
  await fs.mkdir(`${file}.1`);
  await fs.writeFile(path.join(`${file}.1`, 'keep'), 'x');
  const errors = [];
  const realWrite = process.stderr.write;
  process.stderr.write = (chunk) => { errors.push(String(chunk)); return true; };
  try {
    dest.write('more than ten bytes\n');
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    process.stderr.write = realWrite;
  }
  assert.ok(errors.some((e) => e.includes('log_rotate_failed')));
  dest.write('still logging\n');
  assert.match(await fs.readFile(file, 'utf8'), /still logging/);
  dest.end();
});
