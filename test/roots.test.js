'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const roots = require('../lib/roots');

const home = os.homedir();

function parse(gitRoot, rootsSpec) {
  return roots.parseRootsConfig({ gitRoot, rootsSpec });
}

function withEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// ---- parseRootsConfig -----------------------------------------------------

test('parseRootsConfig with only GIT_ROOT gives one default root', () => {
  assert.deepEqual(parse('/srv/git', ''), [{ key: 'default', path: '/srv/git', isDefault: true }]);
});

test('parseRootsConfig keeps CCFLEET_ROOTS order after the default root', () => {
  const list = parse('/srv/git', 'client-1=/srv/one, client-2=/srv/two ,side=~/side');
  assert.deepEqual(list.map((r) => r.key), ['default', 'client-1', 'client-2', 'side']);
  assert.equal(list[3].path, path.join(home, 'side'));
  assert.ok(list.slice(1).every((r) => r.isDefault === false));
});

test('parseRootsConfig works with CCFLEET_ROOTS alone', () => {
  assert.deepEqual(parse('', 'work=/srv/work').map((r) => r.key), ['work']);
});

test('parseRootsConfig expands ~ and normalizes paths', () => {
  assert.equal(parse('~', '')[0].path, home);
  assert.equal(parse('/srv/git/../git/', '')[0].path, '/srv/git');
});

test('parseRootsConfig ignores empty entries from stray commas', () => {
  assert.deepEqual(parse('', ',work=/srv/work,,').map((r) => r.key), ['work']);
});

test('parseRootsConfig rejects bad configurations with a clear message', () => {
  const cases = [
    [['', ''], /Set GIT_ROOT, CCFLEET_ROOTS/],
    [['relative/git', ''], /GIT_ROOT: path must be absolute/],
    [['', 'work=relative'], /must be absolute/],
    [['', 'work'], /must look like key=\/path/],
    [['', '=/srv/x'], /must look like key=\/path/],
    [['', 'work='], /has no path/],
    [['', 'Work=/srv/w'], /lowercase letters/],
    [['', 'my work=/srv/w'], /lowercase letters/],
    [['', '-work=/srv/w'], /lowercase letters/],
    [['', `${'a'.repeat(25)}=/srv/w`], /at most 24/],
    [['', 'default=/srv/w'], /cannot use the key "default"/],
    [['', 'a=/srv/a,a=/srv/b'], /lists "a" twice/],
    [['/srv/git', 'work=/srv/git'], /same folder/],
    [['/srv/git', 'work=/srv/git/'], /same folder/],
    [['', Array.from({ length: roots.MAX_ROOTS + 1 }, (_, i) => `r${i}=/srv/r${i}`).join(',')], /At most/],
  ];
  for (const [[gitRoot, spec], message] of cases) {
    assert.throws(() => parse(gitRoot, spec), (err) => {
      assert.equal(err.code, 'ROOTS_CONFIG_INVALID');
      assert.match(err.message, message);
      return true;
    }, `${gitRoot} | ${spec}`);
  }
});

test('parseRootsConfig allows a root inside another root', () => {
  assert.deepEqual(parse('/srv/git', 'clients=/srv/git/clients,deep=/srv/git/x/y').map((r) => r.key), ['default', 'clients', 'deep']);
});

test('resolveProject refuses a folder that is or holds another root', () => {
  withEnv({ GIT_ROOT: '/srv/git', CCFLEET_ROOTS: 'clients=/srv/git/clients,deep=/srv/git/x/y' }, () => {
    assert.throws(() => roots.resolveProject(undefined, 'clients'), { code: 'PROJECT_IS_ROOT', message: /holds the root "clients"/ });
    assert.throws(() => roots.resolveProject(undefined, 'x'), { code: 'PROJECT_IS_ROOT' });
    assert.equal(roots.resolveProject('clients', 'api').dir, '/srv/git/clients/api');
    assert.equal(roots.resolveProject(undefined, 'other').dir, '/srv/git/other');
  });
});

test('parseRootsConfig allows sibling roots that share a name prefix', () => {
  assert.deepEqual(parse('', 'a=/srv/work,b=/srv/work2').map((r) => r.key), ['a', 'b']);
});

// ---- keys and session names ----------------------------------------------

test('projectKey leaves default-root projects unscoped', () => {
  assert.equal(roots.projectKey('default', 'api'), 'api');
  assert.equal(roots.projectKey('work', 'api'), 'work/api');
});

test('parseProjectKey round-trips and rejects malformed keys', () => {
  assert.deepEqual(roots.parseProjectKey('api'), { rootKey: 'default', name: 'api' });
  assert.deepEqual(roots.parseProjectKey('work/PropagateHosting.com'), { rootKey: 'work', name: 'PropagateHosting.com' });
  for (const bad of ['', 'default/api', 'a/b/c', 'Work/api', '/api', 'work/', 'work/..', 'work/a b', null, 42]) {
    assert.equal(roots.parseProjectKey(bad), null, JSON.stringify(bad));
    assert.equal(roots.isValidProjectKey(bad), false);
  }
});

test('sessionNameFor prefixes only non-default roots', () => {
  assert.equal(roots.sessionNameFor('default', 'PropagateHosting.com'), 'PropagateHosting_com');
  assert.equal(roots.sessionNameFor('client-1', 'api'), 'client-1-api');
});

// ---- resolveProject -------------------------------------------------------

test('resolveProject builds the full identity for a project', () => {
  withEnv({ GIT_ROOT: '/srv/git', CCFLEET_ROOTS: 'work=/srv/work' }, () => {
    assert.deepEqual(roots.resolveProject('work', 'api'), {
      root: { key: 'work', path: '/srv/work', isDefault: false },
      name: 'api',
      key: 'work/api',
      dir: '/srv/work/api',
      sessionName: 'work-api',
    });
    assert.equal(roots.resolveProject(undefined, 'api').dir, '/srv/git/api');
  });
});

test('resolveProject rejects bad roots and names', () => {
  withEnv({ GIT_ROOT: undefined, CCFLEET_ROOTS: 'work=/srv/work' }, () => {
    assert.throws(() => roots.resolveProject(undefined, 'api'), { code: 'UNKNOWN_ROOT', message: /root is required/ });
    assert.throws(() => roots.resolveProject('home', 'api'), { code: 'UNKNOWN_ROOT' });
    assert.throws(() => roots.resolveProject('../x', 'api'), { code: 'INVALID_ROOT' });
    assert.throws(() => roots.resolveProject('work', '..'), { code: 'INVALID_PROJECT' });
    assert.throws(() => roots.resolveProject('work', 'a/b'), { code: 'INVALID_PROJECT' });
  });
});

test('getRoots follows environment changes', () => {
  withEnv({ GIT_ROOT: '/srv/git', CCFLEET_ROOTS: undefined }, () => {
    assert.deepEqual(roots.getRoots().map((r) => r.key), ['default']);
    process.env.CCFLEET_ROOTS = 'side=/srv/side';
    assert.deepEqual(roots.getRoots().map((r) => r.key), ['default', 'side']);
  });
});

test('getRoots returns copies callers cannot mutate', () => {
  withEnv({ GIT_ROOT: '/srv/git', CCFLEET_ROOTS: undefined }, () => {
    roots.getRoots()[0].path = '/etc';
    assert.equal(roots.getRoots()[0].path, '/srv/git');
  });
});

test('displayPath abbreviates the home directory', () => {
  assert.equal(roots.displayPath(path.join(home, 'git')), '~/git');
  assert.equal(roots.displayPath('/srv/git'), '/srv/git');
});
