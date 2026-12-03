'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const t = require('../lib/transcript');

const PROJECT = '/work/app';
let tmp;

before(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ccfleet-transcript-')); });
after(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

const at = (s) => `2026-12-01T10:00:${String(s).padStart(2, '0')}.000Z`;
const assistant = (s, id, content, usage) => ({
  type: 'assistant', timestamp: at(s), message: { id, model: 'claude-opus-5-5', content, usage },
});
const user = (s, content, extra = {}) => ({ type: 'user', timestamp: at(s), message: { content }, ...extra });
const jsonl = (records) => `${records.map((r) => JSON.stringify(r)).join('\n')}\n`;

function apply(records, opts) {
  const state = t.emptyState();
  for (const r of records) t.applyRecord(state, r, PROJECT, opts);
  return state;
}

test('applyRecord counts usage once per message id', () => {
  const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 7 };
  const s = apply([
    assistant(1, 'm1', [{ type: 'text', text: 'hi' }], usage),
    assistant(2, 'm1', [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } }], usage),
    assistant(3, 'm2', [], { input_tokens: 1, output_tokens: -4, cache_read_input_tokens: 'x' }),
  ]);
  assert.deepEqual(s.usage, { input: 11, output: 5, cacheRead: 100, cacheCreation: 7 });
  assert.equal(s.model, 'claude-opus-5-5');
  assert.equal(s.startedAt, at(1));
  assert.equal(s.lastAt, at(3));
});

test('applyRecord keeps main and sidechain records apart', () => {
  const side = assistant(1, 'm1', [{ type: 'text', text: 'from agent' }], { output_tokens: 3 });
  side.isSidechain = true;
  assert.equal(apply([side]).events.length, 0);
  assert.equal(apply([side], { sidechain: true }).events[0].text, 'from agent');
});

test('applyRecord attributes failed tool results to the tool call', () => {
  const s = apply([
    assistant(1, 'm1', [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { description: 'Run tests', command: 'npm test' } }]),
    user(2, [{ type: 'tool_result', tool_use_id: 'tu1', is_error: true, content: [{ type: 'text', text: 'exit 1\nmore' }] }]),
    user(3, [{ type: 'tool_result', tool_use_id: 'unknown', is_error: true, content: 'boom' }]),
    user(4, [{ type: 'tool_result', tool_use_id: 'tu1', content: 'fine' }]),
  ]);
  assert.equal(s.errors, 2);
  assert.equal(s.toolCalls, 1);
  assert.deepEqual(s.events.map((e) => [e.kind, e.text]), [
    ['tool', 'Bash Run tests'],
    ['error', 'Bash Run tests failed: exit 1'],
    ['error', 'tool call failed: boom'],
  ]);
});

test('applyRecord skips meta records, compact summaries and tagged command text', () => {
  const s = apply([
    user(1, 'real prompt'),
    user(2, '<command-name>/clear</command-name>'),
    user(3, 'injected', { isMeta: true }),
    user(4, 'summary', { isCompactSummary: true }),
    user(5, [{ type: 'text', text: '  <local-command-stdout>x' }, { type: 'text', text: 'second prompt' }]),
  ]);
  assert.deepEqual(s.events.map((e) => e.text), ['real prompt', 'second prompt']);
});

test('applyRecord reads titles, mode and PR links and ignores bad values', () => {
  const s = apply([
    { type: 'ai-title', aiTitle: 'Fix login' },
    { type: 'custom-title', customTitle: 'Mine' },
    { type: 'permission-mode', permissionMode: 'plan' },
    { type: 'last-prompt', lastPrompt: 42 },
    { type: 'pr-link', prUrl: 'https://github.com/o/r/pull/3', prNumber: 3 },
    { type: 'pr-link', prUrl: 'https://github.com/o/r/pull/3', prNumber: 3 },
    { type: 'pr-link', prUrl: 'javascript:alert(1)', prNumber: 4 },
    null, 'string', { type: 'assistant', timestamp: 'not a date', message: null },
  ]);
  assert.equal(s.aiTitle, 'Fix login');
  assert.equal(s.title, 'Mine');
  assert.equal(s.permissionMode, 'plan');
  assert.equal(s.lastPrompt, null);
  assert.deepEqual(s.prLinks, [{ number: 3, url: 'https://github.com/o/r/pull/3' }]);
  assert.equal(s.startedAt, null);
});

test('applyRecord bounds event count and text length and strips control characters', () => {
  const records = [];
  for (let i = 0; i < t.MAX_EVENTS + 20; i++) records.push(user(1, `p${i} \u001b[31m${'x'.repeat(500)}`));
  const s = apply(records);
  assert.equal(s.events.length, t.MAX_EVENTS);
  assert.ok(s.events[0].text.startsWith('p20 '));
  assert.ok(s.events.every((e) => e.text.length <= t.MAX_TEXT_LENGTH));
  // eslint-disable-next-line no-control-regex -- checking control characters are gone
  assert.ok(s.events.every((e) => !/[\u0000-\u001f]/.test(e.text)));
});

