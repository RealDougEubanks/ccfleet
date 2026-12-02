'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');

const MODULE = require.resolve('../lib/rootSettings');

async function freshRootSettings(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ccfleet-roots-'));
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
  return { mod, dir, file: path.join(dir, 'roots.json') };
}

const EMPTY = { display_name: null, model: null, effort: null, skip_permissions: null };

test('setRootSettings stores a display name and defaults', async (t) => {
  const { mod, file } = await freshRootSettings(t);
  const saved = await mod.setRootSettings('client-1', { ...EMPTY, display_name: '  Client 1  ', effort: 'high' });
  assert.deepEqual(saved, { display_name: 'Client 1', effort: 'high' });
  assert.deepEqual(await mod.listRootSettings(), { 'client-1': { display_name: 'Client 1', effort: 'high' } });
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

test('display names can use any printable characters', async (t) => {
  const { mod } = await freshRootSettings(t);
  for (const name of ['Side projects', 'Café & Co.', '客户 1', '<b>not html</b>']) {
    assert.equal((await mod.setRootSettings('side', { ...EMPTY, display_name: name })).display_name, name);
  }
});

test('getRootOverrides returns only the claude flags', async (t) => {
  const { mod } = await freshRootSettings(t);
  await mod.setRootSettings('side', { ...EMPTY, display_name: 'Side', skip_permissions: true });
  assert.deepEqual(await mod.getRootOverrides('side'), { skip_permissions: true });
  assert.deepEqual(await mod.getRootOverrides('other'), {});
});

test('setRootSettings with everything null removes the entry', async (t) => {
  const { mod, dir } = await freshRootSettings(t);
  await mod.setRootSettings('side', EMPTY);
  assert.deepEqual(await fs.readdir(dir), []);
  await mod.setRootSettings('side', { ...EMPTY, model: 'claude-opus-5-5' });
  await mod.setRootSettings('side', EMPTY);
  assert.deepEqual(await mod.listRootSettings(), {});
});

test('setRootSettings rejects bad roots and values', async (t) => {
  const { mod } = await freshRootSettings(t);
  for (const key of ['', 'Work', '../x', '__proto__', null]) {
    await assert.rejects(mod.setRootSettings(key, { ...EMPTY, effort: 'low' }), { code: 'INVALID_ROOT' }, String(key));
  }
  for (const body of [
    { ...EMPTY, display_name: '' },
    { ...EMPTY, display_name: '   ' },
    { ...EMPTY, display_name: 'x'.repeat(mod.MAX_DISPLAY_NAME_LENGTH + 1) },
    { ...EMPTY, display_name: 'line\nbreak' },
    { ...EMPTY, display_name: 'bell\u0007' },
    { ...EMPTY, model: 'a b' },
    { ...EMPTY, effort: 'max' },
    { ...EMPTY, path: '/etc' },
    { display_name: 'x' },
  ]) {
    await assert.rejects(mod.setRootSettings('side', body), { code: 'INVALID_SETTINGS' }, JSON.stringify(body));
  }
});

test('an invalid roots file is reported and never overwritten', async (t) => {
  const { file } = await freshRootSettings(t);
  for (const body of ['{nope', JSON.stringify({ version: 1, roots: { Bad: {} } }), JSON.stringify({ version: 1, roots: { a: { path: '/etc' } } })]) {
    await fs.writeFile(file, body);
    delete require.cache[MODULE];
    const reloaded = require(MODULE);
    await assert.rejects(reloaded.listRootSettings(), { code: 'ROOTS_FILE_INVALID' });
    await assert.rejects(reloaded.setRootSettings('a', { ...EMPTY, effort: 'low' }), { code: 'ROOTS_FILE_INVALID' });
    assert.equal(await fs.readFile(file, 'utf8'), body);
  }
});

test('concurrent setRootSettings calls do not drop each other', async (t) => {
  const { mod } = await freshRootSettings(t);
  const keys = Array.from({ length: 8 }, (_, i) => `r${i}`);
  await Promise.all(keys.map((k) => mod.setRootSettings(k, { ...EMPTY, effort: 'low' })));
  assert.deepEqual(Object.keys(await mod.listRootSettings()).sort(), keys);
});
