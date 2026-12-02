'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');

const MODULE = require.resolve('../lib/repos');

// Fresh module per test so the in-memory clone jobs never leak between tests.
async function freshRepos(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ccfleet-repos-'));
  delete require.cache[MODULE];
  const mod = require(MODULE);
  t.after(async () => {
    delete require.cache[MODULE];
    await fs.rm(root, { recursive: true, force: true });
  });
  return { mod, root };
}

function silentLogger() {
  const events = [];
  const log = (level) => (obj) => events.push({ level, ...obj });
  return { events, info: log('info'), warn: log('warn'), error: log('error') };
}

// Stands in for git: records the call and fakes a checkout in the target dir.
function fakeGit({ fail, hold } = {}) {
  const calls = [];
  let release;
  const gate = hold ? new Promise((r) => { release = r; }) : Promise.resolve();
  const runGit = async (args, opts) => {
    calls.push({ args, opts });
    await gate;
    const target = args[args.length - 1];
    await fs.mkdir(path.join(target, '.git'));
    if (fail) {
      const err = new Error('Command failed: git clone');
      err.stderr = 'Cloning into...\nfatal: repository \'https://example.com/x.git/\' not found\n';
      throw err;
    }
  };
  return { calls, runGit, release: () => release() };
}

// ---- validateCloneUrl -----------------------------------------------------

test('validateCloneUrl accepts https, ssh and scp-style URLs', async (t) => {
  const { mod } = await freshRepos(t);
  for (const url of [
    'https://github.com/RealDougEubanks/ccfleet.git',
    'https://github.com/RealDougEubanks/ccfleet',
    'https://git.example.com:8443/team/repo.git',
    'ssh://git@github.com/owner/repo.git',
    'ssh://git@host.example.com:2222/owner/repo',
    'git@github.com:owner/repo.git',
    'git@bitbucket.org:team/sub.repo',
  ]) {
    assert.equal(mod.validateCloneUrl(url), url, url);
  }
});

test('validateCloneUrl trims surrounding whitespace', async (t) => {
  const { mod } = await freshRepos(t);
  assert.equal(mod.validateCloneUrl('  https://github.com/o/r.git\n'), 'https://github.com/o/r.git');
});

test('validateCloneUrl rejects dangerous and unsupported URLs', async (t) => {
  const { mod } = await freshRepos(t);
  for (const url of [
    '',
    '   ',
    null,
    42,
    'file:///etc',
    '/Users/someone/repo',
    '../other',
    'ext::sh -c touch% /tmp/pwned',
    'ext::sh',
    'http://github.com/o/r.git',
    'ftp://example.com/r.git',
    '-uhttps://github.com/o/r.git',
    '--upload-pack=touch /tmp/x',
    'ssh://-oProxyCommand=touch%20x/r',
    'git@-oProxyCommand=x:r',
    'https://user:token@github.com/o/r.git',
    'https://token@github.com/o/r.git',
    'ssh://git:pw@github.com/o/r.git',
    'https://github.com/',
    'https://github.com/o/r.git?x=1',
    'https://github.com/o/r.git#frag',
    'https://github.com/o/r .git',
    'https://github.com/o/r\n.git',
    'https://gïthub.com/o/r.git',
    `https://github.com/${'a'.repeat(mod.MAX_URL_LENGTH)}`,
    'git@github.com:-o/r',
  ]) {
    assert.throws(() => mod.validateCloneUrl(url), { code: 'INVALID_CLONE_URL' }, JSON.stringify(url));
  }
});

test('validateCloneUrl explains why credentials in the URL are refused', async (t) => {
  const { mod } = await freshRepos(t);
  assert.throws(() => mod.validateCloneUrl('https://ghp_secret@github.com/o/r.git'), /credential helper/);
});

// ---- names ----------------------------------------------------------------

test('isValidNewRepoName requires a leading letter or digit', async (t) => {
  const { mod } = await freshRepos(t);
  for (const ok of ['repo', 'my-repo', 'PropagateHosting.com', '9lives', 'a_b']) assert.ok(mod.isValidNewRepoName(ok), ok);
  for (const bad of ['', '.hidden', '-flag', '_x', '..', 'a/b', 'a b', 'x'.repeat(65), null]) {
    assert.ok(!mod.isValidNewRepoName(bad), JSON.stringify(bad));
  }
});

// ---- reserve / init -------------------------------------------------------

test('reserveProjectDir creates the folder', async (t) => {
  const { mod, root } = await freshRepos(t);
  const target = await mod.reserveProjectDir(root, 'fresh');
  assert.equal(target, path.join(root, 'fresh'));
  assert.ok((await fs.stat(target)).isDirectory());
});

