'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { busyReason, recordedStatus, waitForExit } = require('../lib/sessionStop');

test('busyReason allows only an idle session with an empty input box, or a bare shell', () => {
  const idle = { state: 'idle', recorded: 'idle', draft: false };
  assert.equal(busyReason(idle), null);
  assert.equal(busyReason({ ...idle, recorded: null }), null);
  assert.equal(busyReason({ ...idle, state: 'exited', recorded: null }), null);
  assert.match(busyReason({ ...idle, state: 'working' }), /working/);
  assert.match(busyReason({ ...idle, recorded: 'busy' }), /working/);
  assert.match(busyReason({ ...idle, state: 'needs_input' }), /waiting/);
  assert.match(busyReason({ ...idle, state: 'unknown' }), /cannot tell/);
  assert.match(busyReason({ ...idle, draft: true }), /unsent text/);
});

test('recordedStatus reads the status and gives null for missing or malformed files', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ccfleet-home-'));
  const real = os.homedir;
  os.homedir = () => home;
  t.after(async () => { os.homedir = real; await fs.rm(home, { recursive: true, force: true }); });
  const dir = path.join(home, '.claude', 'sessions');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, '1.json'), '{"status":"busy"}');
  await fs.writeFile(path.join(dir, '2.json'), '{"status":5}');
  await fs.writeFile(path.join(dir, '3.json'), '{oops');
  assert.deepEqual(await Promise.all([1, 2, 3, 4].map(recordedStatus)), ['busy', null, null, null]);
});

test('waitForExit waits for the process and reports one that stays', async (t) => {
  const child = spawn('sleep', ['30']);
  t.after(() => child.kill());
  assert.equal(await waitForExit(child.pid, 150), false);
  child.kill();
  assert.equal(await waitForExit(child.pid, 5000), true);
});
