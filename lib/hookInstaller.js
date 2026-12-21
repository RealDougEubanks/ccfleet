'use strict';

// Adds ccfleet's hook to a Claude Code settings file and removes it again.
// Other hooks and settings are kept, the file is backed up before a change,
// and a file that is not understood is refused rather than rewritten.

const fs = require('fs/promises');
const path = require('path');
const { randomBytes } = require('crypto');
const { isDeepStrictEqual } = require('util');
const { INPUT_NOTIFICATIONS } = require('./eventSchema');
const { codedError } = require('./stateDir');

const HOOK_FILE = 'ccfleet-hook.js';
const HOOK_TIMEOUT_SECONDS = 2;
const MAX_SETTINGS_BYTES = 1024 * 1024;

// Event -> matcher (undefined matches everything). SubagentStop needs a
// non-empty agent type: Claude's internal agents report an empty one.
const EVENTS = {
  SessionStart: undefined,
  UserPromptSubmit: undefined,
  PermissionRequest: undefined,
  Notification: Object.keys(INPUT_NOTIFICATIONS).join('|'),
  Stop: undefined,
  StopFailure: undefined,
  Interrupt: undefined,
  SubagentStart: undefined,
  SubagentStop: '.+',
  SessionEnd: undefined,
};

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function isOurs(handler) {
  if (!isObject(handler) || handler.type !== 'command') return false;
  const words = [handler.command, ...(Array.isArray(handler.args) ? handler.args : [])];
  return words.some((w) => typeof w === 'string' && path.basename(w) === HOOK_FILE);
}

function checkShape(settings) {
  if (!isObject(settings)) throw codedError('SETTINGS_UNEXPECTED', 'the settings file is not a JSON object');
  if (settings.hooks === undefined) return;
  if (!isObject(settings.hooks)) throw codedError('SETTINGS_UNEXPECTED', '"hooks" in the settings file is not an object');
  for (const [event, groups] of Object.entries(settings.hooks)) {
    if (!Array.isArray(groups) || !groups.every((g) => isObject(g) && Array.isArray(g.hooks))) {
      throw codedError('SETTINGS_UNEXPECTED', `"hooks.${event}" in the settings file does not have the documented form`);
    }
  }
}

// One event's groups without ccfleet's handlers. Groups left empty by that go too.
function withoutOurs(groups) {
  return groups
    .map((g) => (g.hooks.some(isOurs) ? { ...g, hooks: g.hooks.filter((h) => !isOurs(h)) } : g))
    .filter((g, i) => g.hooks.length || !groups[i].hooks.length);
}

// Hooks run in the background, so a turn never waits for them. SessionEnd
// cannot: Claude exits without waiting for background hooks.
function ourGroup(event, { nodePath, hookPath, stateDir }) {
  const handler = { type: 'command', command: nodePath, args: [hookPath, '--state-dir', stateDir], timeout: HOOK_TIMEOUT_SECONDS };
  if (event !== 'SessionEnd') handler.async = true;
  const matcher = EVENTS[event];
  return matcher === undefined ? { hooks: [handler] } : { matcher, hooks: [handler] };
}

// Returns { settings, changed: [event names] }. `target` null uninstalls.
function mergeHooks(settings, target) {
  checkShape(settings);
  const before = settings.hooks || {};
  const hooks = {};
  const changed = [];
  for (const event of new Set([...Object.keys(before), ...(target ? Object.keys(EVENTS) : [])])) {
    const groups = Object.hasOwn(before, event) ? before[event] : [];
    const ours = groups.filter((g) => g.hooks.some(isOurs));
    const want = target && Object.hasOwn(EVENTS, event) ? ourGroup(event, target) : null;
    const current = want ? ours.length === 1 && isDeepStrictEqual(ours[0], want) : !ours.length;
    if (current) {
      hooks[event] = groups;
      continue;
    }
    changed.push(event);
    const next = [...withoutOurs(groups), ...(want ? [want] : [])];
    if (next.length) hooks[event] = next;
  }
  if (!changed.length) return { settings, changed };
  const next = { ...settings, hooks };
  if (!Object.keys(hooks).length) delete next.hooks;
  return { settings: next, changed };
}

async function readSettings(file) {
  let raw;
  let fh;
  try {
    fh = await fs.open(file, 'r');
    const { size } = await fh.stat();
    if (size > MAX_SETTINGS_BYTES) throw codedError('SETTINGS_TOO_LARGE', 'the settings file is over 1 MB');
    raw = await fh.readFile('utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { raw: null, settings: {} };
    throw err;
  } finally {
    if (fh) await fh.close();
  }
  try {
    return { raw, settings: raw.trim() ? JSON.parse(raw) : {} };
  } catch {
    throw codedError('SETTINGS_INVALID', 'the settings file is not valid JSON; fix it first');
  }
}

// Follows a symlink, so a settings file kept in a dotfiles repo stays linked.
async function realFile(file) {
  try {
    return await fs.realpath(file);
  } catch (err) {
    if (err.code === 'ENOENT') return path.resolve(file);
    throw err;
  }
}

async function writeSettings(file, raw, settings) {
  const indent = raw ? (raw.match(/^\{\r?\n([ \t]+)/) || [])[1] : undefined;
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const suffix = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
  const mode = raw === null ? 0o600 : (await fs.stat(file)).mode & 0o777;
  let backup = null;
  if (raw !== null) {
    backup = `${file}.ccfleet-backup-${suffix}`;
    await fs.writeFile(backup, raw, { mode: 0o600, flag: 'wx' });
  }
  const tmp = `${file}.ccfleet-${suffix}.tmp`;
  try {
    await fs.writeFile(tmp, `${JSON.stringify(settings, null, indent ?? 2)}\n`, { mode, flag: 'wx' });
    // Claude Code writes this file too; do not undo a change it just made.
    if ((await readSettings(file)).raw !== raw) throw codedError('SETTINGS_CHANGED', 'the settings file changed during the update; run the command again');
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
  return backup;
}

// Installs with `target` { nodePath, hookPath, stateDir }, uninstalls with
// null. Returns { file, changed, backup, hooksDisabled }.
async function updateSettingsFile(settingsPath, target, { dryRun = false } = {}) {
  const file = await realFile(settingsPath);
  const { raw, settings } = await readSettings(file);
  const next = mergeHooks(settings, target);
  const backup = next.changed.length && !dryRun ? await writeSettings(file, raw, next.settings) : null;
  return { file, changed: next.changed, backup, hooksDisabled: settings.disableAllHooks === true };
}

// Package managers put Node in a versioned folder that an upgrade deletes,
// so prefer the `node` on PATH when it is the one running now.
async function stableNodePath(env = process.env, execPath = process.execPath) {
  const real = await fs.realpath(execPath);
  for (const dir of (env.PATH || '').split(path.delimiter).filter(path.isAbsolute)) {
    const candidate = path.join(dir, 'node');
    try {
      if (await fs.realpath(candidate) === real) return candidate;
    } catch (err) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(err.code)) throw err;
    }
  }
  return execPath;
}

module.exports = { EVENTS, HOOK_FILE, mergeHooks, stableNodePath, updateSettingsFile };
