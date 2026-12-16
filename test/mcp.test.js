'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { configFromEnv, createClient } = require('../mcp/client');
const { handleMessage } = require('../mcp/server');
const { TOOLS } = require('../mcp/tools');

const quiet = () => {};

function fakeClient(routes) {
  const calls = [];
  const handle = (method) => async (path, body) => {
    calls.push([method, path, body]);
    const key = `${method} ${path.split('?')[0]}`;
    const fn = routes[key];
    if (!fn) throw Object.assign(new Error(`no route ${key}`), { code: 'API' });
    return fn(path, body);
  };
  return { calls, client: { get: handle('GET'), post: handle('POST'), put: handle('PUT'), del: handle('DELETE') } };
}

const call = (name, args, client) => handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, client, quiet);

test('configFromEnv reads the URL, extra headers and basic auth', () => {
  const c = configFromEnv({
    CCFLEET_URL: 'https://fleet.example.com/',
    CCFLEET_HEADERS: '{"CF-Access-Client-Id":"id","CF-Access-Client-Secret":"secret"}',
    CCFLEET_BASIC_AUTH: 'me:pw',
  });
  assert.equal(c.baseUrl, 'https://fleet.example.com');
  assert.equal(c.headers['CF-Access-Client-Id'], 'id');
  assert.equal(c.headers.Authorization, `Basic ${Buffer.from('me:pw').toString('base64')}`);
  assert.equal(c.insecure, false);
  assert.equal(configFromEnv({ CCFLEET_URL: 'http://10.0.0.5:3001', CCFLEET_BASIC_AUTH: 'a:b' }).insecure, true);
  assert.equal(configFromEnv({ CCFLEET_URL: 'http://127.0.0.1:3001', CCFLEET_BASIC_AUTH: 'a:b' }).insecure, false);
});

test('configFromEnv rejects bad configuration', () => {
  const bad = [
    {},
    { CCFLEET_URL: 'ftp://x' },
    { CCFLEET_URL: 'https://u:p@x' },
    { CCFLEET_URL: 'https://x', CCFLEET_HEADERS: 'not json' },
    { CCFLEET_URL: 'https://x', CCFLEET_HEADERS: '["a"]' },
    { CCFLEET_URL: 'https://x', CCFLEET_HEADERS: '{"Bad Name":"v"}' },
    { CCFLEET_URL: 'https://x', CCFLEET_HEADERS: '{"Host":"v"}' },
    { CCFLEET_URL: 'https://x', CCFLEET_HEADERS: '{"X-A":"line\\r\\nInjected: 1"}' },
    { CCFLEET_URL: 'https://x', CCFLEET_HEADERS: '{"X-A":5}' },
    { CCFLEET_URL: 'https://x', CCFLEET_BASIC_AUTH: 'nocolon' },
    { CCFLEET_URL: 'https://x', CCFLEET_TIMEOUT_MS: '5' },
  ];
  for (const env of bad) assert.throws(() => configFromEnv(env), { code: 'CONFIG' }, JSON.stringify(env));
});

test('client sends headers and JSON, and maps errors', async () => {
  const seen = [];
  const responses = [
    new Response(JSON.stringify({ ok: 1 }), { status: 200 }),
    new Response(JSON.stringify({ error: 'project not found' }), { status: 404 }),
    new Response('', { status: 302, headers: { Location: 'https://login' } }),
    new Response('<html>', { status: 200 }),
    new Response(JSON.stringify({ error: 'no' }), { status: 403 }),
  ];
  const fetchImpl = async (url, opts) => { seen.push([url, opts]); return responses.shift(); };
  const client = createClient({ baseUrl: 'https://h', headers: { 'X-Key': 'k' }, timeoutMs: 1000 }, fetchImpl);
  assert.deepEqual(await client.post('/api/x', { a: 1 }), { ok: 1 });
  assert.equal(seen[0][0], 'https://h/api/x');
  assert.equal(seen[0][1].headers['X-Key'], 'k');
  assert.equal(seen[0][1].headers['Content-Type'], 'application/json');
  assert.equal(seen[0][1].redirect, 'manual');
  await assert.rejects(client.get('/api/x'), { code: 'API', status: 404, message: 'project not found' });
  await assert.rejects(client.get('/api/x'), { code: 'AUTH' });
  await assert.rejects(client.get('/api/x'), { code: 'BAD_RESPONSE' });
  await assert.rejects(client.get('/api/x'), { code: 'AUTH', status: 403 });
  await assert.rejects(client.get('/other'), { code: 'INTERNAL' });
});

