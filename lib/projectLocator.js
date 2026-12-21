'use strict';

// Maps a Claude session's working directory to a project. Both sides are
// resolved to real paths, because roots may be symlinks and Claude reports
// the resolved path. Roots are resolved on each use: the disk behind a
// symlinked root may mount after ccfleet starts.

const fs = require('fs/promises');
const path = require('path');
const { getRoots, isInside, resolveProject } = require('./roots');

const MAX_SESSIONS = 500;
const LOOKUP_ERRORS = new Set(['INVALID_PROJECT', 'INVALID_ROOT', 'UNKNOWN_ROOT', 'PROJECT_IS_ROOT']);

async function realpathOrNull(p) {
  try {
    return await fs.realpath(p);
  } catch (err) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG'].includes(err.code)) return null;
    throw err;
  }
}

// The project key for a folder in or under a project, or null.
async function projectKeyForDir(dir) {
  const real = await realpathOrNull(dir);
  if (!real) return null;
  const roots = await Promise.all(getRoots().map(async (r) => ({ key: r.key, real: await realpathOrNull(r.path) })));
  // With nested roots the innermost one owns the folder.
  const root = roots
    .filter((r) => r.real && r.real !== real && isInside(real, r.real))
    .sort((a, b) => b.real.length - a.real.length)[0];
  if (!root) return null;
  const [name] = path.relative(root.real, real).split(path.sep);
  try {
    return resolveProject(root.key, name).key;
  } catch (err) {
    if (LOOKUP_ERRORS.has(err.code)) return null;
    throw err;
  }
}

// Claude's cwd follows its `cd` commands, so a session stays with the project
// it was first seen in. A session start looks the project up again: that is
// where a renamed project's session reports its new folder.
function createProjectLocator() {
  const bySession = new Map();

  return async function locate({ sessionId, cwd, isStart }) {
    const known = bySession.get(sessionId);
    if (known && !isStart) return known;
    const key = (await projectKeyForDir(cwd)) ?? known ?? null;
    if (key) {
      bySession.delete(sessionId);
      bySession.set(sessionId, key);
      if (bySession.size > MAX_SESSIONS) bySession.delete(bySession.keys().next().value);
    }
    return key;
  };
}

module.exports = { createProjectLocator, projectKeyForDir };
