'use strict';

const os = require('os');
const path = require('path');
const { isValidProjectName, toSessionName } = require('./sanitize');
const { codedError } = require('./stateDir');

// GIT_ROOT becomes this root. Its projects keep unprefixed session names and
// unscoped state keys, so installs from before roots existed need no migration.
const DEFAULT_ROOT_KEY = 'default';
const ROOT_KEY_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
const MAX_ROOTS = 20;

function isValidRootKey(key) {
  return typeof key === 'string' && (key === DEFAULT_ROOT_KEY || ROOT_KEY_RE.test(key));
}

function configError(message) {
  return codedError('ROOTS_CONFIG_INVALID', message);
}

function expandPath(raw, label) {
  const home = os.homedir();
  let p = raw;
  if (p === '~') p = home;
  else if (p.startsWith('~/')) p = path.join(home, p.slice(2));
  if (!path.isAbsolute(p)) throw configError(`${label}: path must be absolute or start with ~/ (got "${raw}")`);
  return path.resolve(p);
}

function isInside(child, parent) {
  return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

function parseRootsConfig({ gitRoot, rootsSpec }) {
  const roots = [];
  if (gitRoot) {
    roots.push({ key: DEFAULT_ROOT_KEY, path: expandPath(gitRoot, 'GIT_ROOT'), isDefault: true });
  }
  if (rootsSpec) {
    for (const entry of rootsSpec.split(',').map((e) => e.trim()).filter(Boolean)) {
      const eq = entry.indexOf('=');
      if (eq < 1) throw configError(`CCFLEET_ROOTS entry "${entry}" must look like key=/path`);
      const key = entry.slice(0, eq).trim();
      const rawPath = entry.slice(eq + 1).trim();
      if (key === DEFAULT_ROOT_KEY) throw configError('CCFLEET_ROOTS cannot use the key "default"; that is GIT_ROOT');
      if (!ROOT_KEY_RE.test(key)) {
        throw configError(`CCFLEET_ROOTS key "${key}" must be lowercase letters, digits and dashes, start with a letter or digit, and be at most 24 characters`);
      }
      if (roots.some((r) => r.key === key)) throw configError(`CCFLEET_ROOTS lists "${key}" twice`);
      if (!rawPath) throw configError(`CCFLEET_ROOTS entry "${key}" has no path`);
      roots.push({ key, path: expandPath(rawPath, `CCFLEET_ROOTS ${key}`), isDefault: false });
    }
  }
  if (roots.length === 0) throw configError('Set GIT_ROOT, CCFLEET_ROOTS, or both');
  if (roots.length > MAX_ROOTS) throw configError(`At most ${MAX_ROOTS} roots are supported`);
  // Nesting is allowed (e.g. ~/git/clients inside ~/git); the outer root skips
  // the inner root's folder. Two roots on one folder would list it twice.
  for (let i = 0; i < roots.length; i++) {
    for (let j = i + 1; j < roots.length; j++) {
      if (roots[i].path === roots[j].path) {
        throw configError(`Roots "${roots[i].key}" and "${roots[j].key}" point at the same folder (${roots[i].path})`);
      }
    }
  }
  return roots;
}

let cacheId = null;
let cacheRoots = null;

// Parses process.env on each call but only re-validates when the values
// change, so a config reload takes effect without a restart.
function getRoots() {
  const gitRoot = process.env.GIT_ROOT || '';
  const rootsSpec = process.env.CCFLEET_ROOTS || '';
  const id = `${gitRoot}\0${rootsSpec}`;
  if (id !== cacheId) {
    cacheRoots = parseRootsConfig({ gitRoot, rootsSpec });
    cacheId = id;
  }
  return cacheRoots.map((r) => ({ ...r }));
}

function getRoot(key) {
  return getRoots().find((r) => r.key === key) || null;
}

function projectKey(rootKey, name) {
  return rootKey === DEFAULT_ROOT_KEY ? name : `${rootKey}/${name}`;
}

function parseProjectKey(key) {
  if (typeof key !== 'string') return null;
  const slash = key.indexOf('/');
  const rootKey = slash === -1 ? DEFAULT_ROOT_KEY : key.slice(0, slash);
  const name = slash === -1 ? key : key.slice(slash + 1);
  if (rootKey === DEFAULT_ROOT_KEY && slash !== -1) return null;
  if (!isValidRootKey(rootKey) || !isValidProjectName(name)) return null;
  return { rootKey, name };
}

function isValidProjectKey(key) {
  return parseProjectKey(key) !== null;
}

function sessionNameFor(rootKey, name) {
  const base = toSessionName(name);
  return rootKey === DEFAULT_ROOT_KEY ? base : `${rootKey}-${base}`;
}

// Resolves a (root, project name) pair from a request. `rootKey` undefined
// means the default root.
function resolveProject(rootKey, name) {
  const key = rootKey === undefined ? DEFAULT_ROOT_KEY : rootKey;
  if (!isValidRootKey(key)) throw codedError('INVALID_ROOT', 'invalid root');
  if (!isValidProjectName(name)) throw codedError('INVALID_PROJECT', 'invalid project name');
  const root = getRoot(key);
  if (!root) {
    throw codedError('UNKNOWN_ROOT', rootKey === undefined ? 'root is required: no GIT_ROOT is configured' : `root "${key}" is not configured`);
  }
  const dir = path.resolve(root.path, name);
  if (path.dirname(dir) !== root.path || !isInside(dir, root.path) || dir === root.path) {
    throw codedError('INVALID_PROJECT', 'invalid project name');
  }
  const inner = getRoots().find((r) => r.key !== root.key && isInside(r.path, dir));
  if (inner) throw codedError('PROJECT_IS_ROOT', `"${name}" holds the root "${inner.key}", so it is not a project of this root`);
  return {
    root,
    name,
    key: projectKey(root.key, name),
    dir,
    sessionName: sessionNameFor(root.key, name),
  };
}

function displayPath(p) {
  const home = os.homedir();
  return isInside(p, home) ? `~${p.slice(home.length)}` : p;
}

module.exports = {
  DEFAULT_ROOT_KEY,
  MAX_ROOTS,
  displayPath,
  getRoot,
  getRoots,
  isInside,
  isValidProjectKey,
  isValidRootKey,
  parseProjectKey,
  parseRootsConfig,
  projectKey,
  resolveProject,
  sessionNameFor,
};
