'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { applyTurnRecord, createTurnReader, isTurnOver, newTurn, openMarker } = require('../lib/agentTurn');

const ID = 'ab'.repeat(16);
const user = (content, extra = {}) => ({ type: 'user', message: { role: 'user', content }, ...extra });
const said = (id, stop, blocks, extra = {}) => ({ type: 'assistant', message: { id, stop_reason: stop, content: blocks }, ...extra });
const text = (t) => ({ type: 'text', text: t });
const sent = user(`${openMarker(ID)} This was sent by ... Message: do it`);
const duration = { type: 'system', subtype: 'turn_duration' };

function run(...records) {
  const turn = newTurn(ID);
  for (const r of records) applyTurnRecord(turn, r);
  return turn;
}

test('nothing before the message counts, even a finished turn', () => {
  const t = run(user('earlier'), said('m0', 'end_turn', [text('old answer')]), duration);
  assert.equal(t.pickedUp, false);
  assert.equal(isTurnOver(t, 'idle'), false);
  assert.equal(t.reply, '');
});

test('the reply is the last message of the turn, without tools, thinking or subagents', () => {
  const t = run(
    sent,
    said('m1', 'tool_use', [text('Let me look.'), { type: 'tool_use', name: 'Bash' }]),
    user([{ type: 'tool_result', content: 'TOOL OUTPUT' }]),
    said('s1', 'end_turn', [text('subagent text')], { isSidechain: true }),
    said('m2', 'end_turn', [{ type: 'thinking', thinking: 'hmm' }]),
    said('m2', 'end_turn', [text('Part one')]),
    said('m2', 'end_turn', [text('Part two')]),
    duration,
  );
  assert.equal(t.reply, 'Part one\nPart two');
  assert.equal(t.confirmed, true);
  assert.equal(isTurnOver(t, 'working'), true);
});

test('a turn between tool calls is not over', () => {
  const t = run(sent, said('m1', 'tool_use', [{ type: 'tool_use' }]));
  assert.equal(isTurnOver(t, 'idle'), false);
  applyTurnRecord(t, user([{ type: 'tool_result', content: 'x' }]));
  assert.equal(isTurnOver(t, 'idle'), false);
});

test('an unrecorded end needs claude to have stopped working', () => {
  const t = run(sent, said('m1', 'end_turn', [text('done')]));
  assert.equal(isTurnOver(t, 'working'), false);
  assert.equal(isTurnOver(t, 'idle'), true);
});

test('the next prompt closes the turn, and its answer is not mixed in', () => {
  const t = run(sent, said('m1', 'end_turn', [text('mine')]), user('and now this'), said('m2', 'end_turn', [text('not mine')]));
  assert.equal(t.reply, 'mine');
  assert.equal(isTurnOver(t, 'working'), true);
});

test('a finished background task reopens the turn', () => {
  const t = run(sent, said('m1', 'end_turn', [text('started it')]), duration, user('<task-notification>x</task-notification>'));
  assert.equal(isTurnOver(t, 'working'), false);
  applyTurnRecord(t, said('m2', 'end_turn', [text('result')]));
  assert.equal(t.reply, 'result');
});

test('interruptions and API errors are flagged', () => {
  const stopped = run(sent, said('m1', 'tool_use', [text('on it')]), user([text('[Request interrupted by user]')]));
  assert.equal(stopped.interrupted, true);
  assert.equal(isTurnOver(stopped, 'idle'), true);
  assert.equal(run(sent, said('m1', 'stop_sequence', [text('API Error')], { isApiErrorMessage: true })).apiError, true);
});

test('only a prompt that starts with this id matches', () => {
  assert.equal(run(user(`look: ${openMarker(ID)}`)).pickedUp, false);
  assert.equal(run(user([{ type: 'tool_result', content: openMarker(ID) }])).pickedUp, false);
  assert.equal(run(user(openMarker('cd'.repeat(16)))).pickedUp, false);
  assert.equal(run({ ...sent, isSidechain: true }).pickedUp, false);
  assert.equal(run(null, 'x', {}, { type: 'user' }, user([null])).pickedUp, false);
});

test('a message claude took for a paste still matches', () => {
  assert.equal(run(user(`\n\n<pasted_content id="7ab7">\n${sent.message.content}\n</pasted_content id="7ab7">\n`)).pickedUp, true);
});

test('a huge reply is capped but its size is kept', () => {
  const t = run(sent, said('m1', 'end_turn', [text('x'.repeat(150000))]));
  assert.equal(t.reply.length, 100000);
  assert.equal(t.replyChars, 150000);
});

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccfleet-turn-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('the reader follows a growing file, skips bad lines and ignores old conversations', async () => {
  const at = new Date().toISOString();
  const old = path.join(dir, '11111111-1111-1111-1111-111111111111.jsonl');
  const live = path.join(dir, '22222222-2222-2222-2222-222222222222.jsonl');
  fs.writeFileSync(old, `${JSON.stringify(sent)}\n`);
  fs.utimesSync(old, 1000, 1000);
  fs.writeFileSync(live, `${JSON.stringify(user('hi'))}\n`);
  const reader = createTurnReader(dir, { id: ID, at });
  assert.equal((await reader.poll()).pickedUp, false);
  fs.appendFileSync(live, `not json ${ID}\n${JSON.stringify(sent)}\n`);
  assert.equal((await reader.poll()).pickedUp, true);
  const line = JSON.stringify(said('m1', 'end_turn', [text('héllo')]));
  fs.appendFileSync(live, line.slice(0, 40));
  assert.equal((await reader.poll()).ended, false);
  fs.appendFileSync(live, `${line.slice(40)}\n`);
  assert.equal((await reader.poll()).reply, 'héllo');
  assert.equal((await createTurnReader(path.join(dir, 'missing'), { id: ID, at }).poll()).pickedUp, false);
});
