'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const fsSync = require('fs');
const os = require('os');
const path = require('path');

// Must be set synchronously before server.js is required — it reads these at
// module-load time.
const tmpGitRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), 'ccfleet-srv-'));
process.env.GIT_ROOT = tmpGitRoot;
process.env.REMOTE_CONTROL_PREFIX = 'TestHost';
// Keep autostart writes away from the developer's real state directory.
const tmpStateDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'ccfleet-srv-state-'));
process.env.CCFLEET_STATE_DIR = tmpStateDir;
delete process.env.BASIC_AUTH_USER;
delete process.env.BASIC_AUTH_PASS;

const app = require('../server');

let server;
let base;

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.close();
  await fs.rm(tmpGitRoot, { recursive: true, force: true });
  await fs.rm(tmpStateDir, { recursive: true, force: true });
});

function get(url, headers = {}) {
  return fetch(`${base}${url}`, { headers });
}

function post(url, body, extraHeaders = {}, method = 'POST') {
  return fetch(`${base}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function del(url) {
  return fetch(`${base}${url}`, { method: 'DELETE' });
}

// ---- health endpoints -------------------------------------------------------

test('GET /healthz returns 200 ok', async () => {
  const res = await get('/healthz');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: 'ok' });
});

test('GET /health returns status and checks', async () => {
  const res = await get('/health');
  const body = await res.json();
  assert.ok(['ok', 'degraded', 'fail'].includes(body.status), `unexpected status: ${body.status}`);
  assert.ok(typeof body.checks === 'object');
  assert.ok(typeof body.checked_at === 'string');
});

test('GET /readyz returns 200 or 503', async () => {
  const res = await get('/readyz');
  assert.ok([200, 503].includes(res.status));
});

// ---- security headers -------------------------------------------------------

test('responses include X-Content-Type-Options nosniff', async () => {
  const res = await get('/healthz');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

test('responses include X-Frame-Options', async () => {
  const res = await get('/healthz');
  assert.ok(res.headers.get('x-frame-options'), 'x-frame-options header missing');
});

test('responses include Content-Security-Policy', async () => {
  const res = await get('/healthz');
  assert.ok(res.headers.get('content-security-policy'), 'csp header missing');
});

// ---- config -----------------------------------------------------------------

test('GET /api/config returns remote_control_url and ttyd_url', async () => {
  const res = await get('/api/config');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(typeof body.remote_control_url === 'string');
  assert.ok(typeof body.ttyd_url === 'string');
});

// ---- projects ---------------------------------------------------------------

test('GET /api/projects returns empty array for empty GIT_ROOT', async () => {
  const res = await get('/api/projects');
  assert.equal(res.status, 200);
  const { projects } = await res.json();
  assert.deepEqual(projects, []);
});

test('GET /api/projects returns entry when git dir exists', async () => {
  const projectDir = path.join(tmpGitRoot, 'test-repo');
  await fs.mkdir(path.join(projectDir, '.git'), { recursive: true });
  try {
    const res = await get('/api/projects');
    assert.equal(res.status, 200);
    const { projects } = await res.json();
    assert.equal(projects.length, 1);
    assert.equal(projects[0].name, 'test-repo');
  } finally {
    await fs.rm(projectDir, { recursive: true, force: true });
  }
});

// ---- sessions ---------------------------------------------------------------

test('GET /api/sessions returns empty array when no tmux sessions exist', async () => {
  const res = await get('/api/sessions');
  assert.equal(res.status, 200);
  const { sessions } = await res.json();
  assert.ok(Array.isArray(sessions));
});

test('GET /api/projects session_name for dotted directory uses underscores', async () => {
  // Regression guard: session_name must use toSessionName() so the .env
  // button on an active session card can match back to the real directory.
  const projectDir = path.join(tmpGitRoot, 'propagate.com');
  await fs.mkdir(path.join(projectDir, '.git'), { recursive: true });
  try {
    const res = await get('/api/projects');
    assert.equal(res.status, 200);
    const { projects } = await res.json();
    const p = projects.find((x) => x.name === 'propagate.com');
    assert.ok(p, 'project not found in list');
    assert.equal(p.session_name, 'propagate_com', 'session_name should replace dots with underscores');
  } finally {
    await fs.rm(projectDir, { recursive: true, force: true });
  }
});

// ---- sessions (validation only — no tmux required) --------------------------

test('POST /api/sessions with no body returns 400', async () => {
  const res = await fetch(`${base}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.ok(body.error);
});

