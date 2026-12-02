'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');

const MODULE = require.resolve('../lib/autostart');

// Each test gets its own state directory and a fresh module instance, so the
// in-memory cache and last-run record never leak between tests.
async function freshAutostart(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ccfleet-state-'));
  const saved = process.env.CCFLEET_STATE_DIR;
  process.env.CCFLEET_STATE_DIR = dir;
  delete require.cache[MODULE];
  const mod = require(MODULE);
  t.after(async () => {
    if (saved === undefined) delete process.env.CCFLEET_STATE_DIR;
    else process.env.CCFLEET_STATE_DIR = saved;
    delete require.cache[MODULE];
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { mod, dir, file: path.join(dir, 'autostart.json') };
}

function silentLogger() {
  const events = [];
  const log = (level) => (obj) => events.push({ level, ...obj });
  return { events, info: log('info'), warn: log('warn'), error: log('error') };
}

function codedError(code, message = code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// ---- list / set ----------------------------------------------------------

test('listAutostart returns an empty list when no file exists', async (t) => {
  const { mod } = await freshAutostart(t);
  assert.deepEqual(await mod.listAutostart(), []);
});

test('setAutostart enables and disables projects and keeps the list sorted', async (t) => {
  const { mod } = await freshAutostart(t);
  assert.deepEqual(await mod.setAutostart('zeta', true), ['zeta']);
  assert.deepEqual(await mod.setAutostart('alpha', true), ['alpha', 'zeta']);
  assert.deepEqual(await mod.setAutostart('zeta', false), ['alpha']);
  assert.deepEqual(await mod.listAutostart(), ['alpha']);
});

test('setAutostart is idempotent', async (t) => {
  const { mod } = await freshAutostart(t);
  await mod.setAutostart('proj', true);
  assert.deepEqual(await mod.setAutostart('proj', true), ['proj']);
  await mod.setAutostart('proj', false);
  assert.deepEqual(await mod.setAutostart('proj', false), []);
});

test('setAutostart persists across module reloads', async (t) => {
  const { mod } = await freshAutostart(t);
  await mod.setAutostart('PropagateHosting.com', true);
  delete require.cache[MODULE];
  const reloaded = require(MODULE);
  assert.deepEqual(await reloaded.listAutostart(), ['PropagateHosting.com']);
});

test('setAutostart writes a private file in a private directory', async (t) => {
  const { mod, dir, file } = await freshAutostart(t);
  await fs.rm(dir, { recursive: true, force: true });
  await mod.setAutostart('proj', true);
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(dir)).mode & 0o777, 0o700);
  assert.deepEqual(saved, { version: 1, projects: ['proj'] });
});

test('setAutostart leaves no temp files behind', async (t) => {
  const { mod, dir } = await freshAutostart(t);
  await mod.setAutostart('a', true);
  await mod.setAutostart('b', true);
  assert.deepEqual(await fs.readdir(dir), ['autostart.json']);
});

test('concurrent setAutostart calls do not drop each other', async (t) => {
  const { mod } = await freshAutostart(t);
  const names = Array.from({ length: 12 }, (_, i) => `proj${String(i).padStart(2, '0')}`);
  await Promise.all(names.map((n) => mod.setAutostart(n, true)));
  assert.deepEqual(await mod.listAutostart(), names);
});

test('setAutostart rejects invalid project names', async (t) => {
  const { mod } = await freshAutostart(t);
  for (const bad of ['', '..', '.', 'a/b/c', 'default/x', 'Work/x', '/x', 'w/', '../etc', 'a;b', 'a b', 'x'.repeat(65), null, 42]) {
    await assert.rejects(mod.setAutostart(bad, true), { code: 'INVALID_PROJECT' }, `accepted ${JSON.stringify(bad)}`);
  }
});

test('setAutostart enforces the project limit', async (t) => {
  const { mod, file } = await freshAutostart(t);
  const full = Array.from({ length: mod.MAX_AUTOSTART_PROJECTS }, (_, i) => `p${i}`);
  await fs.writeFile(file, JSON.stringify({ version: 1, projects: full }));
  await assert.rejects(mod.setAutostart('one-more', true), { code: 'AUTOSTART_LIMIT' });
  // Removing and re-adding an existing entry still works at the limit.
  await mod.setAutostart('p0', true);
  await mod.setAutostart('p0', false);
});

// ---- invalid files -------------------------------------------------------

test('listAutostart rejects malformed JSON', async (t) => {
  const { mod, file } = await freshAutostart(t);
  await fs.writeFile(file, '{not json');
  await assert.rejects(mod.listAutostart(), { code: 'AUTOSTART_FILE_INVALID' });
});

test('listAutostart rejects files that fail the schema', async (t) => {
  const { mod, file } = await freshAutostart(t);
  const bad = [
    { version: 2, projects: [] },
    { projects: [] },
    { version: 1, projects: ['../escape'] },
    { version: 1, projects: [42] },
    { version: 1, projects: [], extra: true },
    { version: 1, projects: Array.from({ length: mod.MAX_AUTOSTART_PROJECTS + 1 }, (_, i) => `p${i}`) },
  ];
  for (const body of bad) {
    await fs.writeFile(file, JSON.stringify(body));
    delete require.cache[MODULE];
    const reloaded = require(MODULE);
    await assert.rejects(reloaded.listAutostart(), { code: 'AUTOSTART_FILE_INVALID' }, JSON.stringify(body).slice(0, 60));
  }
});

test('listAutostart removes duplicate entries', async (t) => {
  const { mod, file } = await freshAutostart(t);
  await fs.writeFile(file, JSON.stringify({ version: 1, projects: ['b', 'a', 'b'] }));
  assert.deepEqual(await mod.listAutostart(), ['a', 'b']);
});

test('setAutostart refuses to overwrite an invalid file', async (t) => {
  const { mod, file } = await freshAutostart(t);
  await fs.writeFile(file, '{hand edited, broken');
  await assert.rejects(mod.setAutostart('proj', true), { code: 'AUTOSTART_FILE_INVALID' });
  assert.equal(await fs.readFile(file, 'utf8'), '{hand edited, broken');
});

test('a relative CCFLEET_STATE_DIR is rejected', async (t) => {
  const { mod } = await freshAutostart(t);
  process.env.CCFLEET_STATE_DIR = 'relative/dir';
  await assert.rejects(mod.listAutostart(), { code: 'INVALID_STATE_DIR' });
});

// ---- runAutostart --------------------------------------------------------

function deps(overrides = {}) {
  const logger = silentLogger();
  const started = [];
  return {
    logger,
    started,
    retryDelaysMs: [1, 1, 1],
    sleep: async () => {},
    projectExists: async () => true,
    createSession: async (name) => { started.push(name); },
    ...overrides,
  };
}

test('runAutostart starts every listed project in order', async (t) => {
  const { mod } = await freshAutostart(t);
  await mod.setAutostart('b', true);
  await mod.setAutostart('a', true);
  const d = deps();
  const run = await mod.runAutostart(d);
  assert.deepEqual(d.started, ['a', 'b']);
  assert.equal(run.results.a.status, 'started');
  assert.equal(run.results.b.status, 'started');
  assert.ok(run.finished_at);
  assert.deepEqual(mod.getLastRun().results.a.status, 'started');
});

test('runAutostart treats an existing session as already running', async (t) => {
  const { mod } = await freshAutostart(t);
  await mod.setAutostart('proj', true);
  const run = await mod.runAutostart(deps({
    createSession: async () => { throw codedError('SESSION_EXISTS'); },
  }));
  assert.equal(run.results.proj.status, 'already_running');
  assert.equal(run.results.proj.attempts, 1);
});

test('runAutostart skips projects missing from GIT_ROOT without retrying', async (t) => {
  const { mod } = await freshAutostart(t);
  await mod.setAutostart('gone', true);
  const d = deps({ projectExists: async () => false });
  const run = await mod.runAutostart(d);
  assert.equal(run.results.gone.status, 'missing');
  assert.deepEqual(d.started, []);
  assert.ok(d.logger.events.some((e) => e.event === 'autostart_missing'));
});

test('runAutostart retries a failing start and succeeds', async (t) => {
  const { mod } = await freshAutostart(t);
  await mod.setAutostart('proj', true);
  let calls = 0;
  const waits = [];
  const run = await mod.runAutostart(deps({
    retryDelaysMs: [10, 20, 30],
    sleep: async (ms) => { waits.push(ms); },
    createSession: async () => {
      calls += 1;
      if (calls < 3) throw codedError('ENOENT', 'spawn tmux ENOENT');
    },
  }));
  assert.equal(run.results.proj.status, 'started');
  assert.equal(run.results.proj.attempts, 3);
  assert.deepEqual(waits, [10, 20]);
});

test('runAutostart gives up after the retry schedule and records the error code', async (t) => {
  const { mod } = await freshAutostart(t);
  await mod.setAutostart('proj', true);
  await mod.setAutostart('next', true);
  const d = deps({
    createSession: async (name) => {
      if (name === 'proj') throw new Error('no code on this one');
      d.started.push(name);
    },
  });
  const run = await mod.runAutostart(d);
  assert.deepEqual(run.results.proj, { ...run.results.proj, status: 'failed', attempts: 4, error_code: 'START_FAILED' });
  // One failure does not stop the rest of the list.
  assert.equal(run.results.next.status, 'started');
  assert.ok(d.logger.events.some((e) => e.event === 'autostart_failed' && e.level === 'error'));
});

test('runAutostart does not retry errors that waiting cannot fix', async (t) => {
  for (const code of ['SESSION_NAME_CONFLICT', 'INVALID_SETTINGS', 'INVALID_REMOTE_CONTROL_NAME', 'SETTINGS_FILE_INVALID', 'ROOTS_FILE_INVALID']) {
    const { mod } = await freshAutostart(t);
    await mod.setAutostart('work/api', true);
    const waits = [];
    const run = await mod.runAutostart(deps({
      sleep: async (ms) => { waits.push(ms); },
      createSession: async () => { throw codedError(code); },
    }));
    assert.equal(run.results['work/api'].status, 'failed', code);
    assert.equal(run.results['work/api'].attempts, 1, code);
    assert.equal(run.results['work/api'].error_code, code);
    assert.deepEqual(waits, [], code);
  }
});

test('runAutostart resolves and records the error when the list is invalid', async (t) => {
  const { mod, file } = await freshAutostart(t);
  await fs.writeFile(file, 'garbage');
  const d = deps();
  const run = await mod.runAutostart(d);
  assert.equal(run.error_code, 'AUTOSTART_FILE_INVALID');
  assert.deepEqual(d.started, []);
  assert.ok(d.logger.events.some((e) => e.event === 'autostart_config_error'));
});

test('runAutostart with an empty list starts nothing', async (t) => {
  const { mod } = await freshAutostart(t);
  const d = deps();
  const run = await mod.runAutostart(d);
  assert.deepEqual(run.results, {});
  assert.deepEqual(d.started, []);
});

test('getLastRun is null before any run and returns a copy after', async (t) => {
  const { mod } = await freshAutostart(t);
  assert.equal(mod.getLastRun(), null);
  await mod.setAutostart('proj', true);
  await mod.runAutostart(deps());
  const copy = mod.getLastRun();
  copy.results.proj = 'tampered';
  assert.equal(mod.getLastRun().results.proj.status, 'started');
});
