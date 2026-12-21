'use strict';

// Renaming a project while its session runs, through a symlinked root. A fake
// tmux on PATH keeps one session, backed by a real process so the wait for
// claude to exit is exercised.

const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs/promises');
const fsSync = require('fs');
const os = require('os');
const path = require('path');

const tmp = fsSync.realpathSync(fsSync.mkdtempSync(path.join(os.tmpdir(), 'ccfleet-rs-')));
const disk = path.join(tmp, 'disk');
const link = path.join(tmp, 'git');
const fake = path.join(tmp, 'fake');
for (const d of [disk, fake, path.join(tmp, 'bin'), path.join(tmp, '.claude', 'sessions')]) fsSync.mkdirSync(d, { recursive: true });
fsSync.symlinkSync(disk, link);
fsSync.writeFileSync(path.join(tmp, 'bin', 'tmux'), `#!/bin/sh
cd "${fake}"
echo "$*" >> calls
case "$1" in
  list-sessions) [ -f name ] && echo "$(cat name)|1700000000|claude|1700000000" ;;
  has-session) [ -f name ] && [ "$3" = "=$(cat name)" ] || exit 1 ;;
  display-message) cat pid ;;
  capture-pane) cat pane ;;
  kill-session) kill "$(cat pid)"; rm name ;;
  new-session) [ -f refuse ] && exit 1; echo "$4" > name ;;
esac
exit 0
`, { mode: 0o755 });
Object.assign(process.env, {
  HOME: tmp, PATH: `${path.join(tmp, 'bin')}${path.delimiter}${process.env.PATH}`, GIT_ROOT: link, CCFLEET_ROOTS: '',
  CCFLEET_STATE_DIR: path.join(tmp, 'state'), LOG_FILE: '', REMOTE_CONTROL_PREFIX: 'TestHost', CCFLEET_PEERS: '', CCFLEET_ALERT_PROVIDER: '',
});
delete process.env.BASIC_AUTH_USER;
delete process.env.BASIC_AUTH_PASS;
const app = require('../server');
const { encodeProjectPath } = require('../lib/claude');

const IDLE = '────\n❯ \n────\n  ⏵⏵ bypass permissions on (shift+tab to cycle)\n';
let server;
let claude;
const write = (name, text) => fs.writeFile(path.join(fake, name), text);
const calls = async () => fs.readFile(path.join(fake, 'calls'), 'utf8');
const historyOf = (name) => path.join(tmp, '.claude', 'projects', encodeProjectPath(path.join(disk, name)));

async function rename(body) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/projects/app/rename`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ new_name: 'app2', ...body }),
  });
  return { status: res.status, body: await res.json() };
}

async function assertUntouched() {
  await fs.stat(path.join(disk, 'app'));
  assert.ok(!(await calls()).includes('kill-session'), 'the session was left running');
}

before(async () => { await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); }); });
after(async () => { server.close(); await fs.rm(tmp, { recursive: true, force: true }); });

beforeEach(async () => {
  await fs.mkdir(path.join(disk, 'app', '.git'), { recursive: true });
  await fs.mkdir(historyOf('app'), { recursive: true });
  await fs.writeFile(path.join(historyOf('app'), 'a.jsonl'), `${JSON.stringify({ cwd: path.join(disk, 'app') })}\n`);
  claude = spawn('sleep', ['60']);
  await write('calls', '');
  await write('name', 'app');
  await write('pid', String(claude.pid));
  await write('pane', IDLE);
});

afterEach(async () => {
  claude.kill();
  for (const f of await fs.readdir(fake)) await fs.rm(path.join(fake, f));
  for (const d of await fs.readdir(disk)) await fs.rm(path.join(disk, d), { recursive: true });
  await fs.rm(path.join(tmp, '.claude', 'projects'), { recursive: true, force: true });
});

test('an idle session is stopped, the project renamed, and the session continued under the new name', async () => {
  const { status, body } = await rename({ stop_session: true });
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual([body.history_moved, body.session_stopped, body.session_restarted], [true, true, true]);
  await fs.stat(path.join(disk, 'app2', '.git'));
  assert.equal(JSON.parse(await fs.readFile(path.join(historyOf('app2'), 'a.jsonl'), 'utf8')).cwd, path.join(disk, 'app2'));
  const started = (await calls()).split('\n').find((c) => c.startsWith('new-session'));
  assert.match(started, /-s app2 /);
  assert.match(started, /--continue/);
  const cfg = JSON.parse(await fs.readFile(path.join(tmp, '.claude.json'), 'utf8'));
  assert.equal(cfg.projects[path.join(disk, 'app2')].hasTrustDialogAccepted, true);
  const { events } = await (await fetch(`http://127.0.0.1:${server.address().port}/api/events?limit=3`)).json();
  assert.deepEqual(events.map((e) => [e.type, e.project, e.reason]).reverse(), [['session_killed', 'app', 'rename'], ['project_renamed', 'app2', null], ['session_created', 'app2', 'rename']]);
});

test('without stop_session a running session refuses the rename', async () => {
  const { status, body } = await rename({});
  assert.deepEqual([status, body.code], [409, 'SESSION_RUNNING']);
  await assertUntouched();
});

test('a working session, or one with unsent text, is left alone', async () => {
  await write('pane', `${IDLE.trimEnd()} · esc to …\n`);
  assert.equal((await rename({ stop_session: true })).body.code, 'SESSION_BUSY');
  await write('pane', IDLE.replace('❯ ', '❯ half a thought'));
  assert.equal((await rename({ stop_session: true })).body.code, 'SESSION_BUSY');
  await write('pane', IDLE);
  const record = path.join(tmp, '.claude', 'sessions', `${claude.pid}.json`);
  await fs.writeFile(record, '{"status":"busy"}');
  assert.equal((await rename({ stop_session: true })).body.code, 'SESSION_BUSY');
  await fs.rm(record);
  await assertUntouched();
});

test('a session whose process is not visible, as in a container, is left alone', async () => {
  const gone = spawn('true');
  await new Promise((resolve) => { gone.on('exit', resolve); });
  await write('pid', String(gone.pid));
  assert.equal((await rename({ stop_session: true })).body.code, 'SESSION_BUSY');
  await assertUntouched();
});

test('a rename that would be refused does not stop the session', async () => {
  await fs.mkdir(path.join(disk, 'app2'));
  assert.equal((await rename({ stop_session: true })).body.code, 'RENAME_TARGET_EXISTS');
  await assertUntouched();
});

test('a failed rename is rolled back and the session started again under the old name', async () => {
  // The transcript cannot be rewritten in a read-only folder.
  await fs.chmod(historyOf('app'), 0o500);
  const { status, body } = await rename({ stop_session: true });
  await fs.chmod(historyOf('app'), 0o700);
  assert.deepEqual([status, body.code], [500, 'RENAME_FAILED']);
  await fs.stat(path.join(disk, 'app'));
  assert.match((await calls()).split('\n').find((c) => c.startsWith('new-session')), /-s app /);
});

test('a session that cannot start again is reported, and the rename stands', async () => {
  await write('refuse', '');
  const { status, body } = await rename({ stop_session: true });
  assert.deepEqual([status, body.session_stopped, body.session_restarted], [200, true, false]);
  await fs.stat(path.join(disk, 'app2'));
});
