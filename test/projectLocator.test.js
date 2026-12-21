'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createProjectLocator, projectKeyForDir } = require('../lib/projectLocator');
const { tempDir } = require('./helpers');

const env = { GIT_ROOT: process.env.GIT_ROOT, CCFLEET_ROOTS: process.env.CCFLEET_ROOTS };
let dir;

before(() => {
  dir = tempDir('locate');
  for (const d of ['real/app/src', 'real/clients/site', 'real/bad name', 'elsewhere']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'));
  process.env.GIT_ROOT = path.join(dir, 'link');
  process.env.CCFLEET_ROOTS = `clients=${dir}/link/clients,gone=${dir}/missing`;
});

after(() => {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a real path maps to a project under a symlinked root', async () => {
  assert.equal(await projectKeyForDir(path.join(dir, 'real/app')), 'app');
  assert.equal(await projectKeyForDir(path.join(dir, 'real/app/src')), 'app');
  assert.equal(await projectKeyForDir(path.join(dir, 'real/app/../../elsewhere')), null);
});

test('the innermost root owns a folder', async () => {
  assert.equal(await projectKeyForDir(path.join(dir, 'real/clients/site')), 'clients/site');
});

test('folders outside every project give null', async () => {
  for (const d of ['real', 'real/clients', 'real/bad name', 'elsewhere']) {
    assert.equal(await projectKeyForDir(path.join(dir, d)), null, d);
  }
});

test('a session keeps its project when Claude changes folder, until it starts again', async () => {
  const locate = createProjectLocator();
  const at = (cwd, isStart = false) => locate({ sessionId: 's', cwd: path.join(dir, cwd), isStart });
  assert.equal(await at('elsewhere'), null);
  assert.equal(await at('real/app'), 'app');
  assert.equal(await at('elsewhere'), 'app');
  assert.equal(await at('real/clients/site'), 'app');
  assert.equal(await at('real/clients/site', true), 'clients/site');
  assert.equal(await at('elsewhere', true), 'clients/site');
});
