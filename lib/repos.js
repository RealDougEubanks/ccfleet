'use strict';

const { execFile } = require('child_process');
const fs = require('fs/promises');
const path = require('path');
const { isValidProjectName } = require('./sanitize');
const { parseOriginProjectName } = require('./git');
const { DEFAULT_ROOT_KEY, projectKey } = require('./roots');
const { codedError } = require('./stateDir');

const MAX_URL_LENGTH = 2048;
const MAX_CONCURRENT_CLONES = 3;
const INIT_TIMEOUT_MS = 10 * 1000;
const CLONE_TIMEOUT_MS = 30 * 60 * 1000;
// Finished and failed clones stay visible this long so the dashboard can
// report the outcome on its next poll.
const JOB_RETENTION_MS = 15 * 60 * 1000;
const MAX_ERROR_LENGTH = 300;

// Stricter than isValidProjectName: a new folder must start with a letter or
// digit, so it can never look like a hidden file or a command-line flag.
const NEW_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const PRINTABLE_RE = /^[\x21-\x7e]+$/;
const HOST_RE = /^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$/;
const SSH_USER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const SCP_RE = /^([a-zA-Z0-9][a-zA-Z0-9._-]*)@([a-zA-Z0-9][a-zA-Z0-9.-]*):([a-zA-Z0-9._~][a-zA-Z0-9._~/-]*)$/;

function isValidNewRepoName(name) {
  return isValidProjectName(name) && NEW_NAME_RE.test(name);
}

function invalidUrl(reason) {
  return codedError('INVALID_CLONE_URL', reason);
}

// Accepts https://, ssh:// and scp-style user@host:path. Everything else is
// refused, including file://, local paths and git's ext:: transport, which
// runs an arbitrary command.
function validateCloneUrl(input) {
  if (typeof input !== 'string') throw invalidUrl('URL is required');
  const url = input.trim();
  if (!url) throw invalidUrl('URL is required');
  if (url.length > MAX_URL_LENGTH) throw invalidUrl(`URL is longer than ${MAX_URL_LENGTH} characters`);
  if (!PRINTABLE_RE.test(url)) throw invalidUrl('URL contains spaces or unsupported characters');

  if (/^(https|ssh):\/\//i.test(url)) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw invalidUrl('URL is not valid');
    }
    if (!HOST_RE.test(parsed.hostname)) throw invalidUrl('URL host is not valid');
    if (parsed.search || parsed.hash) throw invalidUrl('URL must not contain ? or #');
    if (parsed.pathname.length < 2) throw invalidUrl('URL has no repository path');
    if (parsed.protocol === 'https:' && (parsed.username || parsed.password)) {
      throw invalidUrl('Do not put credentials in the URL — they would be saved in .git/config. Use a git credential helper instead.');
    }
    if (parsed.protocol === 'ssh:') {
      if (parsed.password) throw invalidUrl('Do not put a password in the URL');
      if (parsed.username && !SSH_USER_RE.test(parsed.username)) throw invalidUrl('URL user name is not valid');
    }
    return url;
  }

  const scp = SCP_RE.exec(url);
  if (scp && HOST_RE.test(scp[2])) return url;

  throw invalidUrl('Use an https://, ssh:// or git@host:owner/repo URL');
}

function projectPath(gitRoot, projectName) {
  const root = path.resolve(gitRoot);
  const target = path.resolve(root, projectName);
  if (path.dirname(target) !== root || !target.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) {
    throw codedError('INVALID_PROJECT', 'invalid project name');
  }
  return target;
}

function assertNewRepoName(projectName) {
  if (!isValidNewRepoName(projectName)) {
    throw codedError('INVALID_PROJECT', 'Folder names must start with a letter or digit and use only letters, digits, dot, dash and underscore (max 64)');
  }
}

// mkdir without `recursive` fails when anything already has the name, which
// makes the "never overwrite" check atomic instead of check-then-create.
async function reserveProjectDir(gitRoot, projectName) {
  assertNewRepoName(projectName);
  const target = projectPath(gitRoot, projectName);
  try {
    await fs.mkdir(target);
  } catch (err) {
    if (err.code === 'EEXIST') {
      throw codedError(
        'PROJECT_EXISTS',
        `"${projectName}" already exists in this root and ccfleet will not overwrite it. `
          + 'Remove the old folder yourself, or clone the repo by hand into a different folder name.',
      );
    }
    throw err;
  }
  return target;
}

// Only ever called on a directory reserveProjectDir just created.
async function releaseProjectDir(target) {
  await fs.rm(target, { recursive: true, force: true });
}

function defaultRunGit(args, { timeout, env }) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { timeout, env }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });
}