test('POST /api/sessions with empty project_name returns 400', async () => {
  const res = await post('/api/sessions', { project_name: '' });
  assert.equal(res.status, 400);
});

test('POST /api/sessions with oversized project_name returns 400', async () => {
  const res = await post('/api/sessions', { project_name: 'x'.repeat(65) });
  assert.equal(res.status, 400);
});

test('POST /api/sessions with path-traversal name returns 400', async () => {
  const res = await post('/api/sessions', { project_name: '../etc/passwd' });
  assert.equal(res.status, 400);
});

test('POST /api/sessions with extra fields returns 400 (strict schema)', async () => {
  const res = await post('/api/sessions', { project_name: 'valid', extra_field: 'bad' });
  assert.equal(res.status, 400);
});

test('POST /api/sessions for nonexistent project returns 404', async () => {
  const res = await post('/api/sessions', { project_name: 'no-such-project' });
  assert.equal(res.status, 404);
});

test('DELETE /api/sessions with dotted name returns 400', async () => {
  const res = await del('/api/sessions/bad.name');
  assert.equal(res.status, 400);
});

test('DELETE /api/sessions with valid name for nonexistent session returns 404', async () => {
  const res = await del('/api/sessions/not-running');
  assert.equal(res.status, 404);
});

test('GET /api/status with dotted name returns 400', async () => {
  const res = await get('/api/status/bad.name');
  assert.equal(res.status, 400);
});

// ---- CSRF protection --------------------------------------------------------

test('POST /api/system/reload without JSON content-type returns 415', async () => {
  const res = await fetch(`${base}/api/system/reload`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'action=reload',
  });
  assert.equal(res.status, 415);
});

test('POST /api/system/ttyd/restart without JSON content-type returns 415', async () => {
  const res = await fetch(`${base}/api/system/ttyd/restart`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: '',
  });
  assert.equal(res.status, 415);
});

test('POST /api/system/reload with JSON content-type succeeds', async () => {
  // reloadConfig() calls dotenv.config({ override: true }) which reads the real
  // .env and can clobber GIT_ROOT. Restore it so subsequent tests still work.
  const savedGitRoot = process.env.GIT_ROOT;
  try {
    const res = await post('/api/system/reload', {});
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body.reloaded));
  } finally {
    process.env.GIT_ROOT = savedGitRoot;
  }
});

// ---- cache-control ----------------------------------------------------------

test('API responses set Cache-Control: private, no-store', async () => {
  const res = await get('/api/projects');
  const cc = res.headers.get('cache-control');
  assert.ok(cc && cc.includes('no-store'), `expected no-store, got: ${cc}`);
});

// ---- env editor -------------------------------------------------------------

test('GET /api/projects/:name/env returns empty content when .env absent', async () => {
  const projectDir = path.join(tmpGitRoot, 'env-test');
  await fs.mkdir(path.join(projectDir, '.git'), { recursive: true });
  try {
    const res = await get('/api/projects/env-test/env');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.content, '');
    assert.equal(body.exists, false);
  } finally {
    await fs.rm(projectDir, { recursive: true, force: true });
  }
});

test('GET /api/projects/:name/env returns content when .env exists', async () => {
  const projectDir = path.join(tmpGitRoot, 'env-test');
  await fs.mkdir(path.join(projectDir, '.git'), { recursive: true });
  await fs.writeFile(path.join(projectDir, '.env'), 'FOO=bar\n', { mode: 0o600 });
  try {
    const res = await get('/api/projects/env-test/env');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.content, 'FOO=bar\n');
    assert.equal(body.exists, true);
  } finally {
    await fs.rm(projectDir, { recursive: true, force: true });
  }
});

test('GET /api/projects/:name/env returns 404 for unknown project', async () => {
  const res = await get('/api/projects/no-such-project/env');
  assert.equal(res.status, 404);
});

