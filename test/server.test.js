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
// Present but empty, so the developer's .env cannot add roots. Tests that
// need a second root set it themselves.
process.env.CCFLEET_ROOTS = '';
// Present but empty so the developer's LOG_FILE cannot send test logs into
// the real ccfleet log.
process.env.LOG_FILE = '';
// Same for alerts: a test must never send a real one.
process.env.CCFLEET_ALERT_PROVIDER = '';
process.env.CCFLEET_SUMMARY_CRON = '';
process.env.CCFLEET_SUMMARY_MODEL = '';
// The suite makes more requests in a minute than the default limit allows.
process.env.RATE_LIMIT_PER_MINUTE = '100000';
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

// Browsers add Origin to a page's own POST and PUT; without it ccfleet takes
// the caller for an agent.
function dash(url, body, method = 'POST') {
  return post(url, body, { Origin: base }, method);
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

test('POST /api/system/reload with JSON content-type succeeds', async (t) => {
  // Reload reads .env from the working directory; point it at an empty one so
  // the developer's real .env cannot change GIT_ROOT or add roots mid-suite.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ccfleet-reload-ok-'));
  await fs.writeFile(path.join(dir, '.env'), '');
  const cwd = process.cwd();
  process.chdir(dir);
  t.after(async () => {
    process.chdir(cwd);
    await fs.rm(dir, { recursive: true, force: true });
  });
  const res = await post('/api/system/reload', {});
  assert.equal(res.status, 200);
  assert.ok(Array.isArray((await res.json()).reloaded));
  assert.equal(process.env.GIT_ROOT, tmpGitRoot);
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
  assert.deepEqual(await res.json(), { project_name: 'brand-new', root: 'default', key: 'brand-new' });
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

// ---- multiple roots ---------------------------------------------------------

// Adds a second root, "side", for the duration of one test.
async function withSideRoot(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ccfleet-srv-side-'));
  process.env.CCFLEET_ROOTS = `side=${dir}`;
  t.after(async () => {
    process.env.CCFLEET_ROOTS = '';
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

const EMPTY_ROOT_SETTINGS = { display_name: null, model: null, effort: null, skip_permissions: null };

test('GET /api/roots lists the default root alone when only GIT_ROOT is set', async () => {
  const body = await (await get('/api/roots')).json();
  assert.deepEqual(body.roots.map((r) => [r.key, r.display_name, r.is_default, r.color]), [['default', 'Default', true, 0]]);
  assert.equal(typeof body.defaults.model, 'string');
});

test('GET /api/roots lists every configured root in order', async (t) => {
  await withSideRoot(t);
  const { roots } = await (await get('/api/roots')).json();
  assert.deepEqual(roots.map((r) => [r.key, r.display_name, r.is_default, r.color]), [['default', 'Default', true, 0], ['side', 'side', false, 1]]);
});

test('PUT /api/roots/:key/settings renames a root and sets its defaults', async (t) => {
  await withSideRoot(t);
  try {
    const res = await put('/api/roots/side/settings', { ...EMPTY_ROOT_SETTINGS, display_name: 'Side projects', skip_permissions: true });
    assert.equal(res.status, 200);
    const { roots } = await (await get('/api/roots')).json();
    const side = roots.find((r) => r.key === 'side');
    assert.equal(side.display_name, 'Side projects');
    assert.deepEqual(side.overrides, { skip_permissions: true });
  } finally {
    await put('/api/roots/side/settings', EMPTY_ROOT_SETTINGS);
  }
});

test('PUT /api/roots/:key/settings validates the root and body', async (t) => {
  await withSideRoot(t);
  assert.equal((await put('/api/roots/nope/settings', { ...EMPTY_ROOT_SETTINGS, effort: 'low' })).status, 404);
  assert.equal((await put('/api/roots/nope/settings', EMPTY_ROOT_SETTINGS)).status, 200);
  assert.equal((await put('/api/roots/Bad%20Key/settings', EMPTY_ROOT_SETTINGS)).status, 400);
  for (const body of [{}, { ...EMPTY_ROOT_SETTINGS, display_name: '' }, { ...EMPTY_ROOT_SETTINGS, path: '/etc' }]) {
    assert.equal((await put('/api/roots/side/settings', body)).status, 400, JSON.stringify(body));
  }
  const res = await fetch(`${base}/api/roots/side/settings`, { method: 'PUT', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
  assert.equal(res.status, 415);
});

test('GET /api/projects returns projects from every root with scoped keys', async (t) => {
  const side = await withSideRoot(t);
  await fs.mkdir(path.join(side, 'dup', '.git'), { recursive: true });
  await fs.mkdir(path.join(tmpGitRoot, 'dup', '.git'), { recursive: true });
  try {
    const body = await (await get('/api/projects')).json();
    const dups = body.projects.filter((p) => p.name === 'dup').map((p) => [p.root, p.key, p.session_name]);
    assert.deepEqual(dups, [['default', 'dup', 'dup'], ['side', 'side/dup', 'side-dup']]);
    assert.deepEqual(body.root_errors, []);
  } finally {
    await fs.rm(path.join(tmpGitRoot, 'dup'), { recursive: true, force: true });
  }
});

test('GET /api/projects keeps working when one root is unreadable', async (t) => {
  process.env.CCFLEET_ROOTS = 'usb=/nonexistent/ccfleet-usb';
  t.after(() => { process.env.CCFLEET_ROOTS = ''; });
  const res = await get('/api/projects');
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).root_errors, ['usb']);
  const health = await (await get('/health')).json();
  assert.equal(health.checks.git_root.roots.usb, 'fail');
  assert.ok(!JSON.stringify(health).includes('/nonexistent'));
});

test('POST /api/projects creates the repo in the requested root', async (t) => {
  const side = await withSideRoot(t);
  const res = await post('/api/projects', { name: 'side-new', root: 'side' });
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { project_name: 'side-new', root: 'side', key: 'side/side-new' });
  assert.ok((await fs.stat(path.join(side, 'side-new', '.git', 'HEAD'))).isFile());
  await assert.rejects(fs.stat(path.join(tmpGitRoot, 'side-new')));
});

test('POST /api/projects rejects unknown and malformed roots', async (t) => {
  await withSideRoot(t);
  assert.equal((await post('/api/projects', { name: 'x1', root: 'nope' })).status, 404);
  for (const root of ['../etc', 'Side', '', 'x'.repeat(25)]) {
    assert.equal((await post('/api/projects', { name: 'x1', root })).status, 400, root);
  }
  await assert.rejects(fs.stat(path.join(tmpGitRoot, 'x1')));
});

test('POST /api/projects/clone refuses an existing folder in the chosen root', async (t) => {
  const side = await withSideRoot(t);
  await fs.mkdir(path.join(side, 'taken'));
  const res = await post('/api/projects/clone', { url: 'https://github.com/o/taken.git', root: 'side' });
  assert.equal(res.status, 409);
  assert.equal((await post('/api/projects/clone', { url: 'https://github.com/o/taken.git', root: 'nope' })).status, 404);
});

test('project routes take ?root= and default to GIT_ROOT', async (t) => {
  const side = await withSideRoot(t);
  await fs.mkdir(path.join(side, 'envproj', '.git'), { recursive: true });
  await fs.writeFile(path.join(side, 'envproj', '.env'), 'FROM=side\n');
  let res = await get('/api/projects/envproj/env?root=side');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).content, 'FROM=side\n');
  assert.equal((await get('/api/projects/envproj/env')).status, 404);
  assert.equal((await get('/api/projects/envproj/env?root=nope')).status, 404);
  assert.equal((await get('/api/projects/envproj/env?root=a&root=b')).status, 400);
  assert.equal((await get('/api/projects/envproj/env?root=..%2F')).status, 400);

  res = await put('/api/projects/envproj/env?root=side', { content: 'FROM=put\n' });
  assert.equal(res.status, 200);
  assert.equal(await fs.readFile(path.join(side, 'envproj', '.env'), 'utf8'), 'FROM=put\n');
});

test('autostart and settings are stored under root-scoped keys', async (t) => {
  const side = await withSideRoot(t);
  await fs.mkdir(path.join(side, 'scoped', '.git'), { recursive: true });
  try {
    let res = await put('/api/projects/scoped/autostart?root=side', { enabled: true });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).key, 'side/scoped');
    assert.ok((await (await get('/api/autostart')).json()).projects.includes('side/scoped'));

    res = await put('/api/projects/scoped/settings?root=side', { ...INHERIT, effort: 'high' });
    assert.equal(res.status, 200);
    assert.deepEqual((await (await get('/api/settings')).json()).projects['side/scoped'], { effort: 'high' });

    assert.equal((await put('/api/projects/scoped/autostart', { enabled: true })).status, 404, 'default root has no "scoped"');
  } finally {
    await put('/api/projects/scoped/autostart?root=side', { enabled: false });
    await put('/api/projects/scoped/settings?root=side', INHERIT);
  }
});

test('autostart and settings for a removed root can still be cleared', async () => {
  const res1 = await put('/api/projects/old/autostart?root=gone', { enabled: false });
  assert.equal(res1.status, 200);
  const res2 = await put('/api/projects/old/settings?root=gone', INHERIT);
  assert.equal(res2.status, 200);
  assert.equal((await put('/api/projects/old/autostart?root=gone', { enabled: true })).status, 404);
});

test('POST /api/sessions refuses projects whose session names clash', async (t) => {
  const side = await withSideRoot(t);
  await fs.mkdir(path.join(side, 'api', '.git'), { recursive: true });
  await fs.mkdir(path.join(tmpGitRoot, 'side-api', '.git'), { recursive: true });
  try {
    for (const body of [{ project_name: 'api', root: 'side' }, { project_name: 'side-api' }]) {
      const res = await post('/api/sessions', body);
      assert.equal(res.status, 409, JSON.stringify(body));
      assert.equal((await res.json()).code, 'SESSION_NAME_CONFLICT');
    }
    const { projects } = await (await get('/api/projects')).json();
    assert.ok(projects.filter((p) => p.session_name === 'side-api').every((p) => p.session_conflict));
  } finally {
    await fs.rm(path.join(tmpGitRoot, 'side-api'), { recursive: true, force: true });
  }
});

test('POST /api/sessions rejects unknown roots', async () => {
  assert.equal((await post('/api/sessions', { project_name: 'x', root: 'nope' })).status, 404);
  assert.equal((await post('/api/sessions', { project_name: 'x', root: '../x' })).status, 400);
});

test('POST /api/system/reload rejects a bad root config and keeps the current roots', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ccfleet-reload-'));
  await fs.writeFile(path.join(dir, '.env'), 'CCFLEET_ROOTS=Bad Key=/srv/x\n');
  const cwd = process.cwd();
  process.chdir(dir);
  t.after(async () => {
    process.chdir(cwd);
    await fs.rm(dir, { recursive: true, force: true });
  });
  const res = await post('/api/system/reload', {});
  assert.equal(res.status, 422);
  assert.equal((await res.json()).code, 'ROOTS_CONFIG_INVALID');
  assert.equal(process.env.CCFLEET_ROOTS, '');
  const { roots } = await (await get('/api/roots')).json();
  assert.deepEqual(roots.map((r) => r.key), ['default']);
});