test('client reports timeouts and unreachable hosts', async () => {
  const timeout = createClient({ baseUrl: 'https://h', timeoutMs: 1000 }, async () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); });
  await assert.rejects(timeout.get('/api/x'), { code: 'TIMEOUT' });
  const down = createClient({ baseUrl: 'https://h', timeoutMs: 1000 }, async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); });
  await assert.rejects(down.get('/api/x'), { code: 'UNREACHABLE', message: /ECONNREFUSED/ });
});

test('initialize, ping, tools/list and unknown methods', async () => {
  const init = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, {}, quiet);
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.deepEqual(init.result.capabilities, { tools: {} });
  const newer = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2099-01-01' } }, {}, quiet);
  assert.equal(newer.result.protocolVersion, '2025-06-18');
  assert.deepEqual((await handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' }, {}, quiet)).result, {});
  const list = await handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, {}, quiet);
  assert.equal(list.result.tools.length, TOOLS.length);
  assert.ok(list.result.tools.every((t) => t.inputSchema.type === 'object' && !t.inputSchema.$schema));
  assert.equal(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, {}, quiet), null);
  assert.equal((await handleMessage({ jsonrpc: '2.0', id: 4, method: 'nope' }, {}, quiet)).error.code, -32601);
  assert.equal((await handleMessage({ id: 5, method: 'ping' }, {}, quiet)).error.code, -32600);
  assert.equal((await handleMessage(null, {}, quiet)).error.code, -32600);
});

test('tools/call validates arguments before calling ccfleet', async () => {
  const { calls, client } = fakeClient({});
  let r = await call('kill_session', { name: 'app' }, client);
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /confirm/);
  r = await call('start_session', { name: '', extra: 1 }, client);
  assert.equal(r.result.isError, true);
  r = await call('delete_schedule', { name: 'app', id: '../../x', confirm: true }, client);
  assert.equal(r.result.isError, true);
  assert.equal(calls.length, 0);
  assert.equal((await call('no_such_tool', {}, client)).error.code, -32602);
});

test('tools call the right endpoints', async () => {
  const { calls, client } = fakeClient({
    'GET /api/projects': () => ({ projects: [{ name: 'app', root: 'work', key: 'work/app', session_name: 'work-app', session_conflict: false }], root_errors: [] }),
    'GET /api/sessions': () => ({ sessions: [{ key: 'work/app', project_name: 'app', root: 'work', session_name: 'work-app', activity: { state: 'idle' } }] }),
    'DELETE /api/sessions/work-app': () => null,
    'PUT /api/projects/app/autostart': () => ({ projects: ['work/app'] }),
    'POST /api/projects/app/schedules': (_p, body) => ({ id: 'abcabcabcabc', ...body }),
    'POST /api/projects/app/rename': (_p, body) => ({ project_name: body.new_name }),
  });
  let r = await call('list_projects', { query: 'AP' }, client);
  assert.deepEqual(JSON.parse(r.result.content[0].text).projects[0], { name: 'app', root: 'work', session_name: 'work-app', running: true, name_clash: false });
  r = await call('kill_session', { name: 'app', root: 'work', confirm: true }, client);
  assert.deepEqual(JSON.parse(r.result.content[0].text), { killed: 'work-app' });
  await call('set_start_at_boot', { name: 'app', root: 'work', enabled: true }, client);
  assert.deepEqual(calls.at(-1), ['PUT', '/api/projects/app/autostart?root=work', { enabled: true }]);
  await call('create_schedule', { name: 'app', root: 'work', cron: '0 9 * * *', prompt: 'hi' }, client);
  assert.deepEqual(calls.at(-1), ['POST', '/api/projects/app/schedules?root=work', { cron: '0 9 * * *', prompt: 'hi' }]);
  assert.equal((await call('rename_project', { name: 'app', new_name: 'app2' }, client)).result.isError, true);
  await call('rename_project', { name: 'app', root: 'work', new_name: 'app2', confirm: true }, client);
  assert.deepEqual(calls.at(-1), ['POST', '/api/projects/app/rename?root=work', { new_name: 'app2', update_claude_name: undefined, stop_session: undefined }]);
  r = await call('kill_session', { name: 'ghost', confirm: true }, client);
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /no project "ghost"/);
});
