'use strict';

const fs = require('fs/promises');
const path = require('path');
const { isValidProjectName, toSessionName } = require('./sanitize');
const { isInside, projectKey, sessionNameFor } = require('./roots');

async function listProjects(gitRoot) {
  let entries;
  try {
    entries = await fs.readdir(gitRoot, { withFileTypes: true });
  } catch (err) {
    const wrapped = new Error(`cannot read GIT_ROOT (${gitRoot}): ${err.code || err.message}`);
    wrapped.cause = err;
    throw wrapped;
  }

  const projects = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!isValidProjectName(entry.name)) continue;

    const gitPath = path.join(gitRoot, entry.name, '.git');
    let hasGit = false;
    try {
      await fs.access(gitPath);
      hasGit = true;
    } catch {
      // hasGit stays false
    }
    if (!hasGit) continue;

    projects.push({
      name: entry.name,
      session_name: toSessionName(entry.name),
      has_git: true,
    });
  }
  projects.sort((a, b) => a.name.localeCompare(b.name));
  return projects;
}

async function projectExists(gitRoot, projectName) {
  if (!isValidProjectName(projectName)) return false;
  const target = path.join(gitRoot, projectName);
  // Belt-and-suspenders: confirm the resolved path is still within gitRoot.
  // isValidProjectName already blocks '/' and '..', so this never fires in
  // practice, but it gives CodeQL a statically verifiable containment proof.
  if (!path.resolve(target).startsWith(path.resolve(gitRoot) + path.sep)) return false;
  try {
    const stat = await fs.stat(target);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

// One unreadable root must not hide the others, so its failure is reported
// in `rootErrors` instead of thrown.
async function listAllProjects(roots) {
  const results = await Promise.all(roots.map(async (root) => {
    try {
      return { root, projects: await listProjects(root.path) };
    } catch (err) {
      return { root, error: err };
    }
  }));

  const projects = [];
  const rootErrors = [];
  for (const { root, projects: list, error } of results) {
    if (error) {
      rootErrors.push({ root: root.key, error });
      continue;
    }
    // A folder that is or holds another root belongs to that root.
    const innerRoots = roots.filter((r) => r !== root && isInside(r.path, root.path));
    for (const p of list) {
      const dir = path.join(root.path, p.name);
      if (innerRoots.some((r) => isInside(r.path, dir))) continue;
      projects.push({
        name: p.name,
        root: root.key,
        key: projectKey(root.key, p.name),
        session_name: sessionNameFor(root.key, p.name),
        has_git: true,
        session_conflict: false,
      });
    }
  }

  // "work-api" in the default root and "api" in root "work" map to the same
  // tmux session, as do "a.b" and "a_b". Neither may start a session.
  const bySession = new Map();
  for (const p of projects) bySession.set(p.session_name, (bySession.get(p.session_name) || 0) + 1);
  for (const p of projects) p.session_conflict = bySession.get(p.session_name) > 1;

  return { projects, rootErrors };
}

module.exports = { listAllProjects, listProjects, projectExists };
