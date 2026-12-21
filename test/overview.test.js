'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createOverview, startOfDay } = require('../lib/overview');
const transcript = require('../lib/transcript');
const { fakeLogger, tempDir } = require('./helpers');

const savedHome = process.env.HOME;
const NOW = Date.now();
const CONV = '11111111-2222-3333-4444-555555555555';
let home;
let projectDir;
let history;

before(() => {
  home = tempDir('overview');
  process.env.HOME = home;
  projectDir = path.join(home, 'git', 'app');
  fs.mkdirSync(projectDir, { recursive: true });
  history = transcript.historyDir(projectDir);
  const agents = path.join(history, CONV, 'subagents');
  fs.mkdirSync(agents, { recursive: true });
  const reply = (id, tokens, at, extra = {}) => JSON.stringify({ type: 'assistant', timestamp: new Date(at).toISOString(), message: { id, content: [], usage: { output_tokens: tokens } }, ...extra });
  const from = startOfDay(NOW);
  fs.writeFileSync(path.join(history, `${CONV}.jsonl`), [
    reply('old', 1000, from - 60 * 60 * 1000), reply('a', 5, NOW), reply('a', 5, NOW), reply('b', 7, NOW),
    JSON.stringify({ type: 'pr-link', prUrl: 'https://github.com/o/r/pull/9', prNumber: 9 }), '',
  ].join('\n'));
  for (const [id, meta] of [['aa', {}], ['bb', { finished: true }], ['cc', {}]]) {
    fs.writeFileSync(path.join(agents, `agent-${id}.meta.json`), JSON.stringify(meta));
    fs.writeFileSync(path.join(agents, `agent-${id}.jsonl`), `${reply(id, 100, NOW, { isSidechain: true })}\n`);
  }
  const stale = new Date(NOW - 60 * 60 * 1000);
  fs.utimesSync(path.join(agents, 'agent-cc.jsonl'), stale, stale);
});

after(() => {
  process.env.HOME = savedHome;
  fs.rmSync(home, { recursive: true, force: true });
});

const session = (key, state, extra = {}) => ({
  key, project_name: key, root: 'default', session_name: key, last_activity_at: null, activity: { state, reason: null, detail: null, since: null }, ...extra,
});

function setup(sessions, { events = [], prs = [] } = {}) {
  const calls = { sessions: 0, links: [] };
  const overview = createOverview({
    sessions: async () => { calls.sessions += 1; return sessions; },
    projectForKey: (key) => ({ key, dir: key === 'app' ? projectDir : path.join(home, 'git', 'none'), root: { path: path.join(home, 'git') } }),
    prStatuses: (links) => { calls.links.push(...links); return prs; },
    history: async () => ({ events }),
    logger: fakeLogger(),
    now: () => NOW,
  });
  return { calls, overview };
}

test('running subagents leave out finished and long quiet ones', async () => {
  assert.equal(await transcript.countRunningAgents(history, CONV, NOW), 1);
  assert.equal(await transcript.countRunningAgents(history, 'missing', NOW), 0);
});

test('output tokens count today only, once per reply, subagents included', async () => {
  const used = await transcript.outputTokensSince(history, projectDir, startOfDay(NOW));
  // The quiet subagent's file may have been last written before midnight.
  assert.ok([212, 312].includes(used.tokens), String(used.tokens));
  assert.equal(used.partial, false);
});

test('lights are in name order with counts, subagents and pull requests', async () => {
  const prs = [{ number: 9, url: 'https://github.com/o/r/pull/9', status: { number: 9, state: 'open', checks: { passed: 1, failed: 0, pending: 0 } } }];
  const { calls, overview } = setup([session('zed', 'needs_input'), session('app', 'idle')], { prs });
  const { lights, counts } = await overview.lights();
  assert.deepEqual(lights.map((l) => [l.key, l.color]), [['app', 'yellow'], ['zed', 'red']]);
  assert.equal(lights[0].pull_request.number, 9);
  assert.deepEqual(calls.links.map((l) => l.number), [9]);
  assert.deepEqual(counts, { red: 1, yellow: 1, green: 0, off: 0 });
  assert.equal((await setup([session('app', 'working')]).overview.lights()).lights[0].subagents, 1);
});

test('parallel and repeated requests share one read', async () => {
  const { calls, overview } = setup([session('zed', 'idle')]);
  await Promise.all([overview.lights(), overview.lights()]);
  await overview.lights();
  assert.equal(calls.sessions, 1);
  overview.changed();
  await overview.lights();
  assert.equal(calls.sessions, 2);
});

test('the day joins events, tokens, awards and schedules', async () => {
  const at = (ms) => new Date(startOfDay(NOW) + ms).toISOString();
  const base = { project: 'app', claude_session_id: 's', reason: null };
  // Newest first, as the store returns them.
  const events = [{ ...base, type: 'turn_finished', at: at(5000) }, { ...base, type: 'turn_started', at: at(0) }];
  const day = await setup([session('app', 'idle')], { events }).overview.day();
  assert.equal(day.projects[0].working_ms, 5000);
  assert.equal(day.awards[0].id, 'longest_turn');
  assert.equal(day.tokens[0].project, 'app');
  assert.deepEqual(day.schedules, { ran: 0, failed: 0, skipped: 0 });
});