test('reserveProjectDir refuses an existing folder or file and leaves it untouched', async (t) => {
  const { mod, root } = await freshRepos(t);
  await fs.mkdir(path.join(root, 'taken'));
  await fs.writeFile(path.join(root, 'taken', 'keep.txt'), 'mine');
  await fs.writeFile(path.join(root, 'afile'), 'x');
  await fs.symlink('/tmp', path.join(root, 'alink'));
  for (const name of ['taken', 'afile', 'alink']) {
    await assert.rejects(mod.reserveProjectDir(root, name), (err) => {
      assert.equal(err.code, 'PROJECT_EXISTS');
      assert.match(err.message, /will not overwrite/);
      assert.match(err.message, /different folder name/);
      return true;
    });
  }
  assert.equal(await fs.readFile(path.join(root, 'taken', 'keep.txt'), 'utf8'), 'mine');
});

test('reserveProjectDir rejects unsafe names', async (t) => {
  const { mod, root } = await freshRepos(t);
  for (const bad of ['..', '.git', 'a/b', '-x', '']) {
    await assert.rejects(mod.reserveProjectDir(root, bad), { code: 'INVALID_PROJECT' }, bad);
  }
  assert.deepEqual(await fs.readdir(root), []);
});

test('two concurrent reservations of one name let exactly one win', async (t) => {
  const { mod, root } = await freshRepos(t);
  const results = await Promise.allSettled([mod.reserveProjectDir(root, 'race'), mod.reserveProjectDir(root, 'race')]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
});

test('gitInit makes an empty git repository', async (t) => {
  const { mod, root } = await freshRepos(t);
  const target = await mod.reserveProjectDir(root, 'blank');
  await mod.gitInit(target);
  assert.ok((await fs.stat(path.join(target, '.git', 'HEAD'))).isFile());
});

// ---- gitErrorMessage -----------------------------------------------------

test('gitErrorMessage prefers the fatal line and strips control characters', async (t) => {
  const { mod } = await freshRepos(t);
  assert.equal(
    mod.gitErrorMessage({ stderr: 'Cloning into x...\nfatal: could not read Username\x1b[0m\nmore\n' }),
    'fatal: could not read Username[0m',
  );
  assert.equal(mod.gitErrorMessage({ killed: true }), 'git timed out');
  assert.equal(mod.gitErrorMessage({ message: 'spawn git ENOENT' }), 'spawn git ENOENT');
  assert.equal(mod.gitErrorMessage({ stderr: `fatal: ${'x'.repeat(1000)}` }).length, 300);
});

// ---- startClone -----------------------------------------------------------

test('startClone derives the folder name and clones in the background', async (t) => {
  const { mod, root } = await freshRepos(t);
  const git = fakeGit();
  const logger = silentLogger();
  const job = await mod.startClone({ gitRoot: root, url: 'git@github.com:owner/widget.git', logger, runGit: git.runGit });
  assert.equal(job.project_name, 'widget');
  assert.equal(job.status, 'cloning');
  await mod.waitForClone('widget');
  assert.equal(mod.listClones()[0].status, 'done');
  assert.ok(mod.listClones()[0].finished_at);
  assert.deepEqual(git.calls[0].args, ['clone', '--quiet', '--', 'git@github.com:owner/widget.git', path.join(root, 'widget')]);
  assert.equal(git.calls[0].opts.env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(git.calls[0].opts.env.GIT_ALLOW_PROTOCOL, 'https:ssh');
  assert.ok(logger.events.some((e) => e.event === 'clone_finished'));
});

test('startClone uses an explicit folder name', async (t) => {
  const { mod, root } = await freshRepos(t);
  const job = await mod.startClone({ gitRoot: root, url: 'https://github.com/o/r.git', name: 'r-copy', logger: silentLogger(), runGit: fakeGit().runGit });
  assert.equal(job.project_name, 'r-copy');
  await mod.waitForClone('r-copy');
  assert.ok((await fs.stat(path.join(root, 'r-copy', '.git'))).isDirectory());
});

test('startClone refuses an existing folder without running git', async (t) => {
  const { mod, root } = await freshRepos(t);
  await fs.mkdir(path.join(root, 'widget'));
  await fs.writeFile(path.join(root, 'widget', 'work.txt'), 'unsaved');
  const git = fakeGit();
  await assert.rejects(
    mod.startClone({ gitRoot: root, url: 'https://github.com/o/widget.git', logger: silentLogger(), runGit: git.runGit }),
    { code: 'PROJECT_EXISTS' },
  );
  assert.equal(git.calls.length, 0);
  assert.equal(await fs.readFile(path.join(root, 'widget', 'work.txt'), 'utf8'), 'unsaved');
});

test('a failed clone removes its folder and records the git error', async (t) => {
  const { mod, root } = await freshRepos(t);
  const logger = silentLogger();
  await mod.startClone({ gitRoot: root, url: 'https://example.com/x.git', logger, runGit: fakeGit({ fail: true }).runGit });
  await mod.waitForClone('x');
  const [job] = mod.listClones();
  assert.equal(job.status, 'failed');
  assert.equal(job.error, "fatal: repository 'https://example.com/x.git/' not found");
  assert.deepEqual(await fs.readdir(root), []);
  assert.ok(logger.events.some((e) => e.event === 'clone_failed' && e.level === 'error'));
});

test('startClone reports a clone as in progress until git finishes', async (t) => {
  const { mod, root } = await freshRepos(t);
  const git = fakeGit({ hold: true });
  await mod.startClone({ gitRoot: root, url: 'https://github.com/o/slow.git', logger: silentLogger(), runGit: git.runGit });
  assert.ok(mod.isCloning('slow'));
  git.release();
  await mod.waitForClone('slow');
  assert.ok(!mod.isCloning('slow'));
});

test('startClone limits concurrent clones and frees the slot afterwards', async (t) => {
  const { mod, root } = await freshRepos(t);
  const git = fakeGit({ hold: true });
  const names = Array.from({ length: mod.MAX_CONCURRENT_CLONES }, (_, i) => `r${i}`);
  await Promise.all(names.map((n) => mod.startClone({ gitRoot: root, url: `https://github.com/o/${n}.git`, logger: silentLogger(), runGit: git.runGit })));
  await assert.rejects(
    mod.startClone({ gitRoot: root, url: 'https://github.com/o/extra.git', logger: silentLogger(), runGit: git.runGit }),
    { code: 'CLONE_LIMIT' },
  );
  git.release();
  await Promise.all(names.map((n) => mod.waitForClone(n)));
  await mod.startClone({ gitRoot: root, url: 'https://github.com/o/extra.git', logger: silentLogger(), runGit: fakeGit().runGit });
});

test('a rejected clone does not use up a slot', async (t) => {
  const { mod, root } = await freshRepos(t);
  for (let i = 0; i < mod.MAX_CONCURRENT_CLONES + 2; i++) {
    await assert.rejects(mod.startClone({ gitRoot: root, url: 'file:///x', logger: silentLogger() }), { code: 'INVALID_CLONE_URL' });
    await fs.mkdir(path.join(root, `e${i}`));
    await assert.rejects(mod.startClone({ gitRoot: root, url: `https://github.com/o/e${i}.git`, logger: silentLogger() }), { code: 'PROJECT_EXISTS' });
  }
  const git = fakeGit();
  await mod.startClone({ gitRoot: root, url: 'https://github.com/o/works.git', logger: silentLogger(), runGit: git.runGit });
  await mod.waitForClone('works');
  assert.equal(git.calls.length, 1);
});

test('startClone releases the folder when prepare fails', async (t) => {
  const { mod, root } = await freshRepos(t);
  const git = fakeGit();
  const boom = Object.assign(new Error('state file broken'), { code: 'SETTINGS_FILE_INVALID' });
  await assert.rejects(
    mod.startClone({ gitRoot: root, url: 'https://github.com/o/r.git', logger: silentLogger(), prepare: async () => { throw boom; }, runGit: git.runGit }),
    { code: 'SETTINGS_FILE_INVALID' },
  );
  assert.deepEqual(await fs.readdir(root), []);
  assert.equal(git.calls.length, 0);
});

test('startClone rejects a URL whose folder name cannot be derived or is unsafe', async (t) => {
  const { mod, root } = await freshRepos(t);
  await assert.rejects(
    mod.startClone({ gitRoot: root, url: 'https://github.com/o/.hidden.git', logger: silentLogger(), runGit: fakeGit().runGit }),
    { code: 'INVALID_PROJECT' },
  );
  await assert.rejects(
    mod.startClone({ gitRoot: root, url: 'https://github.com/o/r.git', name: '../escape', logger: silentLogger(), runGit: fakeGit().runGit }),
    { code: 'INVALID_PROJECT' },
  );
});

test('clones are tracked per root, so one name can clone into two roots', async (t) => {
  const { mod, root } = await freshRepos(t);
  const other = await fs.mkdtemp(path.join(os.tmpdir(), 'ccfleet-repos-other-'));
  t.after(() => fs.rm(other, { recursive: true, force: true }));
  const git = fakeGit({ hold: true });
  const prepared = [];
  const prepare = async (key) => { prepared.push(key); };
  const a = await mod.startClone({ gitRoot: root, url: 'https://github.com/o/api.git', logger: silentLogger(), prepare, runGit: git.runGit });
  const b = await mod.startClone({ gitRoot: other, rootKey: 'work', url: 'https://github.com/o/api.git', logger: silentLogger(), prepare, runGit: git.runGit });
  assert.deepEqual([a.key, a.root, b.key, b.root], ['api', 'default', 'work/api', 'work']);
  assert.deepEqual(prepared, ['api', 'work/api']);
  assert.ok(mod.isCloning('api') && mod.isCloning('work/api'));
  git.release();
  await Promise.all([mod.waitForClone('api'), mod.waitForClone('work/api')]);
  assert.deepEqual(mod.listClones().map((c) => c.key).sort(), ['api', 'work/api']);
});
