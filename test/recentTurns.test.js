'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tempDir } = require('./helpers');
const { MAX_TURNS, recentTurns } = require('../lib/recentTurns');

const FROM = Date.parse('2026-12-21T22:00:00Z');
const at = (min) => new Date(FROM + min * 60000).toISOString();
const user = (min, content, extra = {}) => ({ type: 'user', timestamp: at(min), message: { content }, ...extra });
const reply = (min, text, extra = {}) => ({ type: 'assistant', timestamp: at(min), message: { content: [{ type: 'text', text }] }, ...extra });
const tool = (min) => ({ type: 'assistant', timestamp: at(min), message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } });

let dir;
beforeEach(() => { dir = tempDir('turns'); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function write(records, n = 1) {
  const lines = records.map((r) => (typeof r === 'string' ? r : JSON.stringify(r)));
  fs.writeFileSync(path.join(dir, `00000000-0000-4000-8000-00000000000${n}.jsonl`), `${lines.join('\n')}\n`);
}

test('keeps the prompt and the last text of each turn since the given time', async () => {
  write([
    user(-60, 'old'), reply(-59, 'old answer'),
    user(1, 'fix the bug'), reply(2, 'Looking.'), tool(3), user(4, [{ type: 'tool_result', content: 'x' }]), reply(5, 'Fixed.'),
    user(10, 'and the tests?'), tool(11),
  ]);
  assert.deepEqual(await recentTurns(dir, FROM), [{ asked: 'fix the bug', reply: 'Fixed.' }, { asked: 'and the tests?', reply: null }]);
});

test('a turn that began earlier is kept without its prompt', async () => {
  write([user(-5, 'long job'), reply(3, 'Done at last.')]);
  assert.deepEqual(await recentTurns(dir, FROM), [{ asked: null, reply: 'Done at last.' }]);
});

test('commands, notifications, subagents, bad lines and odd records are not turns', async () => {
  write([
    user(1, 'go'), user(2, '<task-notification>done</task-notification>'), user(3, '[Request interrupted by user]'),
    user(4, 'sub', { isSidechain: true }), reply(5, 'sub answer', { isSidechain: true }), user(6, 'injected', { isMeta: true }),
    '{"torn', 'null', '7', { type: 'assistant' }, { type: 'user', timestamp: 'x' }, reply(7, 'Finished.'),
  ]);
  assert.deepEqual(await recentTurns(dir, FROM), [{ asked: 'go', reply: 'Finished.' }]);
});

test('long text is cut and only the last turns are kept, across conversations', async () => {
  write(Array.from({ length: 5 }, (_, i) => [user(i, `a${i}`), reply(i, 'x'.repeat(5000))]).flat(), 1);
  write(Array.from({ length: 5 }, (_, i) => [user(20 + i, `b${i}`), reply(20 + i, 'ok')]).flat(), 2);
  const turns = await recentTurns(dir, FROM);
  assert.equal(turns.length, MAX_TURNS);
  assert.deepEqual(turns.map((t) => t.asked), ['a4', 'b0', 'b1', 'b2', 'b3', 'b4']);
  assert.equal(turns[0].reply.length, 1200);
});

test('a project without conversations has no turns', async () => {
  assert.deepEqual(await recentTurns(path.join(dir, 'none'), FROM), []);
});
