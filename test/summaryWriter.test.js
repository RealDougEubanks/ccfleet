'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tempDir } = require('./helpers');
const { childEnv, createSummaryWriter, parseReply } = require('../lib/summaryWriter');

const out = (structured, extra = {}) => JSON.stringify({ is_error: false, structured_output: structured, ...extra });
const input = { projects: [{ project: 'app', turns: [{ asked: 'go', reply: 'Done.' }] }] };

test('returns the text for projects in the input and drops the rest', () => {
  const r = parseReply(out({
    headline: 'A quiet\nnight.',
    projects: [{ project: 'app', did: 'Fixed it.\u202e', needs: null }, { project: 'app', did: 'Again.', needs: null }, { project: 'evil', did: 'x', needs: 'y' }],
  }), ['app']);
  assert.equal(r.headline, 'A quiet night.');
  assert.deepEqual([...r.projects], [['app', { did: 'Fixed it.', needs: null }]]);
});

test('text is cut to its limit', () => {
  const r = parseReply(out({ headline: 'h'.repeat(9000), projects: [{ project: 'app', did: 'd'.repeat(9000), needs: 'n'.repeat(9000) }] }), ['app']);
  assert.deepEqual([r.headline.length, r.projects.get('app').did.length, r.projects.get('app').needs.length], [500, 500, 300]);
});

test('unusable answers are refused with a code', () => {
  for (const bad of ['', 'hello', out(undefined), out({ headline: 'x' }), out({ headline: '', projects: [] }), out({ headline: 'x', projects: [{ project: 'app' }] })]) {
    assert.throws(() => parseReply(bad, ['app']), { code: 'SUMMARY_BAD_REPLY' }, bad);
  }
  for (const bad of ['null', out({ headline: 'x', projects: [] }, { is_error: true })]) {
    assert.throws(() => parseReply(bad, ['app']), { code: 'SUMMARY_CLAUDE_FAILED' }, bad);
  }
});

test('ccfleet\'s own settings are not passed on', () => {
  assert.deepEqual(childEnv({ PATH: '/bin', HOME: '/h', BASIC_AUTH_PASS: 'x', CCFLEET_ALERT_TOKEN: 'x', CCFLEET_PEER_HEADERS: 'x' }), { PATH: '/bin', HOME: '/h' });
});

// Puts a stand-in for claude first on the PATH.
async function withClaude(script, fn) {
  const dir = tempDir('claude');
  const saved = { PATH: process.env.PATH, CCFLEET_STATE_DIR: process.env.CCFLEET_STATE_DIR };
  if (script) fs.writeFileSync(path.join(dir, 'claude'), `#!${process.execPath}\n${script}`, { mode: 0o755 });
  process.env.PATH = script ? `${dir}:${saved.PATH}` : dir;
  process.env.CCFLEET_STATE_DIR = dir;
  try {
    return await fn(dir);
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.CCFLEET_STATE_DIR === undefined) delete process.env.CCFLEET_STATE_DIR;
    else process.env.CCFLEET_STATE_DIR = saved.CCFLEET_STATE_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('claude gets the input on stdin, with no tools, hooks, MCP servers or saved session', async () => {
  await withClaude(`
    const text = require('fs').readFileSync(0, 'utf8');
    require('fs').writeFileSync('seen.json', JSON.stringify({ args: process.argv.slice(2), text }));
    console.log(JSON.stringify({ structured_output: { headline: 'Hi.', projects: [{ project: 'app', did: 'Did it.', needs: 'Merge it.' }] } }));
  `, async (dir) => {
    const r = await createSummaryWriter({ model: 'sonnet' })(input);
    assert.deepEqual(r.projects.get('app'), { did: 'Did it.', needs: 'Merge it.' });
    const { args, text } = JSON.parse(fs.readFileSync(path.join(dir, 'seen.json'), 'utf8'));
    assert.deepEqual(JSON.parse(text), input);
    assert.equal(args[args.indexOf('--tools') + 1], '');
    for (const flag of ['-p', '--safe-mode', '--strict-mcp-config', '--no-session-persistence']) assert.ok(args.includes(flag), flag);
    assert.ok(!args.some((a) => a.includes('Done.')));
  });
});

test('a failing or missing claude is reported with a code', async () => {
  await withClaude('process.exit(3);', () => assert.rejects(createSummaryWriter({ model: 'sonnet' })(input), { code: 'SUMMARY_CLAUDE_FAILED' }));
  await withClaude(null, () => assert.rejects(createSummaryWriter({ model: 'sonnet' })(input), { code: 'SUMMARY_CLAUDE_MISSING' }));
});
