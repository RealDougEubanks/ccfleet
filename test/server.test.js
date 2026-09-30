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

// ---- per-project settings ------------------------------------------------

const INHERIT = { model: null, effort: null, skip_permissions: null };

test('GET /api/settings returns global defaults and overrides', async () => {
  const res = await get('/api/settings');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(['low', 'medium', 'high', 'highest'].includes(body.defaults.effort));
  assert.equal(typeof body.defaults.model, 'string');
  assert.equal(typeof body.defaults.skip_permissions, 'boolean');
  assert.equal(typeof body.projects, 'object');
});

test('PUT /api/projects/:name/settings saves and clears overrides', async () => {
  const projectDir = path.join(tmpGitRoot, 'settings-proj');
  await fs.mkdir(path.join(projectDir, '.git'), { recursive: true });
  try {
    let res = await put('/api/projects/settings-proj/settings', { ...INHERIT, model: 'claude-opus-5-5', skip_permissions: true });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).overrides, { model: 'claude-opus-5-5', skip_permissions: true });
    let body = await (await get('/api/settings')).json();
    assert.deepEqual(body.projects['settings-proj'], { model: 'claude-opus-5-5', skip_permissions: true });

    res = await put('/api/projects/settings-proj/settings', INHERIT);
    assert.equal(res.status, 200);
    body = await (await get('/api/settings')).json();
    assert.equal(body.projects['settings-proj'], undefined);
  } finally {
    await fs.rm(projectDir, { recursive: true, force: true });
  }
});

test('PUT /api/projects/:name/settings returns 404 for a missing project unless clearing', async () => {
  let res = await put('/api/projects/no-such-proj/settings', { ...INHERIT, effort: 'high' });
  assert.equal(res.status, 404);
  res = await put('/api/projects/no-such-proj/settings', INHERIT);
  assert.equal(res.status, 200);
});

test('PUT /api/projects/:name/settings rejects invalid names and bodies', async () => {
  const projectDir = path.join(tmpGitRoot, 'settings-bad');
  await fs.mkdir(path.join(projectDir, '.git'), { recursive: true });
  try {
    for (const bad of ['a;b', 'a%2Fb', 'x'.repeat(65)]) {
      const res = await put(`/api/projects/${bad}/settings`, { ...INHERIT, effort: 'high' });
      assert.equal(res.status, 400, `accepted ${bad}`);
    }
    for (const body of [
      {},
      { ...INHERIT, model: 'a b' },
      { ...INHERIT, model: '$(id)' },
      { ...INHERIT, effort: 'extreme' },
      { ...INHERIT, skip_permissions: 'yes' },
      { ...INHERIT, extra: true },
      [],
    ]) {
      const res = await put('/api/projects/settings-bad/settings', body);
      assert.equal(res.status, 400, `accepted ${JSON.stringify(body)}`);
    }
  } finally {
    await fs.rm(projectDir, { recursive: true, force: true });
  }
});

test('PUT /api/projects/:name/settings requires application/json', async () => {
  const res = await fetch(`${base}/api/projects/any/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'text/plain' },
    body: '{}',
  });
  assert.equal(res.status, 415);
});

test('settings routes return 500 with a code when the settings file is corrupt', async () => {
  const file = path.join(tmpStateDir, 'project-settings.json');
  const before = await fs.readFile(file, 'utf8').catch(() => null);
  const projectDir = path.join(tmpGitRoot, 'settings-corrupt');
  await fs.mkdir(path.join(projectDir, '.git'), { recursive: true });
  await fs.writeFile(file, '{corrupt');
  try {
    const res = await put('/api/projects/settings-corrupt/settings', { ...INHERIT, effort: 'low' });
    assert.equal(res.status, 500);
    assert.equal((await res.json()).code, 'SETTINGS_FILE_INVALID');
    assert.equal(await fs.readFile(file, 'utf8'), '{corrupt');
  } finally {
    if (before === null) await fs.rm(file, { force: true });
    else await fs.writeFile(file, before);
    await fs.rm(projectDir, { recursive: true, force: true });
  }
});

// ---- create and clone repos ----------------------------------------------

const repos = require('../lib/repos');

test('POST /api/projects creates an empty git repo that shows up as a project', async () => {
  const res = await post('/api/projects', { name: 'brand-new' });
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { project_name: 'brand-new' });
  try {
    assert.ok((await fs.stat(path.join(tmpGitRoot, 'brand-new', '.git', 'HEAD'))).isFile());
    const { projects } = await (await get('/api/projects')).json();
    assert.ok(projects.some((p) => p.name === 'brand-new'));
  } finally {
    await fs.rm(path.join(tmpGitRoot, 'brand-new'), { recursive: true, force: true });
  }
});

test('POST /api/projects clears autostart and settings left by a deleted repo of the same name', async () => {
  const projectDir = path.join(tmpGitRoot, 'reused-name');
  await fs.mkdir(path.join(projectDir, '.git'), { recursive: true });
  await put('/api/projects/reused-name/autostart', { enabled: true });
  await put('/api/projects/reused-name/settings', { ...INHERIT, skip_permissions: true });
  await fs.rm(projectDir, { recursive: true, force: true });
  try {
    assert.equal((await post('/api/projects', { name: 'reused-name' })).status, 201);
    const autostartList = await (await get('/api/autostart')).json();
    assert.ok(!autostartList.projects.includes('reused-name'));
    const settings = await (await get('/api/settings')).json();
    assert.equal(settings.projects['reused-name'], undefined);
  } finally {
    await fs.rm(projectDir, { recursive: true, force: true });
  }
});

test('POST /api/projects returns 409 and leaves an existing folder alone', async () => {
  const projectDir = path.join(tmpGitRoot, 'existing-dir');
  await fs.mkdir(projectDir);
  await fs.writeFile(path.join(projectDir, 'notes.txt'), 'keep me');
  try {
    const res = await post('/api/projects', { name: 'existing-dir' });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.code, 'PROJECT_EXISTS');
    assert.match(body.error, /will not overwrite/);
    assert.equal(await fs.readFile(path.join(projectDir, 'notes.txt'), 'utf8'), 'keep me');
    await assert.rejects(fs.stat(path.join(projectDir, '.git')));
  } finally {
    await fs.rm(projectDir, { recursive: true, force: true });
  }
});

test('POST /api/projects rejects unsafe names and bad bodies', async () => {
  for (const body of [
    { name: '../escape' },
    { name: '.hidden' },
    { name: '-flag' },
    { name: 'a b' },
    { name: 'a/b' },
    { name: 'x'.repeat(65) },
    { name: '' },
    {},
    { name: 'ok', extra: 1 },
    { name: 42 },
  ]) {
    const res = await post('/api/projects', body);
    assert.equal(res.status, 400, `accepted ${JSON.stringify(body)}`);
  }
  await assert.rejects(fs.stat(path.join(path.dirname(tmpGitRoot), 'escape')));
});

test('POST /api/projects requires application/json', async () => {
  const res = await fetch(`${base}/api/projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'name=evil',
  });
  assert.equal(res.status, 415);
  await assert.rejects(fs.stat(path.join(tmpGitRoot, 'evil')));
});