test('GET /api/projects/:name/env returns 400 for invalid project name', async () => {
  const res = await get('/api/projects/bad%2Fname/env'); // slash in name
  assert.equal(res.status, 400);
});

test('PUT /api/projects/:name/env writes .env atomically', async () => {
  const projectDir = path.join(tmpGitRoot, 'env-test');
  await fs.mkdir(path.join(projectDir, '.git'), { recursive: true });
  try {
    const res = await post('/api/projects/env-test/env', { content: 'FOO=bar\nBAR=baz\n' }, {}, 'PUT');
    assert.equal(res.status, 200);
    const written = await fs.readFile(path.join(projectDir, '.env'), 'utf8');
    assert.equal(written, 'FOO=bar\nBAR=baz\n');
  } finally {
    await fs.rm(projectDir, { recursive: true, force: true });
  }
});

test('PUT /api/projects/:name/env returns 404 for unknown project', async () => {
  const res = await post('/api/projects/no-such/env', { content: '' }, {}, 'PUT');
  assert.equal(res.status, 404);
});

test('PUT /api/projects/:name/env returns 415 without JSON content-type', async () => {
  const res = await fetch(`${base}/api/projects/anything/env`, {
    method: 'PUT',
    headers: { 'Content-Type': 'text/plain' },
    body: 'FOO=bar',
  });
  assert.equal(res.status, 415);
});

// Traversal attempts should be caught by isValidProjectName (which blocks '/'
// and '..') before they reach the containment check. These tests verify that
// both layers are in place and that neither route silently accepts a bad name.
test('GET /api/projects/:name/env rejects dotdot traversal', async () => {
  const res = await get('/api/projects/..%2Fetc%2Fpasswd/env');
  assert.equal(res.status, 400);
});

test('PUT /api/projects/:name/env rejects dotdot traversal', async () => {
  const res = await post('/api/projects/..%2Fetc%2Fpasswd/env', { content: '' }, {}, 'PUT');
  assert.equal(res.status, 400);
});

test('GET /api/projects/:name/env returns 422 when .env exceeds size limit', async () => {
  const projectDir = path.join(tmpGitRoot, 'big-env-test');
  await fs.mkdir(path.join(projectDir, '.git'), { recursive: true });
  try {
    // Write a file just over the 64 KB limit.
    await fs.writeFile(path.join(projectDir, '.env'), 'X'.repeat(65537), { mode: 0o600 });
    const res = await get('/api/projects/big-env-test/env');
    assert.equal(res.status, 422);
  } finally {
    await fs.rm(projectDir, { recursive: true, force: true });
  }
});

// ---- session reload ---------------------------------------------------------

test('POST /api/projects/:name/sessions/reload with invalid name returns 400', async () => {
  const res = await post('/api/projects/bad%2Fname/sessions/reload', {});
  assert.equal(res.status, 400);
});

test('POST /api/projects/:name/sessions/reload for nonexistent project returns 404', async () => {
  const res = await post('/api/projects/no-such-project/sessions/reload', {});
  assert.equal(res.status, 404);
});

test('POST /api/projects/:name/sessions/reload without JSON content-type returns 415', async () => {
  const res = await fetch(`${base}/api/projects/anything/sessions/reload`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: '',
  });
  assert.equal(res.status, 415);
});

test('POST /api/projects/:name/sessions/reload for project with no active session returns 404', async () => {
  const projectDir = path.join(tmpGitRoot, 'reload-test');
  await fs.mkdir(path.join(projectDir, '.git'), { recursive: true });
  try {
    const res = await post('/api/projects/reload-test/sessions/reload', {});
    assert.equal(res.status, 404);
  } finally {
    await fs.rm(projectDir, { recursive: true, force: true });
  }
});

// ---- autostart --------------------------------------------------------------

function put(url, body, extraHeaders = {}) {
  return post(url, body, extraHeaders, 'PUT');
}

test('GET /api/autostart returns the list and no run when none has happened', async () => {
  const res = await get('/api/autostart');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  const body = await res.json();
  assert.ok(Array.isArray(body.projects));
  assert.equal(body.last_run, null);
});

