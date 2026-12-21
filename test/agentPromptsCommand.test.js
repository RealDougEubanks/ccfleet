'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runAgentPrompts } = require('../lib/agentPromptsCommand');

async function run(argv, { answer = '', isTerminal = true, exists = true, skipsPermissions = false, settings = {} } = {}) {
  const changes = [];
  const logs = [];
  let out = '';
  const log = (o) => logs.push(o);
  const code = await runAgentPrompts(argv, {
    projectSettings: { listSettings: async () => settings, setAgentPrompts: async (k, on) => { changes.push([k, on]); } },
    keyFor: (root, name) => {
      if (name.includes('/')) throw new Error('invalid project or root name');
      return root ? `${root}/${name}` : name;
    },
    describe: async () => ({ exists, skipsPermissions }),
    isTerminal,
    ask: async () => answer,
    write: (t) => { out += t; },
    logger: { info: log, warn: log },
  });
  return { code, changes, out, logs };
}

test('on needs a terminal and the project name typed back', async () => {
  let r = await run(['on', 'app', '--root', 'work'], { answer: 'app' });
  assert.equal(r.code, 0);
  assert.deepEqual(r.changes, [['work/app', true]]);
  assert.equal(r.logs[0].event, 'agent_prompts_changed');
  r = await run(['on', 'app'], { answer: 'app', isTerminal: false });
  assert.equal(r.code, 1);
  assert.deepEqual(r.changes, []);
  for (const answer of ['', 'yes', 'App']) assert.deepEqual((await run(['on', 'app'], { answer })).changes, []);
});

test('on warns when permission prompts are off and refuses a missing project', async () => {
  assert.match((await run(['on', 'app'], { answer: 'app', skipsPermissions: true })).out, /permission prompts are OFF/);
  assert.deepEqual((await run(['on', 'app'], { answer: 'app', exists: false })).changes, []);
});

test('off works without a terminal and for a project that is gone', async () => {
  assert.deepEqual((await run(['off', 'app'], { isTerminal: false, exists: false })).changes, [['app', false]]);
});

test('list names the projects, and bad arguments print the usage', async () => {
  assert.match((await run(['list'], { settings: { app: { agent_prompts: true }, other: { model: 'x' } } })).out, /^Projects[^]*\bapp\n$/);
  assert.match((await run(['list'])).out, /No project/);
  for (const bad of [[], ['on'], ['maybe', 'app'], ['on', 'app', 'extra'], ['on', 'app', '--root'], ['list', 'app']]) {
    assert.equal((await run(bad)).code, 2, bad.join(' '));
  }
  await assert.rejects(run(['on', '../x']), /invalid/);
});