test('POST /api/projects/clone rejects unsafe URLs before touching the disk', async () => {
  for (const url of ['file:///etc', 'ext::sh -c id', '/tmp/repo', 'https://u:p@github.com/o/r.git', '--upload-pack=id', 'http://github.com/o/r.git']) {
    const res = await post('/api/projects/clone', { url, name: 'clone-bad' });
    assert.equal(res.status, 400, `accepted ${url}`);
    assert.equal((await res.json()).code, 'INVALID_CLONE_URL');
  }
  await assert.rejects(fs.stat(path.join(tmpGitRoot, 'clone-bad')));
});

test('POST /api/projects/clone rejects bad bodies', async () => {
  for (const body of [{}, { url: 42 }, { url: 'https://github.com/o/r.git', extra: 1 }, { url: 'https://github.com/o/r.git', name: 'x'.repeat(65) }]) {
    const res = await post('/api/projects/clone', body);
    assert.equal(res.status, 400, `accepted ${JSON.stringify(body)}`);
  }
});

test('POST /api/projects/clone returns 409 when the folder exists and does not run git', async () => {
  const projectDir = path.join(tmpGitRoot, 'ccfleet');
  await fs.mkdir(path.join(projectDir, '.git'), { recursive: true });
  try {
    const res = await post('/api/projects/clone', { url: 'https://github.com/RealDougEubanks/ccfleet.git' });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.code, 'PROJECT_EXISTS');
    assert.match(body.error, /Remove the old folder yourself/);
    assert.ok(!(await (await get('/api/clones')).json()).clones.some((c) => c.project_name === 'ccfleet'));
  } finally {
    await fs.rm(projectDir, { recursive: true, force: true });
  }
});

test('POST /api/projects/clone runs git in the background and reports a failure', async () => {
  // Port 1 on loopback refuses the connection at once, so this exercises the
  // real git path without the network.
  const res = await post('/api/projects/clone', { url: 'https://127.0.0.1:1/owner/unreachable.git' });
  assert.equal(res.status, 202);
  const job = await res.json();
  assert.equal(job.project_name, 'unreachable');
  assert.equal(job.status, 'cloning');

  const { projects } = await (await get('/api/projects')).json();
  assert.ok(!projects.some((p) => p.name === 'unreachable'), 'in-progress clone listed as a project');

  await repos.waitForClone('unreachable');
  const { clones } = await (await get('/api/clones')).json();
  const done = clones.find((c) => c.project_name === 'unreachable');
  assert.equal(done.status, 'failed');
  assert.ok(done.error.length > 0);
  await assert.rejects(fs.stat(path.join(tmpGitRoot, 'unreachable')));
});

test('POST /api/sessions refuses a project that is still cloning', async () => {
  const projectDir = path.join(tmpGitRoot, 'mid-clone');
  // A clone whose git never finishes until we let it.
  let finish;
  const hold = new Promise((r) => { finish = r; });
  await repos.startClone({
    gitRoot: tmpGitRoot,
    url: 'https://github.com/o/mid-clone.git',
    logger: { info() {}, warn() {}, error() {} },
    runGit: async (args) => { await fs.mkdir(path.join(args[args.length - 1], '.git')); await hold; },
  });
  try {
    const res = await post('/api/sessions', { project_name: 'mid-clone' });
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /cloning/);
  } finally {
    finish();
    await repos.waitForClone('mid-clone');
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