function gitEnv() {
  return {
    ...process.env,
    // Fail instead of waiting for a password prompt nobody can answer.
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'https:ssh',
    // BatchMode makes ssh fail on an unknown host key or a passphrase prompt
    // rather than hang; an explicit GIT_SSH_COMMAND from the operator wins.
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes',
  };
}

function gitErrorMessage(err) {
  if (err.killed) return 'git timed out';
  const lines = String(err.stderr || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const line = lines.reverse().find((l) => l.startsWith('fatal:')) || lines[0] || err.message || 'git failed';
  return line.replace(/[^\x20-\x7e]/g, '').slice(0, MAX_ERROR_LENGTH);
}

async function gitInit(target, runGit = defaultRunGit) {
  await runGit(['init', '--quiet', target], { timeout: INIT_TIMEOUT_MS, env: gitEnv() });
}

// ---- clone jobs ----

const jobs = new Map();
let activeClones = 0;

function snapshot(job) {
  const { project_name, root, key, url, status, started_at, finished_at, error } = job;
  return { project_name, root, key, url, status, started_at, finished_at, error };
}

function prune(now = Date.now()) {
  for (const [name, job] of jobs) {
    if (job.finished_at && now - Date.parse(job.finished_at) > JOB_RETENTION_MS) jobs.delete(name);
  }
}

function listClones() {
  prune();
  return [...jobs.values()].map(snapshot).sort((a, b) => a.started_at.localeCompare(b.started_at));
}

// Both take a project key (see roots.projectKey), not a bare name.
function waitForClone(key) {
  const job = jobs.get(key);
  return job ? job.done : Promise.resolve();
}

function isCloning(key) {
  const job = jobs.get(key);
  return Boolean(job && job.status === 'cloning');
}

// Resolves once the target folder is reserved and git is running; the clone
// itself finishes in the background and is reported through listClones().
// `checkName` gets the folder name before anything is made and can throw to
// refuse it. `prepare` runs after the folder is reserved and before git
// starts, and gets the project key.
async function startClone({
  gitRoot, rootKey = DEFAULT_ROOT_KEY, url, name, logger,
  checkName = async () => {}, prepare = async () => {}, runGit = defaultRunGit,
}) {
  const cleanUrl = validateCloneUrl(url);
  const projectName = name || parseOriginProjectName(cleanUrl);
  if (!projectName) {
    throw codedError('INVALID_PROJECT', 'Could not work out a folder name from the URL — enter one');
  }
  assertNewRepoName(projectName);
  await checkName(projectName);
  if (activeClones >= MAX_CONCURRENT_CLONES) {
    throw codedError('CLONE_LIMIT', `At most ${MAX_CONCURRENT_CLONES} clones can run at once — wait for one to finish`);
  }
  // Claim the slot before any await so parallel requests cannot overshoot.
  activeClones += 1;
  let target;
  try {
    target = await reserveProjectDir(gitRoot, projectName);
    try {
      await prepare(projectKey(rootKey, projectName));
    } catch (err) {
      await releaseProjectDir(target);
      throw err;
    }
  } catch (err) {
    activeClones -= 1;
    throw err;
  }

  const key = projectKey(rootKey, projectName);
  const job = {
    project_name: projectName,
    root: rootKey,
    key,
    url: cleanUrl,
    status: 'cloning',
    started_at: new Date().toISOString(),
    finished_at: null,
    error: null,
  };
  jobs.set(key, job);
  logger.info({ event: 'clone_started', project_name: projectName, root: rootKey, url: cleanUrl }, 'git clone started');

  job.done = runGit(['clone', '--quiet', '--', cleanUrl, target], { timeout: CLONE_TIMEOUT_MS, env: gitEnv() })
    .then(() => {
      job.status = 'done';
      logger.info({ event: 'clone_finished', project_name: projectName, url: cleanUrl }, 'git clone finished');
    })
    .catch(async (err) => {
      const message = gitErrorMessage(err);
      logger.error({ event: 'clone_failed', project_name: projectName, url: cleanUrl, code: err.code, err: message }, 'git clone failed');
      // Remove the partial clone before reporting failure, so the folder is
      // gone by the time the dashboard shows the error.
      try {
        await releaseProjectDir(target);
      } catch (rmErr) {
        logger.error({ event: 'clone_cleanup_failed', project_name: projectName, err: rmErr.message }, 'could not remove the partial clone — remove it by hand');
      }
      job.error = message;
      job.status = 'failed';
    })
    .finally(() => {
      job.finished_at = new Date().toISOString();
      activeClones -= 1;
    });

  return snapshot(job);
}

module.exports = {
  MAX_CONCURRENT_CLONES,
  MAX_URL_LENGTH,
  gitErrorMessage,
  gitInit,
  isCloning,
  isValidNewRepoName,
  listClones,
  releaseProjectDir,
  reserveProjectDir,
  startClone,
  validateCloneUrl,
  waitForClone,
};