test('toolLabel shows a short summary and never the full input', () => {
  assert.equal(t.toolLabel('Edit', { file_path: '/work/app/lib/a.js', old_string: 'secret' }, PROJECT), 'Edit lib/a.js');
  assert.equal(t.toolLabel('Read', { file_path: '/etc/hosts' }, PROJECT), 'Read /etc/hosts');
  assert.equal(t.toolLabel('Read', { file_path: path.join(os.homedir(), 'notes.md') }, PROJECT), `Read ~${path.sep}notes.md`);
  assert.equal(t.toolLabel('Bash', { command: 'echo one\necho two' }, PROJECT), 'Bash echo one');
  assert.equal(t.toolLabel('mcp__github__create_issue', { body: 'x' }, PROJECT), 'github: create_issue');
  assert.equal(t.toolLabel('Grep', null, PROJECT), 'Grep');
  assert.equal(t.toolLabel(undefined, undefined), 'tool');
});

test('readTranscript reads only appended lines and handles torn writes', async () => {
  const file = path.join(tmp, 'a.jsonl');
  await fs.writeFile(file, jsonl([user(1, 'one')]) + '{"type":"user","timestamp":"');
  let r = await t.readTranscript(file, PROJECT);
  assert.deepEqual(r.state.events.map((e) => e.text), ['one']);
  // Finish the torn line and add another.
  await fs.appendFile(file, `${at(2)}","message":{"content":"two"}}\n${JSON.stringify(user(3, 'three'))}\nnot json\n`);
  r = await t.readTranscript(file, PROJECT);
  assert.deepEqual(r.state.events.map((e) => e.text), ['one', 'two', 'three']);
  assert.equal(r.partial, false);
});

test('readTranscript starts over when the file is replaced or truncated', async () => {
  const file = path.join(tmp, 'b.jsonl');
  await fs.writeFile(file, jsonl([user(1, 'old one'), user(2, 'old two')]));
  await t.readTranscript(file, PROJECT);
  await fs.writeFile(file, jsonl([user(3, 'new')]));
  const r = await t.readTranscript(file, PROJECT);
  assert.deepEqual(r.state.events.map((e) => e.text), ['new']);
});

test('readTranscript skips lines over the size limit', async () => {
  const file = path.join(tmp, 'c.jsonl');
  const huge = JSON.stringify(user(1, 'x'.repeat(3 * 1024 * 1024)));
  await fs.writeFile(file, `${huge}\n${JSON.stringify(user(2, 'after'))}\n`);
  const r = await t.readTranscript(file, PROJECT);
  assert.deepEqual(r.state.events.map((e) => e.text), ['after']);
});

test('readTranscript rejects a missing file', async () => {
  await assert.rejects(t.readTranscript(path.join(tmp, 'missing.jsonl'), PROJECT), { code: 'ENOENT' });
});

test('listConversations lists session files newest first and ignores others', async () => {
  const dir = path.join(tmp, 'hist');
  await fs.mkdir(dir);
  const older = '11111111-1111-1111-1111-111111111111';
  const newer = '22222222-2222-2222-2222-222222222222';
  await fs.writeFile(path.join(dir, `${older}.jsonl`), jsonl([{ type: 'ai-title', aiTitle: 'Older work' }]));
  await fs.writeFile(path.join(dir, `${newer}.jsonl`), '');
  await fs.writeFile(path.join(dir, 'notes.jsonl'), '');
  await fs.mkdir(path.join(dir, `${newer}`));
  await fs.utimes(path.join(dir, `${older}.jsonl`), new Date(1000), new Date(1000));
  const list = await t.listConversations(dir);
  assert.deepEqual(list.map((c) => c.id), [newer, older]);
  assert.equal(await t.conversationTitle(list[1]), 'Older work');
  assert.equal(await t.conversationTitle(list[0]), null);
  assert.deepEqual(await t.listConversations(path.join(tmp, 'nope')), []);
});

test('listAgents reports status, steps and tokens from subagent files', async () => {
  const conv = path.join(tmp, 'conv');
  const sub = path.join(conv, 'subagents');
  await fs.mkdir(sub, { recursive: true });
  const side = (r) => ({ ...r, isSidechain: true });
  await fs.writeFile(path.join(sub, 'agent-a1.meta.json'), JSON.stringify({ agentType: 'Explore', name: 'scout', description: 'find routes' }));
  await fs.writeFile(path.join(sub, 'agent-a1.jsonl'), jsonl([
    side(assistant(5, 'm1', [{ type: 'tool_use', id: 't1', name: 'Grep', input: { pattern: 'app.get' } }], { input_tokens: 4, output_tokens: 2, cache_read_input_tokens: 10 })),
    side(user(6, [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'no match' }])),
  ]));
  await fs.writeFile(path.join(sub, 'agent-b2.meta.json'), JSON.stringify({ agentType: 'Plan', finished: true }));
  await fs.writeFile(path.join(sub, 'agent-c3.meta.json'), '{not json');
  await fs.writeFile(path.join(sub, 'agent-BAD!.meta.json'), '{}');

  const running = await t.listAgents(conv, PROJECT, { sessionRunning: true });
  assert.deepEqual(running.map((a) => [a.id, a.status]), [['a1', 'running'], ['b2', 'finished']]);
  const a = running[0];
  assert.equal(a.name, 'scout');
  assert.equal(a.tool_calls, 1);
  assert.equal(a.errors, 1);
  assert.deepEqual(a.tokens, { input: 14, output: 2 });
  assert.deepEqual(a.steps.map((s) => s.kind), ['error', 'tool']);
  assert.equal(a.last_action, 'Grep app.get failed: no match');

  const stopped = await t.listAgents(conv, PROJECT, { sessionRunning: false });
  assert.equal(stopped.find((x) => x.id === 'a1').status, 'stopped');
  assert.deepEqual(await t.listAgents(path.join(tmp, 'none'), PROJECT, { sessionRunning: true }), []);
});
