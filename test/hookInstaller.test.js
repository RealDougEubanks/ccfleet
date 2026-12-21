'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { EVENTS, mergeHooks, stableNodePath, updateSettingsFile } = require('../lib/hookInstaller');
const { tempDir } = require('./helpers');

const CLI = path.join(__dirname, '..', 'bin', 'ccfleet-install-hook.js');
const TARGET = { nodePath: '/usr/bin/node', hookPath: '/opt/ccfleet/bin/ccfleet-hook.js', stateDir: '/var/state dir' };
const OTHER = { type: 'command', command: 'say done' };
let dir;
let file;

beforeEach(() => {
  dir = tempDir('installer');
  file = path.join(dir, 'settings.json');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
const backups = () => fs.readdirSync(dir).filter((f) => f.includes('ccfleet-backup'));

test('installing adds one handler per event and keeps everything else', async () => {
  const original = { model: 'x', env: { A: '1' }, hooks: { Stop: [{ hooks: [OTHER] }], PreToolUse: [{ matcher: 'Bash', hooks: [OTHER] }] } };
  fs.writeFileSync(file, JSON.stringify(original), { mode: 0o640 });
  const r = await updateSettingsFile(file, TARGET);
  const s = read();
  assert.equal(s.model, 'x');
  assert.deepEqual(s.env, original.env);
  assert.deepEqual(s.hooks.PreToolUse, original.hooks.PreToolUse);
  assert.deepEqual(s.hooks.Stop[0], original.hooks.Stop[0]);
  assert.deepEqual(s.hooks.Stop[1], { hooks: [{ type: 'command', command: '/usr/bin/node', args: [TARGET.hookPath, '--state-dir', TARGET.stateDir], timeout: 2, async: true }] });
  for (const event of Object.keys(EVENTS)) assert.ok(s.hooks[event].length, event);
  assert.equal(s.hooks.SessionEnd[0].hooks[0].async, undefined);
  assert.equal(s.hooks.SubagentStop[0].matcher, '.+');
  assert.deepEqual(r.changed.sort(), Object.keys(EVENTS).sort());
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
  assert.equal(fs.readFileSync(r.backup, 'utf8'), JSON.stringify(original));
  assert.equal(fs.statSync(r.backup).mode & 0o777, 0o600);
});

test('installing twice changes nothing, even after another hook is added below', async () => {
  await updateSettingsFile(file, TARGET);
  const s = read();
  s.hooks.Stop.push({ hooks: [OTHER] });
  fs.writeFileSync(file, JSON.stringify(s));
  const before = fs.readFileSync(file, 'utf8');
  const r = await updateSettingsFile(file, TARGET);
  assert.deepEqual(r.changed, []);
  assert.equal(r.backup, null);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('a moved checkout replaces the old handler instead of adding one', () => {
  const first = mergeHooks({}, TARGET).settings;
  const { settings } = mergeHooks(first, { ...TARGET, hookPath: '/new/ccfleet-hook.js' });
  assert.equal(settings.hooks.Stop.length, 1);
  assert.equal(settings.hooks.Stop[0].hooks[0].args[0], '/new/ccfleet-hook.js');
});

test('uninstalling restores the original settings, also from a shared group', async () => {
  const original = { hooks: { Stop: [{ hooks: [OTHER] }], PreToolUse: [] } };
  fs.writeFileSync(file, JSON.stringify(original));
  await updateSettingsFile(file, TARGET);
  const s = read();
  s.hooks.Stop = [{ hooks: [OTHER, s.hooks.Stop[1].hooks[0]] }];
  fs.writeFileSync(file, JSON.stringify(s));
  await updateSettingsFile(file, null);
  assert.deepEqual(read(), original);
  assert.deepEqual((await updateSettingsFile(file, null)).changed, []);
  assert.deepEqual(mergeHooks(mergeHooks({ a: 1 }, TARGET).settings, null).settings, { a: 1 });
});

test('a dry run writes nothing', async () => {
  const r = await updateSettingsFile(file, TARGET, { dryRun: true });
  assert.equal(r.changed.length, Object.keys(EVENTS).length);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('files that are not understood are refused and left alone', async () => {
  const cases = [
    ['{ // comment', 'SETTINGS_INVALID'], ['[]', 'SETTINGS_UNEXPECTED'], ['null', 'SETTINGS_UNEXPECTED'],
    ['{"hooks":[]}', 'SETTINGS_UNEXPECTED'], ['{"hooks":{"Stop":{}}}', 'SETTINGS_UNEXPECTED'], ['{"hooks":{"Stop":[{"hooks":1}]}}', 'SETTINGS_UNEXPECTED'],
    [`{"a":"${'x'.repeat(1024 * 1024)}"}`, 'SETTINGS_TOO_LARGE'],
  ];
  for (const [text, code] of cases) {
    fs.writeFileSync(file, text);
    await assert.rejects(updateSettingsFile(file, TARGET), { code });
    assert.equal(fs.readFileSync(file, 'utf8'), text);
  }
  assert.deepEqual(backups(), []);
});

test('an empty file, a symlink and the indentation are handled', async () => {
  const real = path.join(dir, 'dotfiles.json');
  fs.writeFileSync(real, '{\n    "a": 1\n}\n');
  fs.symlinkSync(real, file);
  await updateSettingsFile(file, TARGET);
  assert.ok(fs.lstatSync(file).isSymbolicLink());
  assert.match(fs.readFileSync(real, 'utf8'), /^\{\n {4}"a": 1,/);
  fs.writeFileSync(real, '');
  assert.ok((await updateSettingsFile(file, TARGET)).changed.length);
});

test('the node on PATH is preferred over its versioned real path', async () => {
  const real = path.join(dir, 'cellar-node');
  fs.writeFileSync(real, '');
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.symlinkSync(real, path.join(dir, 'bin', 'node'));
  assert.equal(await stableNodePath({ PATH: `relative:/nope:${dir}/bin` }, real), path.join(dir, 'bin', 'node'));
  assert.equal(await stableNodePath({ PATH: '/nope' }, real), real);
});

test('the command installs, dry-runs, uninstalls and reports errors', () => {
  const env = { PATH: process.env.PATH, HOME: dir };
  const run = (...args) => execFileSync(process.execPath, [CLI, '--settings', file, ...args], { env, encoding: 'utf8' });
  assert.match(run('--dry-run'), /Would install/);
  assert.equal(fs.existsSync(file), false);
  assert.match(run('--state-dir', '/s'), /Installed/);
  assert.equal(read().hooks.Stop[0].hooks[0].args[2], '/s');
  assert.match(run('--state-dir', '/s'), /Nothing to change/);
  assert.match(run('--uninstall'), /Removed/);
  assert.deepEqual(read(), {});
  const broken = path.join(dir, 'broken.json');
  fs.writeFileSync(broken, 'nope');
  const failed = spawnSync(process.execPath, [CLI, '--settings', broken], { env, encoding: 'utf8' });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /SETTINGS_INVALID/);
  assert.equal(spawnSync(process.execPath, [CLI, '--bogus'], { env }).status, 1);
});

test('without --settings the command uses CLAUDE_CONFIG_DIR, then HOME', () => {
  const run = (env) => execFileSync(process.execPath, [CLI, '--dry-run'], { env: { PATH: process.env.PATH, HOME: dir, ...env }, encoding: 'utf8' });
  assert.ok(run({ CLAUDE_CONFIG_DIR: path.join(dir, 'cfg') }).includes(path.join(dir, 'cfg', 'settings.json')));
  assert.ok(run({}).includes(path.join(dir, '.claude', 'settings.json')));
});