test('POST /api/system/reload that is rejected changes no other setting', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ccfleet-reload-partial-'));
  await fs.writeFile(path.join(dir, '.env'), 'CCFLEET_ROOTS=Bad Key=/srv/x\nCLAUDE_SKIP_PERMISSIONS=true\nTTYD_URL=https://changed.example\n');
  const cwd = process.cwd();
  const saved = { skip: process.env.CLAUDE_SKIP_PERMISSIONS, ttyd: process.env.TTYD_URL };
  process.chdir(dir);
  t.after(async () => {
    process.chdir(cwd);
    await fs.rm(dir, { recursive: true, force: true });
  });
  assert.equal((await post('/api/system/reload', {})).status, 422);
  assert.equal(process.env.CLAUDE_SKIP_PERMISSIONS, saved.skip);
  assert.equal(process.env.TTYD_URL, saved.ttyd);
});

test('POST /api/sessions refuses a non-git folder whose session name clashes', async (t) => {
  const side = await withSideRoot(t);
  await fs.mkdir(path.join(side, 'api', '.git'), { recursive: true });
  await fs.mkdir(path.join(tmpGitRoot, 'side-api'));
  t.after(() => fs.rm(path.join(tmpGitRoot, 'side-api'), { recursive: true, force: true }));
  const res = await post('/api/sessions', { project_name: 'side-api' });
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.code, 'SESSION_NAME_CONFLICT');
  assert.match(body.error, /side\/api/);
});

