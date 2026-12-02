'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const { listAllProjects, listProjects, projectExists } = require('../lib/projects');

async function makeFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ccfleet-test-'));
  await fs.mkdir(path.join(root, 'real-repo', '.git'), { recursive: true });
  await fs.mkdir(path.join(root, 'no-git-here'));
  await fs.mkdir(path.join(root, 'has.dot'), { recursive: true });
  await fs.mkdir(path.join(root, 'has.dot', '.git'));
  await fs.writeFile(path.join(root, 'a-file'), 'not a project');
  await fs.mkdir(path.join(root, 'weird name'));
  return root;
}

test('listProjects returns only directories that contain .git', async () => {
  const root = await makeFixture();
  try {
    const projects = await listProjects(root);
    const names = projects.map((p) => p.name).sort();
    assert.deepEqual(names, ['has.dot', 'real-repo']);
    assert.equal(projects.find((p) => p.name === 'has.dot').session_name, 'has_dot');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('listProjects throws on unreadable GIT_ROOT', async () => {
  await assert.rejects(() => listProjects('/nonexistent/ccfleet-test'));
});

test('projectExists guards against traversal', async () => {
  const root = await makeFixture();
  try {
    assert.equal(await projectExists(root, 'real-repo'), true);
    assert.equal(await projectExists(root, '../etc'), false);
    assert.equal(await projectExists(root, 'nope'), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function makeRoot(repos) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ccfleet-root-'));
  for (const name of repos) await fs.mkdir(path.join(root, name, '.git'), { recursive: true });
  return root;
}

test('listAllProjects scopes projects by root', async (t) => {
  const home = await makeRoot(['api', 'PropagateHosting.com']);
  const work = await makeRoot(['api']);
  t.after(() => Promise.all([home, work].map((d) => fs.rm(d, { recursive: true, force: true }))));
  const { projects, rootErrors } = await listAllProjects([
    { key: 'default', path: home, isDefault: true },
    { key: 'work', path: work, isDefault: false },
  ]);
  assert.deepEqual(rootErrors, []);
  assert.deepEqual(projects.map((p) => [p.root, p.name, p.key, p.session_name, p.session_conflict]), [
    ['default', 'api', 'api', 'api', false],
    ['default', 'PropagateHosting.com', 'PropagateHosting.com', 'PropagateHosting_com', false],
    ['work', 'api', 'work/api', 'work-api', false],
  ]);
});

test('listAllProjects reports an unreadable root without hiding the others', async (t) => {
  const home = await makeRoot(['api']);
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const { projects, rootErrors } = await listAllProjects([
    { key: 'default', path: home, isDefault: true },
    { key: 'usb', path: '/nonexistent/ccfleet-usb', isDefault: false },
  ]);
  assert.deepEqual(projects.map((p) => p.key), ['api']);
  assert.deepEqual(rootErrors.map((e) => e.root), ['usb']);
});

test('listAllProjects flags projects that map to the same tmux session', async (t) => {
  const home = await makeRoot(['work-api', 'a.b', 'a_b', 'solo']);
  const work = await makeRoot(['api']);
  t.after(() => Promise.all([home, work].map((d) => fs.rm(d, { recursive: true, force: true }))));
  const { projects } = await listAllProjects([
    { key: 'default', path: home, isDefault: true },
    { key: 'work', path: work, isDefault: false },
  ]);
  const conflicts = Object.fromEntries(projects.map((p) => [p.key, p.session_conflict]));
  assert.deepEqual(conflicts, { 'a.b': true, a_b: true, solo: false, 'work-api': true, 'work/api': true });
});

test('listAllProjects leaves a nested root folder out of the outer root', async (t) => {
  const outer = await makeRoot(['api', 'clients', 'holder']);
  await fs.mkdir(path.join(outer, 'clients', 'crm', '.git'), { recursive: true });
  await fs.mkdir(path.join(outer, 'holder', 'inner', 'svc', '.git'), { recursive: true });
  t.after(() => fs.rm(outer, { recursive: true, force: true }));
  const { projects } = await listAllProjects([
    { key: 'default', path: outer, isDefault: true },
    { key: 'clients', path: path.join(outer, 'clients'), isDefault: false },
    { key: 'inner', path: path.join(outer, 'holder', 'inner'), isDefault: false },
  ]);
  assert.deepEqual(projects.map((p) => p.key), ['api', 'clients/crm', 'inner/svc']);
});
