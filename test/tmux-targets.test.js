'use strict';

// Pane commands need a pane target: "=name:" (session, current window). A
// bare "=name" is a session target, which respawn-pane, capture-pane and
// send-keys reject with "can't find pane". A fake tmux on PATH records the
// arguments ccfleet passes.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');

let dir;
let tmux;
const calls = () => fs.readFile(path.join(dir, 'calls.txt'), 'utf8').then((t) => t.trim().split('\n').map((l) => l.split('\u0001')));

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ccfleet-tmux-'));
  const bin = path.join(dir, 'bin');
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'tmux'), `#!/bin/sh\nIFS=$(printf '\\001')\nprintf '%s\\n' "$*" >> "${dir}/calls.txt"\ncase "$1" in display-message) echo 4242 ;; esac\nexit 0\n`, { mode: 0o755 });
  await fs.mkdir(path.join(dir, 'proj'));
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  process.env.CCFLEET_STATE_DIR = path.join(dir, 'state');
  tmux = require('../lib/tmux');
});

after(async () => { await fs.rm(dir, { recursive: true, force: true }); });

function targetOf(args) {
  return args[args.indexOf('-t') + 1];
}

test('reloadSession respawns the pane with a pane target', async () => {
  await fs.rm(path.join(dir, 'calls.txt'), { force: true });
  await tmux.reloadSession({ sessionName: 'app', key: 'app', dir: path.join(dir, 'proj'), root: { key: 'git', isDefault: true } });
  const respawn = (await calls()).find((a) => a[0] === 'respawn-pane');
  assert.ok(respawn, 'respawn-pane was called');
  assert.equal(targetOf(respawn), '=app:');
});

test('pane commands all use a pane target', async () => {
  await fs.rm(path.join(dir, 'calls.txt'), { force: true });
  await tmux.capturePane('app');
  await tmux.panePid('app');
  await tmux.sendPrompt('app', 'hi');
  for (const args of await calls()) assert.equal(targetOf(args), '=app:', args[0]);
});

test('sendPrompt types long text in pieces and submits once', async () => {
  const typed = async (text) => {
    await fs.rm(path.join(dir, 'calls.txt'), { force: true });
    await tmux.sendPrompt('app', text);
    const all = await calls();
    assert.deepEqual(all.filter((a) => a.at(-1) === 'Enter').length, 1);
    assert.equal(all.at(-1).at(-1), 'Enter');
    return all.slice(0, -1).map((a) => a.at(-1));
  };
  const long = `${'a'.repeat(499)}😀${'b'.repeat(700)}`;
  const parts = await typed(long);
  assert.equal(parts.join(''), long);
  assert.ok(parts.length >= 3 && parts.every((p) => p.length <= 500));
  // A trailing ; would end the tmux command; a trailing \\ would swallow Enter.
  assert.deepEqual(await typed('run it;'), ['run it\\;']);
  assert.deepEqual(await typed('path\\'), ['path\\ ']);
  for (const bad of ['', 'two\nlines', 42]) await assert.rejects(tmux.sendPrompt('app', bad), { code: 'INVALID_PROMPT' });
  await assert.rejects(tmux.sendPrompt('a b', 'x'), { code: 'INVALID_SESSION' });
});
