'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');

const MODULE = require.resolve('../lib/projectSettings');

async function freshSettings(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ccfleet-settings-'));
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
  return { mod, dir, file: path.join(dir, 'project-settings.json') };
}

const INHERIT = { model: null, effort: null, skip_permissions: null };

test('getSettings returns no overrides when no file exists', async (t) => {
  const { mod } = await freshSettings(t);
  assert.deepEqual(await mod.getSettings('proj'), {});
  assert.deepEqual(await mod.listSettings(), {});
});

test('setSettings stores only the non-null overrides', async (t) => {
  const { mod, file } = await freshSettings(t);
  const saved = await mod.setSettings('proj', { ...INHERIT, model: 'claude-opus-5-5', skip_permissions: false });
  assert.deepEqual(saved, { model: 'claude-opus-5-5', skip_permissions: false });
  assert.deepEqual(await mod.getSettings('proj'), saved);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), {
    version: 1,
    projects: { proj: { model: 'claude-opus-5-5', skip_permissions: false } },
  });
});

test('setSettings with every value null removes the entry', async (t) => {
  const { mod } = await freshSettings(t);
  await mod.setSettings('proj', { ...INHERIT, effort: 'high' });
  assert.deepEqual(await mod.setSettings('proj', INHERIT), {});
  assert.deepEqual(await mod.listSettings(), {});
});

test('clearSettings on a project with no entry does not create the file', async (t) => {
  const { mod, dir } = await freshSettings(t);
  await mod.clearSettings('proj');
  assert.deepEqual(await fs.readdir(dir), []);
});

test('setSettings writes a private file and persists across reloads', async (t) => {
  const { mod, file } = await freshSettings(t);
  await mod.setSettings('PropagateHosting.com', { ...INHERIT, effort: 'low' });
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  delete require.cache[MODULE];
  const reloaded = require(MODULE);
  assert.deepEqual(await reloaded.getSettings('PropagateHosting.com'), { effort: 'low' });
});

test('concurrent setSettings calls do not drop each other', async (t) => {
  const { mod } = await freshSettings(t);
  const names = Array.from({ length: 10 }, (_, i) => `p${i}`);
  await Promise.all(names.map((n) => mod.setSettings(n, { ...INHERIT, effort: 'high' })));
  assert.deepEqual(Object.keys(await mod.listSettings()).sort(), names);
});

test('listSettings returns a copy callers cannot mutate', async (t) => {
  const { mod } = await freshSettings(t);
  await mod.setSettings('proj', { ...INHERIT, effort: 'high' });
  const all = await mod.listSettings();
  all.proj.effort = 'low';
  assert.equal((await mod.getSettings('proj')).effort, 'high');
});

test('setSettings rejects invalid project names', async (t) => {
  const { mod } = await freshSettings(t);
  for (const bad of ['', '..', 'a/b/c', 'default/x', 'Work/x', '/x', 'a b', 'x'.repeat(65), '__proto__', null]) {
    await assert.rejects(mod.setSettings(bad, { ...INHERIT, effort: 'high' }), { code: 'INVALID_PROJECT' }, `accepted ${JSON.stringify(bad)}`);
  }
});

test('setSettings rejects invalid values', async (t) => {
  const { mod } = await freshSettings(t);
  const bad = [
    { ...INHERIT, model: 'opus; rm -rf ~' },
    { ...INHERIT, model: 'm'.repeat(65) },
    { ...INHERIT, model: '' },
    { ...INHERIT, effort: 'max' },
    { ...INHERIT, skip_permissions: 'true' },
    { ...INHERIT, extra: 1 },
    { model: null, effort: null },
    'string',
    null,
  ];
  for (const body of bad) {
    await assert.rejects(mod.setSettings('proj', body), { code: 'INVALID_SETTINGS' }, JSON.stringify(body));
  }
});

test('setSettings enforces the project limit', async (t) => {
  const { mod, file } = await freshSettings(t);
  const projects = Object.fromEntries(Array.from({ length: mod.MAX_SETTINGS_PROJECTS }, (_, i) => [`p${i}`, { effort: 'low' }]));
  await fs.writeFile(file, JSON.stringify({ version: 1, projects }));
  await assert.rejects(mod.setSettings('one-more', { ...INHERIT, effort: 'high' }), { code: 'SETTINGS_LIMIT' });
  await mod.setSettings('p0', { ...INHERIT, effort: 'high' });
});

test('an invalid file is reported and never overwritten', async (t) => {
  const { file } = await freshSettings(t);
  for (const body of [
    '{broken',
    JSON.stringify({ version: 2, projects: {} }),
    JSON.stringify({ version: 1, projects: { '../x': { effort: 'low' } } }),
    JSON.stringify({ version: 1, projects: { p: { model: 'a b' } } }),
    JSON.stringify({ version: 1, projects: { p: { skip_permissions: null } } }),
  ]) {
    await fs.writeFile(file, body);
    delete require.cache[MODULE];
    const reloaded = require(MODULE);
    await assert.rejects(reloaded.getSettings('p'), { code: 'SETTINGS_FILE_INVALID' }, body);
    await assert.rejects(reloaded.setSettings('p', { ...INHERIT, effort: 'low' }), { code: 'SETTINGS_FILE_INVALID' });
    assert.equal(await fs.readFile(file, 'utf8'), body);
  }
});

test('agent_prompts changes only through setAgentPrompts and survives other changes', async (t) => {
  const { mod } = await freshSettings(t);
  await assert.rejects(mod.setSettings('proj', { ...INHERIT, agent_prompts: true }), { code: 'AGENT_PROMPTS_LOCKED' });
  await assert.rejects(mod.setSettings('proj', { ...INHERIT, agent_prompts: null }), { code: 'AGENT_PROMPTS_LOCKED' });
  await mod.setAgentPrompts('proj', true);
  await mod.setSettings('proj', { ...INHERIT, model: 'm' });
  assert.deepEqual(await mod.getSettings('proj'), { model: 'm', agent_prompts: true });
  await mod.setAgentPrompts('proj', false);
  assert.deepEqual(await mod.getSettings('proj'), { model: 'm' });
  await mod.setAgentPrompts('proj', true);
  await mod.clearSettings('proj');
  assert.deepEqual(await mod.getSettings('proj'), {});
  await assert.rejects(mod.setAgentPrompts('../x', true), { code: 'INVALID_PROJECT' });
});

test('a change made by another process is seen at once', async (t) => {
  const { mod, file } = await freshSettings(t);
  assert.deepEqual(await mod.getSettings('proj'), {});
  const put = async (projects) => {
    await fs.writeFile(`${file}.new`, JSON.stringify({ version: 1, projects }));
    await fs.rename(`${file}.new`, file);
  };
  await put({ proj: { agent_prompts: true } });
  assert.deepEqual(await mod.getSettings('proj'), { agent_prompts: true });
  await put({ proj: { model: 'm' } });
  assert.deepEqual(await mod.getSettings('proj'), { model: 'm' });
});
