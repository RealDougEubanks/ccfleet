'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { repairWorktrees } = require('../lib/git');

const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

async function repo(t) {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ccfleet-wt-')));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const dir = path.join(tmp, 'old');
  await fs.mkdir(dir);
  git(dir, 'init', '-q');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'x');
  return { tmp, dir, moved: path.join(tmp, 'new') };
}

test('repairWorktrees fixes worktrees inside and outside a moved repo and skips deleted ones', async (t) => {
  const { tmp, dir, moved } = await repo(t);
  git(dir, 'worktree', 'add', '-q', path.join(dir, '.claude', 'worktrees', 'in'));
  git(dir, 'worktree', 'add', '-q', path.join(tmp, 'out'));
  git(dir, 'worktree', 'add', '-q', path.join(tmp, 'gone'));
  await fs.rm(path.join(tmp, 'gone'), { recursive: true });
  await fs.rename(dir, moved);
  assert.equal(await repairWorktrees(moved, [dir]), 2);
  git(path.join(moved, '.claude', 'worktrees', 'in'), 'status');
  git(path.join(tmp, 'out'), 'status');
  assert.ok(git(moved, 'worktree', 'list').includes(path.join(moved, '.claude', 'worktrees', 'in')));
});

test('repairWorktrees handles a project that is itself a worktree, and a repo without any', async (t) => {
  const { tmp, dir, moved } = await repo(t);
  assert.equal(await repairWorktrees(dir, [moved]), 0);
  const linked = path.join(tmp, 'linked');
  git(dir, 'worktree', 'add', '-q', linked);
  await fs.rename(linked, moved);
  assert.equal(await repairWorktrees(moved, [linked]), 1);
  assert.ok(git(dir, 'worktree', 'list').includes(moved));
});