test('PUT /api/projects/:name/autostart enables and disables a project', async () => {
  const projectDir = path.join(tmpGitRoot, 'autostart-proj');
  await fs.mkdir(path.join(projectDir, '.git'), { recursive: true });
  try {
    let res = await put('/api/projects/autostart-proj/autostart', { enabled: true });
    assert.equal(res.status, 200);
    let body = await res.json();
    assert.equal(body.enabled, true);
    assert.ok(body.projects.includes('autostart-proj'));

    body = await (await get('/api/autostart')).json();
    assert.ok(body.projects.includes('autostart-proj'));

    res = await put('/api/projects/autostart-proj/autostart', { enabled: false });
    assert.equal(res.status, 200);
    body = await res.json();
    assert.ok(!body.projects.includes('autostart-proj'));
  } finally {
    await fs.rm(projectDir, { recursive: true, force: true });
  }
});

test('PUT /api/projects/:name/autostart can disable a project that no longer exists', async () => {
  const projectDir = path.join(tmpGitRoot, 'autostart-gone');
  await fs.mkdir(path.join(projectDir, '.git'), { recursive: true });
  await put('/api/projects/autostart-gone/autostart', { enabled: true });
  await fs.rm(projectDir, { recursive: true, force: true });
  const res = await put('/api/projects/autostart-gone/autostart', { enabled: false });
  assert.equal(res.status, 200);
  assert.ok(!(await res.json()).projects.includes('autostart-gone'));
});

test('PUT /api/projects/:name/autostart returns 404 when enabling a missing project', async () => {
  const res = await put('/api/projects/does-not-exist/autostart', { enabled: true });
  assert.equal(res.status, 404);
});

test('PUT /api/projects/:name/autostart rejects invalid project names', async () => {
  for (const bad of ['a;b', 'a%2Fb', 'x'.repeat(65), 'a%20b']) {
    const res = await put(`/api/projects/${bad}/autostart`, { enabled: true });
    assert.equal(res.status, 400, `accepted ${bad}`);
  }
});

test('PUT /api/projects/:name/autostart rejects invalid bodies', async () => {
  for (const body of [{}, { enabled: 'yes' }, { enabled: 1 }, { enabled: true, extra: 1 }, []]) {
    const res = await put('/api/projects/any/autostart', body);
    assert.equal(res.status, 400, `accepted ${JSON.stringify(body)}`);
  }
});

test('PUT /api/projects/:name/autostart requires application/json', async () => {
  const res = await fetch(`${base}/api/projects/any/autostart`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'enabled=true',
  });
  assert.equal(res.status, 415);
});

test('autostart routes return 500 with a code when the list file is corrupt', async () => {
  const file = path.join(tmpStateDir, 'autostart.json');
  const projectDir = path.join(tmpGitRoot, 'autostart-corrupt');
  await fs.mkdir(path.join(projectDir, '.git'), { recursive: true });
  const before = await fs.readFile(file, 'utf8').catch(() => null);
  await fs.writeFile(file, '{corrupt');
  try {
    const res = await put('/api/projects/autostart-corrupt/autostart', { enabled: true });
    assert.equal(res.status, 500);
    assert.equal((await res.json()).code, 'AUTOSTART_FILE_INVALID');
    assert.equal(await fs.readFile(file, 'utf8'), '{corrupt');
  } finally {
    if (before === null) await fs.rm(file, { force: true });
    else await fs.writeFile(file, before);
    await fs.rm(projectDir, { recursive: true, force: true });
  }
});

// ---- system resources -------------------------------------------------------

test('GET /api/system/resources returns cpu, mem, disk with pct fields', async () => {
  const res = await get('/api/system/resources');
  assert.equal(res.status, 200);
  const body = await res.json();
  for (const key of ['cpu', 'mem', 'disk']) {
    assert.ok(typeof body[key] === 'object', `missing ${key}`);
    assert.ok(typeof body[key].pct === 'number', `${key}.pct not a number`);
    assert.ok(body[key].pct >= 0 && body[key].pct <= 100, `${key}.pct out of range: ${body[key].pct}`);
  }
  assert.ok(typeof body.cpu.cores === 'number' && body.cpu.cores > 0);
  assert.ok(typeof body.mem.total === 'number' && body.mem.total > 0);
  assert.ok(typeof body.disk.total === 'number' && body.disk.total > 0);
});
