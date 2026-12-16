'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { preflight, renameProject, rewritePaths } = require('../lib/rename');
const { encodeProjectPath } = require('../lib/claude');

let tmp;
let ctx;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ccfleet-rename-')));
  const root = path.join(tmp, 'root');
  ctx = {
    root,
    oldDir: path.join(root, 'old-app'),
    newDir: path.join(root, 'new-app'),
    claudeHome: path.join(tmp, 'claude'),
    claudeJson: path.join(tmp, 'claude.json'),
    backupRoot: path.join(tmp, 'backups'),
  };
  await fs.mkdir(path.join(ctx.oldDir, '.git'), { recursive: true });
  await fs.writeFile(path.join(ctx.oldDir, 'README'), 'hi');
});

afterEach(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

const historyOf = (dir) => path.join(ctx.claudeHome, 'projects', encodeProjectPath(dir));
const line = (cwd, extra = {}) => JSON.stringify({ type: 'user', cwd, ...extra });

async function seedHistory() {
  const h = historyOf(ctx.oldDir);
  await fs.mkdir(path.join(h, 'conv', 'subagents'), { recursive: true });
  const main = path.join(h, '11111111-1111-1111-1111-111111111111.jsonl');
  await fs.writeFile(main, [line(ctx.oldDir), line(path.join(ctx.oldDir, 'lib')), line(`${ctx.oldDir}-other`), line('/elsewhere')].join('\n') + '\n');
  await fs.writeFile(path.join(h, 'conv', 'subagents', 'agent-a.jsonl'), line(ctx.oldDir));
  const old = new Date('2026-01-02T03:04:05Z');
  await fs.utimes(main, old, old);
  await fs.writeFile(ctx.claudeJson, JSON.stringify({ projects: { [ctx.oldDir]: { hasTrustDialogAccepted: true }, '/x': {} }, other: 1 }));
  return { main, old };
}

test('renameProject moves the folder, history, cwd values and ~/.claude.json entry', async () => {
  const { old } = await seedHistory();
  const r = await renameProject(ctx);
  assert.equal(r.history_moved, true);
  assert.equal(r.transcripts_updated, 2);
  assert.equal(r.claude_json_updated, true);
  assert.equal(await fs.readFile(path.join(ctx.newDir, 'README'), 'utf8'), 'hi');
  await assert.rejects(fs.stat(ctx.oldDir), { code: 'ENOENT' });
  await assert.rejects(fs.stat(historyOf(ctx.oldDir)), { code: 'ENOENT' });

  const main = path.join(historyOf(ctx.newDir), '11111111-1111-1111-1111-111111111111.jsonl');
  const text = await fs.readFile(main, 'utf8');
  const cwds = text.trim().split('\n').map((l) => JSON.parse(l).cwd);
  assert.deepEqual(cwds, [ctx.newDir, path.join(ctx.newDir, 'lib'), `${ctx.oldDir}-other`, '/elsewhere']);
  assert.ok(text.endsWith('\n'));
  assert.equal((await fs.stat(main)).mtime.getTime(), old.getTime());
  const sub = await fs.readFile(path.join(historyOf(ctx.newDir), 'conv', 'subagents', 'agent-a.jsonl'), 'utf8');
  assert.equal(JSON.parse(sub).cwd, ctx.newDir);
  assert.ok(!sub.endsWith('\n'));

  const cfg = JSON.parse(await fs.readFile(ctx.claudeJson, 'utf8'));
  assert.deepEqual(Object.keys(cfg.projects).sort(), ['/x', ctx.newDir].sort());
  assert.equal(cfg.other, 1);

  const backups = await fs.readdir(ctx.backupRoot);
  assert.equal(backups.length, 1);
  const backed = await fs.readFile(path.join(ctx.backupRoot, backups[0], 'history', '11111111-1111-1111-1111-111111111111.jsonl'), 'utf8');
  assert.equal(JSON.parse(backed.split('\n')[0]).cwd, ctx.oldDir);
});

test('renameProject works for a project with no Claude history', async () => {
  const r = await renameProject(ctx);
  assert.deepEqual([r.history_moved, r.transcripts_updated, r.claude_json_updated], [false, 0, false]);
  await fs.stat(ctx.newDir);
});

test('renameProject refuses an existing target folder or history and changes nothing', async () => {
  await fs.mkdir(ctx.newDir);
  await assert.rejects(renameProject(ctx), { code: 'RENAME_TARGET_EXISTS' });
  await fs.rmdir(ctx.newDir);
  await fs.mkdir(historyOf(ctx.newDir), { recursive: true });
  await assert.rejects(renameProject(ctx), { code: 'RENAME_HISTORY_EXISTS' });
  await fs.stat(ctx.oldDir);
  await assert.rejects(renameProject({ ...ctx, newDir: path.join(tmp, 'elsewhere', 'x') }), { code: 'RENAME_INVALID' });
  await assert.rejects(renameProject({ ...ctx, oldDir: path.join(ctx.root, 'missing') }), { code: 'PROJECT_NOT_FOUND' });
});

test('renameProject rolls everything back when a later step fails', async () => {
  const { main, old } = await seedHistory();
  const before = await fs.readFile(main, 'utf8');
  await fs.writeFile(ctx.claudeJson, '{not json');
  const prompts = path.join(ctx.claudeHome, 'history.jsonl');
  const promptLines = `${JSON.stringify({ display: 'hi', project: ctx.oldDir })}\n`;
  await fs.writeFile(prompts, promptLines);
  await assert.rejects(renameProject(ctx), { code: 'RENAME_FAILED' });
  await fs.stat(ctx.oldDir);
  await assert.rejects(fs.stat(ctx.newDir), { code: 'ENOENT' });
  assert.equal(await fs.readFile(main, 'utf8'), before);
  assert.equal((await fs.stat(main)).mtime.getTime(), old.getTime());
  assert.equal(await fs.readFile(prompts, 'utf8'), promptLines);
  await assert.rejects(fs.stat(historyOf(ctx.newDir)), { code: 'ENOENT' });
  assert.equal(await fs.readFile(ctx.claudeJson, 'utf8'), '{not json');
});

test('rewritePaths escapes paths as JSON and leaves files without matches alone', async () => {
  const file = path.join(tmp, 'q.jsonl');
  const oldDir = '/tmp/we"ird';
  await fs.writeFile(file, `${line(oldDir)}\n${line('/other')}\n`);
  assert.equal(await rewritePaths(file, [oldDir], '/tmp/new'), 1);
  assert.equal(JSON.parse((await fs.readFile(file, 'utf8')).split('\n')[0]).cwd, '/tmp/new');
  assert.equal(await rewritePaths(file, ['/nomatch'], '/x'), 0);
  assert.deepEqual((await fs.readdir(tmp)).filter((n) => n.endsWith('.tmp')), []);
});

test('rewritePaths keeps U+2028, U+2029 and lines longer than one read intact', async () => {
  const file = path.join(tmp, 'sep.jsonl');
  const text = `a\u2028b\u2029c${'é'.repeat(200 * 1024)}`;
  await fs.writeFile(file, `${line('/old', { text })}\n${line('/old/sub')}`);
  assert.equal(await rewritePaths(file, ['/old'], '/new'), 2);
  assert.equal(await fs.readFile(file, 'utf8'), `${line('/new', { text })}\n${line('/new/sub')}`);
});

// ---- a root reached through a symlink (~/git moved to another disk) ----

test('renameProject through a symlinked root moves what Claude keyed by the real path', async () => {
  const link = path.join(tmp, 'link');
  await fs.symlink(ctx.root, link);
  const { main } = await seedHistory();
  const linkOld = path.join(link, 'old-app');
  // A transcript from before the move still names the old location.
  await fs.appendFile(main, `${line(linkOld)}\n`);
  await fs.writeFile(ctx.claudeJson, JSON.stringify({
    projects: { [linkOld]: { hasTrustDialogAccepted: true }, [ctx.oldDir]: { hasTrustDialogAccepted: true, lastCost: 1 } },
    githubRepoPaths: { 'me/app': [ctx.oldDir, linkOld, '/elsewhere'] },
  }));
  await fs.writeFile(path.join(ctx.claudeHome, 'history.jsonl'), `${JSON.stringify({ project: ctx.oldDir })}\n${JSON.stringify({ project: '/other' })}\n`);

  const r = await renameProject({ ...ctx, oldDir: linkOld, newDir: path.join(link, 'new-app') });
  assert.equal(r.history_moved, true);
  const moved = await fs.readFile(path.join(historyOf(ctx.newDir), path.basename(main)), 'utf8');
  assert.equal(JSON.parse(moved.split('\n')[0]).cwd, ctx.newDir);
  assert.equal(JSON.parse(moved.trim().split('\n').at(-1)).cwd, ctx.newDir);
  const cfg = JSON.parse(await fs.readFile(ctx.claudeJson, 'utf8'));
  assert.deepEqual(cfg.projects, { [ctx.newDir]: { hasTrustDialogAccepted: true, lastCost: 1 } });
  assert.deepEqual(cfg.githubRepoPaths, { 'me/app': [ctx.newDir, '/elsewhere'] });
  const prompts = (await fs.readFile(path.join(ctx.claudeHome, 'history.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l).project);
  assert.deepEqual(prompts, [ctx.newDir, '/other']);
});

test('renameProject refuses a project folder that is itself a symlink', async () => {
  const link = path.join(ctx.root, 'linked');
  await fs.symlink(ctx.oldDir, link);
  await assert.rejects(renameProject({ ...ctx, oldDir: link }), { code: 'RENAME_INVALID' });
  await fs.lstat(link);
});

test('preflight refuses the folder ccfleet runs from', async () => {
  await assert.rejects(preflight({ ...ctx, ccfleetDir: ctx.oldDir }), { code: 'RENAME_INVALID' });
  await preflight({ ...ctx, ccfleetDir: `${ctx.oldDir}-other` });
});
