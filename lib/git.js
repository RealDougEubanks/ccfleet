'use strict';

const { execFile } = require('child_process');
const fs = require('fs/promises');
const path = require('path');

const EXEC_TIMEOUT_MS = 5000;
// Conservative: only common URL-safe characters expected in repo names.
const REPO_NAME_RE = /^[a-zA-Z0-9._-]+$/;

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: EXEC_TIMEOUT_MS, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });
}

function parseOriginProjectName(url) {
  if (typeof url !== 'string') return null;
  let s = url.trim();
  if (!s) return null;

  if (s.endsWith('.git')) s = s.slice(0, -4);
  s = s.replace(/\/+$/, '');

  const match = s.match(/[^/:]+$/);
  if (!match) return null;

  const name = match[0];
  return REPO_NAME_RE.test(name) ? name : null;
}

async function getOriginUrl(projectDir) {
  try {
    const { stdout } = await run('git', ['-C', projectDir, 'remote', 'get-url', 'origin']);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function resolveProjectIdentity(projectDir) {
  const dirName = path.basename(projectDir);
  const originUrl = await getOriginUrl(projectDir);
  const fromOrigin = parseOriginProjectName(originUrl);
  return fromOrigin || dirName;
}

// After a repo folder moves, git's worktree links still hold the old path.
// `oldDirs` are the paths the repo was known by. Returns how many linked
// worktrees were repaired. Worktrees whose folder is gone are left alone.
async function repairWorktrees(newDir, oldDirs) {
  const dotGit = path.join(newDir, '.git');
  if (!(await fs.stat(dotGit)).isDirectory()) {
    // The project is itself a linked worktree: fix the link back to it.
    await run('git', ['-C', newDir, 'worktree', 'repair']);
    return 1;
  }
  let names;
  try {
    names = await fs.readdir(path.join(dotGit, 'worktrees'));
  } catch (err) {
    if (err.code === 'ENOENT') return 0;
    throw err;
  }
  const found = [];
  for (const name of names) {
    let dir;
    try {
      dir = path.dirname((await fs.readFile(path.join(dotGit, 'worktrees', name, 'gitdir'), 'utf8')).trim());
      const old = oldDirs.find((d) => dir.startsWith(d + path.sep));
      if (old) dir = path.join(newDir, dir.slice(old.length + 1));
      await fs.access(path.join(dir, '.git'));
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') continue;
      throw err;
    }
    found.push(dir);
  }
  if (found.length) await run('git', ['-C', newDir, 'worktree', 'repair', ...found]);
  return found.length;
}

module.exports = {
  getOriginUrl,
  parseOriginProjectName,
  repairWorktrees,
  resolveProjectIdentity,
};