test('POST /api/projects/:name/sessions/reload refuses a project whose session name clashes', async (t) => {
  const side = await withSideRoot(t);
  await fs.mkdir(path.join(side, 'api', '.git'), { recursive: true });
  await fs.mkdir(path.join(tmpGitRoot, 'side-api', '.git'), { recursive: true });
  t.after(() => fs.rm(path.join(tmpGitRoot, 'side-api'), { recursive: true, force: true }));
  const res = await post('/api/projects/side-api/sessions/reload', {});
  assert.equal(res.status, 409);
  assert.equal((await res.json()).code, 'SESSION_NAME_CONFLICT');
});

test('POST /api/projects and clone refuse a name that would clash or that belongs to a nested root', async (t) => {
  const side = await withSideRoot(t);
  await fs.mkdir(path.join(side, 'api', '.git'), { recursive: true });
  const nested = path.join(tmpGitRoot, 'clients');
  process.env.CCFLEET_ROOTS = `side=${side},clients=${nested}`;
  for (const [url, body] of [
    ['/api/projects', { name: 'side-api' }],
    ['/api/projects/clone', { url: 'https://example.com/o/r.git', name: 'side-api' }],
  ]) {
    const res = await post(url, body);
    assert.equal(res.status, 409, url);
    assert.equal((await res.json()).code, 'SESSION_NAME_CONFLICT');
  }
  for (const [url, body] of [
    ['/api/projects', { name: 'clients' }],
    ['/api/projects/clone', { url: 'https://example.com/o/r.git', name: 'clients' }],
  ]) {
    const res = await post(url, body);
    assert.equal(res.status, 400, url);
    assert.equal((await res.json()).code, 'PROJECT_IS_ROOT');
  }
  await assert.rejects(fs.access(path.join(tmpGitRoot, 'side-api')));
  await assert.rejects(fs.access(nested));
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

test('GET /api/system/resources uses the next root when the first is unreadable', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ccfleet-srv-disk-'));
  process.env.GIT_ROOT = '/nonexistent/ccfleet-unmounted';
  process.env.CCFLEET_ROOTS = `side=${dir}`;
  t.after(async () => {
    process.env.GIT_ROOT = tmpGitRoot;
    process.env.CCFLEET_ROOTS = '';
    await fs.rm(dir, { recursive: true, force: true });
  });
  const res = await get('/api/system/resources');
  assert.equal(res.status, 200);
  assert.ok((await res.json()).disk.total > 0);
});

// ---- project detail -----------------------------------------------------------

test('GET /api/projects/:name/detail rejects invalid names and roots', async () => {
  assert.equal((await get('/api/projects/..%2Fetc/detail')).status, 400);
  assert.equal((await get('/api/projects/ok/detail?root=a&root=b')).status, 400);
});

test('GET /api/projects/:name/detail returns 404 for a missing project', async () => {
  assert.equal((await get('/api/projects/no-such-project/detail')).status, 404);
});

test('GET /api/projects/:name/detail works for a project with no session or history', async () => {
  const dir = path.join(tmpGitRoot, 'detailproj');
  await fs.mkdir(path.join(dir, '.git'), { recursive: true });
  try {
    const res = await get('/api/projects/detailproj/detail');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    const body = await res.json();
    assert.equal(body.project.name, 'detailproj');
    assert.equal(body.session, null);
    assert.equal(body.conversation, null);
    assert.deepEqual(body.agents, []);
    assert.deepEqual(body.conversations, []);
    assert.deepEqual(body.timeline, []);
    assert.equal(body.resources.process, null);
    assert.ok(typeof body.settings.model === 'string');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ---- scheduled prompts ---------------------------------------------------------

test('scheduled prompt routes create, list, update, run and delete', async () => {
  const dir = path.join(tmpGitRoot, 'schedproj');
  await fs.mkdir(path.join(dir, '.git'), { recursive: true });
  try {
    let res = await dash('/api/projects/schedproj/schedules', { cron: '0 9 * * *', prompt: 'nightly check' });
    assert.equal(res.status, 201);
    const created = await res.json();
    assert.equal(created.project, 'schedproj');

    assert.equal((await dash('/api/projects/schedproj/schedules', { cron: 'bad', prompt: 'x' })).status, 400);
    assert.equal((await dash('/api/projects/missing/schedules', { cron: '0 9 * * *', prompt: 'x' })).status, 404);
    assert.equal((await dash('/api/projects/..%2Fx/schedules', { cron: '0 9 * * *', prompt: 'x' })).status, 400);
    res = await fetch(`${base}/api/projects/schedproj/schedules`, { method: 'POST', body: 'x', headers: { 'Content-Type': 'text/plain' } });
    assert.equal(res.status, 415);

    res = await get('/api/projects/schedproj/schedules');
    assert.equal((await res.json()).schedules.length, 1);
    assert.equal((await (await get('/api/schedules')).json()).schedules.length, 1);

    res = await post(`/api/projects/schedproj/schedules/${created.id}`, { enabled: false }, {}, 'PUT');
    assert.equal(res.status, 200);
    assert.equal((await res.json()).enabled, false);
    assert.equal((await post('/api/projects/schedproj/schedules/000000000000', { enabled: true }, {}, 'PUT')).status, 404);

    // No tmux session exists for this project, so the run is skipped.
    res = await post(`/api/projects/schedproj/schedules/${created.id}/run`, {});
    assert.equal(res.status, 200);
    assert.equal((await res.json()).result, 'skipped_no_session');
    assert.equal((await post('/api/projects/other/schedules/000000000000/run', {})).status, 404);

    // A schedule that may wait answers at once and records the run later.
    res = await post(`/api/projects/schedproj/schedules/${created.id}`, { wait_minutes: 5 }, {}, 'PUT');
    assert.equal((await res.json()).wait_minutes, 5);
    assert.equal((await post(`/api/projects/schedproj/schedules/${created.id}`, { wait_minutes: 500 }, {}, 'PUT')).status, 400);
    res = await post(`/api/projects/schedproj/schedules/${created.id}/run`, {});
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { result: 'queued', error_code: null });

    const detail = await (await get('/api/projects/schedproj/detail')).json();
    assert.equal(detail.schedules[0].last_run.result, 'skipped_no_session');

    assert.equal((await del(`/api/projects/schedproj/schedules/${created.id}`)).status, 204);
    assert.equal((await del(`/api/projects/schedproj/schedules/${created.id}`)).status, 404);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ---- rename ----------------------------------------------------------------------

test('POST /api/projects/:name/rename renames the folder and moves ccfleet state', async () => {
  // Point Claude's home at a temp dir so the test never touches the real ~/.claude.
  const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ccfleet-home-'));
  const realHome = process.env.HOME;
  process.env.HOME = fakeHome;
  const oldDir = path.join(tmpGitRoot, 'renme');
  await fs.mkdir(path.join(oldDir, '.git'), { recursive: true });
  try {
    assert.equal((await post('/api/projects/renme/rename', { new_name: '../x' })).status, 400);
    assert.equal((await post('/api/projects/renme/rename', { new_name: 'renme' })).status, 400);
    assert.equal((await post('/api/projects/renme/rename', { name: 'x' })).status, 400);
    assert.equal((await post('/api/projects/ghost/rename', { new_name: 'ghost2' })).status, 404);
    await fs.mkdir(path.join(tmpGitRoot, 'taken'));
    assert.equal((await post('/api/projects/renme/rename', { new_name: 'taken' })).status, 409);

    await put('/api/projects/renme/autostart', { enabled: true });
    await put('/api/projects/renme/settings', { model: null, effort: 'high', skip_permissions: null });
    await dash('/api/projects/renme/schedules', { cron: '0 9 * * *', prompt: 'hi' });

    const res = await post('/api/projects/renme/rename', { new_name: 'renamed' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.key, 'renamed');
    assert.equal(body.ccfleet_state_moved, true);
    assert.equal(body.remote_control_name, 'TestHost-renamed');
    await fs.stat(path.join(tmpGitRoot, 'renamed', '.git'));
    const auto = await (await get('/api/autostart')).json();
    assert.ok(auto.projects.includes('renamed') && !auto.projects.includes('renme'));
    const settings = await (await get('/api/settings')).json();
    assert.deepEqual(settings.projects.renamed, { effort: 'high' });
    assert.equal(settings.projects.renme, undefined);
    assert.equal((await (await get('/api/projects/renamed/schedules')).json()).schedules.length, 1);
    const { events } = await (await get('/api/events?type=project_renamed&project=renamed')).json();
    assert.deepEqual(events.map((e) => e.previous_project), ['renme']);
  } finally {
    process.env.HOME = realHome;
    await put('/api/projects/renamed/autostart', { enabled: false });
    await put('/api/projects/renamed/settings', { model: null, effort: null, skip_permissions: null, remote_control_name: null });
    const left = await (await get('/api/projects/renamed/schedules')).json();
    for (const s of left.schedules || []) await del(`/api/projects/renamed/schedules/${s.id}`);
    await fs.rm(path.join(tmpGitRoot, 'renamed'), { recursive: true, force: true });
    await fs.rm(path.join(tmpGitRoot, 'taken'), { recursive: true, force: true });
    await fs.rm(oldDir, { recursive: true, force: true });
    await fs.rm(fakeHome, { recursive: true, force: true });
  }
});

test('project settings accept a Remote Control name and keep it when older clients omit it', async () => {
  const dir = path.join(tmpGitRoot, 'rcname');
  await fs.mkdir(path.join(dir, '.git'), { recursive: true });
  try {
    let res = await put('/api/projects/rcname/settings', { model: null, effort: null, skip_permissions: null, remote_control_name: 'my-app' });
    assert.equal(res.status, 200);
    res = await put('/api/projects/rcname/settings', { model: null, effort: 'low', skip_permissions: null });
    assert.deepEqual((await res.json()).overrides, { effort: 'low', remote_control_name: 'my-app' });
    assert.equal((await put('/api/projects/rcname/settings', { model: null, effort: null, skip_permissions: null, remote_control_name: 'bad name' })).status, 400);
  } finally {
    await put('/api/projects/rcname/settings', { model: null, effort: null, skip_permissions: null, remote_control_name: null });
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('project settings accept keep_running and keep it when omitted', async () => {
  const dir = path.join(tmpGitRoot, 'keeper');
  await fs.mkdir(path.join(dir, '.git'), { recursive: true });
  try {
    let res = await put('/api/projects/keeper/settings', { model: null, effort: null, skip_permissions: null, keep_running: true });
    assert.deepEqual((await res.json()).overrides, { keep_running: true });
    res = await put('/api/projects/keeper/settings', { model: null, effort: 'low', skip_permissions: null });
    assert.deepEqual((await res.json()).overrides, { effort: 'low', keep_running: true });
    assert.equal((await put('/api/projects/keeper/settings', { model: null, effort: null, skip_permissions: null, keep_running: 'yes' })).status, 400);
    const detail = await (await get('/api/projects/keeper/detail')).json();
    assert.equal(detail.watchdog, null);
  } finally {
    await put('/api/projects/keeper/settings', { model: null, effort: null, skip_permissions: null, remote_control_name: null, keep_running: null });
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ---- other machines ------------------------------------------------------------

test('GET /api/peers lists configured peers and /api/sessions adds other_sessions', async () => {
  const sessions = await (await get('/api/sessions')).json();
  assert.ok(Array.isArray(sessions.other_sessions));
  assert.deepEqual((await (await get('/api/peers')).json()).peers, []);
  process.env.CCFLEET_PEERS = `self=${base}`;
  try {
    assert.equal((await (await get('/api/config')).json()).peers, 1);
    const body = await (await get('/api/peers')).json();
    assert.equal(body.peers[0].key, 'self');
    assert.equal(body.peers[0].ok, true);
    process.env.CCFLEET_PEERS = 'Bad=nope';
    const bad = await (await get('/api/peers')).json();
    assert.deepEqual(bad.peers, []);
    assert.match(bad.config_error, /CCFLEET_PEERS/);
  } finally {
    delete process.env.CCFLEET_PEERS;
  }
});

// ---- event feed ---------------------------------------------------------------

test('GET /api/events is served uncached and refuses bad filters', async () => {
  const res = await get('/api/events');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('cache-control'), /no-store/);
  const body = await res.json();
  assert.ok(Array.isArray(body.events));
  assert.equal(body.next_cursor, null);
  assert.equal((await get('/api/events?limit=9999')).status, 400);
});

test('POST /api/hooks/claude needs the token, whatever the dashboard auth is', async () => {
  await app.locals.eventFeed.start(server.address().port);
  try {
    const res = await post('/api/hooks/claude', { hook_event_name: 'Stop', session_id: 's', cwd: tmpGitRoot });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).code, 'UNAUTHORIZED');
  } finally {
    await app.locals.eventFeed.stop();
  }
});

test('GET /api/overview and /api/overview/today answer without sessions and are not cached', async () => {
  const lights = await get('/api/overview');
  assert.equal(lights.status, 200);
  assert.match(lights.headers.get('cache-control'), /no-store/);
  const body = await lights.json();
  assert.ok(Array.isArray(body.lights));
  assert.deepEqual(Object.keys(body.counts), ['red', 'yellow', 'green', 'off']);
  const today = await (await get('/api/overview/today')).json();
  assert.ok(Array.isArray(today.projects));
  assert.ok(Date.parse(today.from) <= Date.parse(today.to));
});

// ---- scheduled tasks ----------------------------------------------------------

test('scheduled tasks appear in /api/tasks, on the project and as an alert', async () => {
  await fs.mkdir(path.join(tmpGitRoot, 'taskproj', '.git'), { recursive: true });
  const dir = path.join(tmpStateDir, 'tasks');
  await fs.mkdir(dir, { recursive: true });
  const started = new Date(Date.now() - 60000).toISOString();
  const write = (id, project, result) => fs.writeFile(path.join(dir, `${id}.json`), JSON.stringify({
    version: 1, id, project, name: id, description: '', scheduler: 'launchd', cron: null, enabled: true,
    last_run: { started_at: started, finished_at: started, result, summary: '<b>x</b>' },
  }));
  await write('good', 'taskproj', 'ok');
  await write('bad', 'taskproj', 'failed');
  await write('gone', 'no-longer-here', 'ok');
  await fs.writeFile(path.join(dir, 'broken.json'), '{');
  // Results are kept for two seconds; an earlier test may have read an empty folder.
  await new Promise((resolve) => { setTimeout(resolve, 2100); });
  try {
    const all = await (await get('/api/tasks')).json();
    assert.deepEqual(all.tasks.map((t) => [t.id, t.status, t.project_found]), [['bad', 'failed', true], ['gone', 'ok', false], ['good', 'ok', true]]);
    assert.deepEqual(all.invalid, [{ file: 'broken.json', error_code: 'TASK_FILE_INVALID' }]);
    const detail = await (await get('/api/projects/taskproj/detail')).json();
    assert.deepEqual(detail.tasks.map((t) => t.id), ['bad', 'good']);
    assert.equal(detail.tasks[0].last_run.summary, '<b>x</b>');
    assert.equal(detail.project.task_alert, 'failed');
    const { projects } = await (await get('/api/projects')).json();
    assert.equal(projects.find((p) => p.name === 'taskproj').task_alert, 'failed');
    assert.ok(projects.filter((p) => p.name !== 'taskproj').every((p) => p.task_alert === null));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(path.join(tmpGitRoot, 'taskproj'), { recursive: true, force: true });
  }
});

// ---- overnight summary --------------------------------------------------------

test('GET /api/summary answers before there is a summary, and POST needs JSON', async () => {
  const res = await get('/api/summary');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { summary: null, writing: false, next_run_at: null });
  assert.equal((await fetch(`${base}/api/summary`, { method: 'POST' })).status, 415);
});
