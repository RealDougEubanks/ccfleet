'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const {
  buildClaudeCommand,
  buildRemoteControlName,
  claudePath,
  encodeProjectPath,
  ensureProjectTrusted,
  globalClaudeSettings,
  hasExistingSession,
} = require('../lib/claude');

// Pin REMOTE_CONTROL_PREFIX to a known value (read at module load) and clear
// other Claude env vars so tests are not affected by the developer's .env.
process.env.REMOTE_CONTROL_PREFIX = 'TestHost';
['CLAUDE_SKIP_PERMISSIONS', 'CLAUDE_MODEL', 'CLAUDE_EFFORT'].forEach((k) => delete process.env[k]);

async function fakeHome(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ccfleet-home-'));
  const real = os.homedir;
  os.homedir = () => dir;
  t.after(async () => {
    os.homedir = real;
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test('buildRemoteControlName uses REMOTE_CONTROL_PREFIX', () => {
  assert.equal(buildRemoteControlName('ClaudeMarketplace'), 'TestHost-ClaudeMarketplace');
});

test('buildRemoteControlName rejects unsafe input', () => {
  assert.throws(() => buildRemoteControlName('a;b'));
  assert.throws(() => buildRemoteControlName('a b'));
  assert.throws(() => buildRemoteControlName(''));
});

test('buildClaudeCommand omits --continue for fresh project', () => {
  const prev = process.env.CLAUDE_SKIP_PERMISSIONS;
  try {
    delete process.env.CLAUDE_SKIP_PERMISSIONS;
    const args = buildClaudeCommand({
      remoteControlName: 'MacMini-ClaudeMarketplace',
      continueExisting: false,
    });
    assert.ok(Array.isArray(args), 'should return an array');
    assert.equal(args.includes('--continue'), false);
    assert.equal(args.includes('--dangerously-skip-permissions'), false);
    assert.equal(args.includes('--model'), true);
    assert.equal(args.includes('claude-sonnet-4-6'), true);
    assert.equal(args.includes('--effort'), true);
    assert.equal(args.includes('medium'), true);
    assert.equal(args.includes('--remote-control'), true);
    assert.equal(args.includes('MacMini-ClaudeMarketplace'), true);
  } finally {
    if (prev !== undefined) process.env.CLAUDE_SKIP_PERMISSIONS = prev;
  }
});

test('buildClaudeCommand includes --continue when history exists', () => {
  const args = buildClaudeCommand({
    remoteControlName: 'MacMini-x',
    continueExisting: true,
  });
  assert.equal(args.includes('--continue'), true);
});

test('buildClaudeCommand includes --dangerously-skip-permissions when CLAUDE_SKIP_PERMISSIONS=true', () => {
  const prev = process.env.CLAUDE_SKIP_PERMISSIONS;
  try {
    process.env.CLAUDE_SKIP_PERMISSIONS = 'true';
    const args = buildClaudeCommand({ remoteControlName: 'MacMini-x', continueExisting: false });
    assert.equal(args.includes('--dangerously-skip-permissions'), true);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_SKIP_PERMISSIONS;
    else process.env.CLAUDE_SKIP_PERMISSIONS = prev;
  }
});

test('buildClaudeCommand uses CLAUDE_MODEL and CLAUDE_EFFORT from env', () => {
  const prevModel = process.env.CLAUDE_MODEL;
  const prevEffort = process.env.CLAUDE_EFFORT;
  try {
    process.env.CLAUDE_MODEL = 'claude-opus-4-7';
    process.env.CLAUDE_EFFORT = 'high';
    const args = buildClaudeCommand({ remoteControlName: 'MacMini-x', continueExisting: false });
    assert.equal(args.includes('claude-opus-4-7'), true);
    assert.equal(args.includes('high'), true);
  } finally {
    if (prevModel === undefined) delete process.env.CLAUDE_MODEL;
    else process.env.CLAUDE_MODEL = prevModel;
    if (prevEffort === undefined) delete process.env.CLAUDE_EFFORT;
    else process.env.CLAUDE_EFFORT = prevEffort;
  }
});

test('buildClaudeCommand throws on invalid CLAUDE_EFFORT', () => {
  const prev = process.env.CLAUDE_EFFORT;
  try {
    process.env.CLAUDE_EFFORT = 'turbo';
    assert.throws(
      () => buildClaudeCommand({ remoteControlName: 'MacMini-x', continueExisting: false }),
      { code: 'INVALID_SETTINGS', message: /invalid effort/ },
    );
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_EFFORT;
    else process.env.CLAUDE_EFFORT = prev;
  }
});

test('buildClaudeCommand throws on invalid CLAUDE_MODEL', () => {
  const prev = process.env.CLAUDE_MODEL;
  try {
    process.env.CLAUDE_MODEL = 'bad model name!';
    assert.throws(
      () => buildClaudeCommand({ remoteControlName: 'MacMini-x', continueExisting: false }),
      { code: 'INVALID_SETTINGS', message: /invalid model/ },
    );
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_MODEL;
    else process.env.CLAUDE_MODEL = prev;
  }
});

// tmux joins the returned argv into a single string and runs it through
// `$SHELL -c`, so the allow-list regexes in buildClaudeCommand are the only
// thing standing between a malformed name and command injection. These tests
// pin that boundary: relaxing the regex to permit any of these characters
// would make the join exploitable.
const SHELL_METACHARACTERS = [
  'a;id',
  'a&&id',
  'a||id',
  'a|id',
  'a$(id)',
  'a`id`',
  'a b',
  'a>b',
  'a<b',
  'a\nid',
  'a&id',
  "a'id",
  'a"id',
  'a*',
  'a~',
];

test('buildClaudeCommand rejects remote-control names with shell metacharacters', () => {
  for (const name of SHELL_METACHARACTERS) {
    assert.throws(
      () => buildClaudeCommand({ remoteControlName: name, continueExisting: false }),
      { code: 'INVALID_REMOTE_CONTROL_NAME' },
      `expected rejection for ${JSON.stringify(name)}`,
    );
  }
});

test('buildClaudeCommand rejects CLAUDE_MODEL with shell metacharacters', () => {
  const prev = process.env.CLAUDE_MODEL;
  try {
    for (const model of SHELL_METACHARACTERS) {
      process.env.CLAUDE_MODEL = model;
      assert.throws(
        () => buildClaudeCommand({ remoteControlName: 'MacMini-x', continueExisting: false }),
        { code: 'INVALID_SETTINGS', message: /invalid model/ },
        `expected rejection for ${JSON.stringify(model)}`,
      );
    }
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_MODEL;
    else process.env.CLAUDE_MODEL = prev;
  }
});

test('buildRemoteControlName rejects prefixes with shell metacharacters', () => {
  const prev = process.env.REMOTE_CONTROL_PREFIX;
  try {
    for (const prefix of SHELL_METACHARACTERS) {
      process.env.REMOTE_CONTROL_PREFIX = prefix;
      assert.throws(
        () => buildRemoteControlName('safeproject'),
        { code: 'INVALID_REMOTE_CONTROL_NAME', message: /unsafe remote-control prefix/ },
        `expected rejection for ${JSON.stringify(prefix)}`,
      );
    }
  } finally {
    if (prev === undefined) delete process.env.REMOTE_CONTROL_PREFIX;
    else process.env.REMOTE_CONTROL_PREFIX = prev;
  }
});

test('every token buildClaudeCommand emits is safe to join with spaces', () => {
  const args = buildClaudeCommand({
    remoteControlName: 'MacMini-ClaudeMarketplace',
    continueExisting: true,
  });
  for (const token of args) {
    assert.match(token, /^[a-zA-Z0-9._-]+$/, `unsafe token: ${JSON.stringify(token)}`);
  }
});

function withEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('buildClaudeCommand per-project overrides win over the global env', () => {
  withEnv({ CLAUDE_MODEL: 'claude-sonnet-4-6', CLAUDE_EFFORT: 'medium' }, () => {
    const args = buildClaudeCommand({
      remoteControlName: 'MacMini-x',
      continueExisting: false,
      overrides: { model: 'claude-opus-5-5', effort: 'high' },
    });
    assert.deepEqual(args.slice(args.indexOf('--model'), args.indexOf('--model') + 4), ['--model', 'claude-opus-5-5', '--effort', 'high']);
  });
});

test('buildClaudeCommand falls back to the env for keys the overrides leave out', () => {
  withEnv({ CLAUDE_MODEL: 'claude-haiku-4-5', CLAUDE_EFFORT: 'low' }, () => {
    const args = buildClaudeCommand({ remoteControlName: 'MacMini-x', continueExisting: false, overrides: { effort: 'high' } });
    assert.ok(args.includes('claude-haiku-4-5'));
    assert.ok(args.includes('high'));
  });
});

test('buildClaudeCommand skip_permissions override turns prompts off and on per project', () => {
  withEnv({ CLAUDE_SKIP_PERMISSIONS: 'false' }, () => {
    const on = buildClaudeCommand({ remoteControlName: 'MacMini-x', continueExisting: false, overrides: { skip_permissions: true } });
    assert.ok(on.includes('--dangerously-skip-permissions'));
  });
  withEnv({ CLAUDE_SKIP_PERMISSIONS: 'true' }, () => {
    const off = buildClaudeCommand({ remoteControlName: 'MacMini-x', continueExisting: false, overrides: { skip_permissions: false } });
    assert.ok(!off.includes('--dangerously-skip-permissions'));
  });
});

test('buildClaudeCommand rejects unsafe override values', () => {
  for (const overrides of [{ model: 'x; rm -rf ~' }, { model: 'm'.repeat(65) }, { model: 42 }, { effort: 'max' }]) {
    assert.throws(() => buildClaudeCommand({ remoteControlName: 'MacMini-x', continueExisting: false, overrides }), JSON.stringify(overrides));
  }
});

test('globalClaudeSettings reports the env values and defaults', () => {
  withEnv({ CLAUDE_MODEL: 'claude-opus-5-5', CLAUDE_EFFORT: 'high', CLAUDE_SKIP_PERMISSIONS: 'true' }, () => {
    assert.deepEqual(globalClaudeSettings(), { model: 'claude-opus-5-5', effort: 'high', skip_permissions: true });
  });
  assert.deepEqual(globalClaudeSettings(), { model: 'claude-sonnet-4-6', effort: 'medium', skip_permissions: false });
});

test('encodeProjectPath converts slashes to dashes', () => {
  assert.equal(encodeProjectPath('/a/b/c'), '-a-b-c');
});

test('encodeProjectPath converts dots to dashes (matches claude CLI)', () => {
  assert.equal(
    encodeProjectPath('/Users/me/git/PropagateHosting.com'),
    '-Users-me-git-PropagateHosting-com',
  );
});

test('encodeProjectPath converts underscores and other symbols to dashes (matches claude CLI)', () => {
  // Claude stores ~/git/acme-1234_example.edu
  // history under -Users-<user>-git-acme-1234-example-edu.
  assert.equal(encodeProjectPath('/Users/me/git/acme-1234_example.edu'), '-Users-me-git-acme-1234-example-edu');
  assert.equal(encodeProjectPath('/Users/me/git/widgets-5678_example.com-wp'), '-Users-me-git-widgets-5678-example-com-wp');
});

test('hasExistingSession finds history for dotted project names', async (t) => {
  const home = await fakeHome(t);
  const projectDir = '/tmp/foo.com';
  const encoded = '-tmp-foo-com';
  const histDir = path.join(home, '.claude', 'projects', encoded);
  await fs.mkdir(histDir, { recursive: true });
  await fs.writeFile(path.join(histDir, 'abc.jsonl'), '{}\n');

  assert.equal(await hasExistingSession(projectDir), true);
});

test('hasExistingSession is false when project history does not exist', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ccfleet-claude-'));
  try {
    assert.equal(await hasExistingSession(tmp), false);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('hasExistingSession is true when a .jsonl exists', async (t) => {
  const home = await fakeHome(t);
  const projectDir = '/tmp/fakeproj';
  const encoded = projectDir.replace(/\//g, '-');
  const histDir = path.join(home, '.claude', 'projects', encoded);
  await fs.mkdir(histDir, { recursive: true });
  await fs.writeFile(path.join(histDir, 'abc.jsonl'), '{}\n');

  assert.equal(await hasExistingSession(projectDir), true);
});

test('ensureProjectTrusted creates ~/.claude.json when missing', async (t) => {
  const home = await fakeHome(t);
  const projectDir = '/tmp/freshproj';

  const granted = await ensureProjectTrusted(projectDir);
  assert.equal(granted, true);

  const config = JSON.parse(await fs.readFile(path.join(home, '.claude.json'), 'utf8'));
  assert.equal(config.projects[projectDir].hasTrustDialogAccepted, true);
});

test('ensureProjectTrusted preserves existing project entries', async (t) => {
  const home = await fakeHome(t);
  const existingProject = '/tmp/already';
  const newProject = '/tmp/freshproj';

  await fs.writeFile(
    path.join(home, '.claude.json'),
    JSON.stringify({
      projects: {
        [existingProject]: {
          hasTrustDialogAccepted: true,
          allowedTools: ['Read'],
          lastCost: 0.42,
        },
      },
    }),
  );

  const granted = await ensureProjectTrusted(newProject);
  assert.equal(granted, true);

  const config = JSON.parse(await fs.readFile(path.join(home, '.claude.json'), 'utf8'));
  assert.equal(config.projects[existingProject].allowedTools[0], 'Read');
  assert.equal(config.projects[existingProject].lastCost, 0.42);
  assert.equal(config.projects[newProject].hasTrustDialogAccepted, true);
});

test('ensureProjectTrusted returns false when already trusted', async (t) => {
  const home = await fakeHome(t);
  const projectDir = '/tmp/already';

  await fs.writeFile(
    path.join(home, '.claude.json'),
    JSON.stringify({
      projects: {
        [projectDir]: { hasTrustDialogAccepted: true, lastCost: 0.42 },
      },
    }),
  );

  const granted = await ensureProjectTrusted(projectDir);
  assert.equal(granted, false);

  const config = JSON.parse(await fs.readFile(path.join(home, '.claude.json'), 'utf8'));
  assert.equal(config.projects[projectDir].lastCost, 0.42);
});

test('ensureProjectTrusted throws on malformed JSON instead of clobbering', async (t) => {
  const home = await fakeHome(t);
  await fs.writeFile(path.join(home, '.claude.json'), '{ not valid json');

  await assert.rejects(() => ensureProjectTrusted('/tmp/x'));
});

// ---- roots reached through a symlink ----

test('trust and history use the real path when the root is a symlink', async (t) => {
  const home = await fs.realpath(await fakeHome(t));
  const realDir = path.join(home, 'disk', 'app');
  await fs.mkdir(realDir, { recursive: true });
  await fs.symlink(path.join(home, 'disk'), path.join(home, 'git'));
  const linked = path.join(home, 'git', 'app');
  const root = { path: path.join(home, 'git') };
  const dir = await claudePath({ dir: linked, root });
  assert.equal(dir, realDir);
  await assert.rejects(claudePath({ dir: path.join(home, 'disk', 'app'), root }), { code: 'INVALID_PROJECT' });
  assert.equal(await claudePath({ dir: path.join(root.path, 'new'), root }), path.join(root.path, 'new'));

  // Trust on the link path alone does not count: Claude never reads it.
  await fs.writeFile(path.join(home, '.claude.json'), JSON.stringify({ projects: { [linked]: { hasTrustDialogAccepted: true } } }));
  assert.equal(await ensureProjectTrusted(dir), true);
  const config = JSON.parse(await fs.readFile(path.join(home, '.claude.json'), 'utf8'));
  assert.equal(config.projects[realDir].hasTrustDialogAccepted, true);
  assert.equal(await ensureProjectTrusted(dir), false);

  assert.equal(await hasExistingSession(dir), false);
  const history = path.join(home, '.claude', 'projects', encodeProjectPath(realDir));
  await fs.mkdir(history, { recursive: true });
  await fs.writeFile(path.join(history, 'a.jsonl'), '{}\n');
  assert.equal(await hasExistingSession(dir), true);
});
