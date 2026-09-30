'use strict';

const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { randomBytes } = require('crypto');
const { setTimeout: sleep } = require('timers/promises');
const { z } = require('zod');
const { isValidProjectName } = require('./sanitize');

const FILE_NAME = 'autostart.json';
const MAX_AUTOSTART_PROJECTS = 200;
// Covers tmux, the network, and the claude CLI coming up after ccfleet at boot.
const RETRY_DELAYS_MS = [2000, 5000, 15000, 30000, 60000];

const fileSchema = z.object({
  version: z.literal(1),
  projects: z.array(z.string().refine(isValidProjectName)).max(MAX_AUTOSTART_PROJECTS),
}).strict();

function autostartError(code, message, cause) {
  const err = new Error(message);
  err.code = code;
  if (cause) err.cause = cause;
  return err;
}

function stateDir() {
  const override = process.env.CCFLEET_STATE_DIR;
  if (override) {
    if (!path.isAbsolute(override)) {
      throw autostartError('INVALID_STATE_DIR', 'CCFLEET_STATE_DIR must be an absolute path');
    }
    return override;
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'ccfleet');
  }
  const xdg = process.env.XDG_STATE_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'ccfleet');
}

function autostartFile() {
  return path.join(stateDir(), FILE_NAME);
}

// Cached after the first successful read; writes always re-read the file
// first. A hand edit shows up in the dashboard after the next restart.
let cache = null;

async function readFromDisk() {
  const file = autostartFile();
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw autostartError('AUTOSTART_FILE_UNREADABLE', `cannot read ${file}: ${err.code || err.message}`, err);
  }
  let parsed;
  try {
    parsed = fileSchema.parse(JSON.parse(raw));
  } catch (err) {
    throw autostartError('AUTOSTART_FILE_INVALID', `${file} is not a valid autostart file — fix or delete it`, err);
  }
  return [...new Set(parsed.projects)].sort();
}

async function listAutostart() {
  if (!cache) cache = await readFromDisk();
  return [...cache];
}

async function writeToDisk(projects) {
  const dir = stateDir();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, FILE_NAME);
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const body = JSON.stringify({ version: 1, projects }, null, 2) + '\n';
  try {
    await fs.writeFile(tmp, body, { mode: 0o600 });
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
}

// Serializes read-modify-write so two toggles in flight cannot drop each other.
let queue = Promise.resolve();
function serialized(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

function setAutostart(projectName, enabled) {
  return serialized(async () => {
    if (!isValidProjectName(projectName)) {
      throw autostartError('INVALID_PROJECT', 'invalid project name');
    }
    // Always re-read so a corrupt file is refused, never overwritten.
    const current = new Set(await readFromDisk());
    if (enabled) {
      if (!current.has(projectName) && current.size >= MAX_AUTOSTART_PROJECTS) {
        throw autostartError('AUTOSTART_LIMIT', `at most ${MAX_AUTOSTART_PROJECTS} projects can autostart`);
      }
      current.add(projectName);
    } else {
      current.delete(projectName);
    }
    const next = [...current].sort();
    await writeToDisk(next);
    cache = next;
    return [...next];
  });
}

let lastRun = null;

function getLastRun() {
  return lastRun && { ...lastRun, results: { ...lastRun.results } };
}

async function startWithRetry(projectName, deps) {
  const delays = deps.retryDelaysMs || RETRY_DELAYS_MS;
  const wait = deps.sleep || sleep;
  for (let attempt = 1; ; attempt++) {
    try {
      if (!(await deps.projectExists(projectName))) {
        return { status: 'missing', attempts: attempt };
      }
      await deps.createSession(projectName);
      return { status: 'started', attempts: attempt };
    } catch (err) {
      if (err.code === 'SESSION_EXISTS') return { status: 'already_running', attempts: attempt };
      const code = err.code || 'START_FAILED';
      if (attempt > delays.length) {
        deps.logger.error({ event: 'autostart_failed', project_name: projectName, attempts: attempt, code, err: err.message }, 'autostart gave up');
        return { status: 'failed', attempts: attempt, error_code: code };
      }
      deps.logger.warn({ event: 'autostart_retry', project_name: projectName, attempt, code, err: err.message }, 'autostart attempt failed — retrying');
      await wait(delays[attempt - 1]);
    }
  }
}

// Never rejects: it runs detached from the startup path, where a rejection
// would take the whole process down through the unhandledRejection handler.
async function runAutostart(deps) {
  lastRun = { started_at: new Date().toISOString(), finished_at: null, error_code: null, results: {} };
  let projects;
  try {
    projects = await listAutostart();
  } catch (err) {
    deps.logger.error({ event: 'autostart_config_error', code: err.code, err: err.message }, 'autostart skipped — cannot load the autostart list');
    lastRun.error_code = err.code || 'AUTOSTART_FILE_UNREADABLE';
    lastRun.finished_at = new Date().toISOString();
    return getLastRun();
  }

  deps.logger.info({ event: 'autostart_begin', count: projects.length }, 'autostart starting');
  // Sequential on purpose: session creation rewrites ~/.claude.json to
  // pre-trust the project, and parallel writers would clobber each other.
  for (const projectName of projects) {
    const result = await startWithRetry(projectName, deps);
    lastRun.results[projectName] = { ...result, at: new Date().toISOString() };
    if (result.status === 'started' || result.status === 'already_running') {
      deps.logger.info({ event: 'autostart_session', project_name: projectName, status: result.status, attempts: result.attempts }, 'autostart session ready');
    } else if (result.status === 'missing') {
      deps.logger.warn({ event: 'autostart_missing', project_name: projectName }, 'autostart project no longer exists in GIT_ROOT');
    }
  }
  lastRun.finished_at = new Date().toISOString();
  deps.logger.info({ event: 'autostart_end', count: projects.length }, 'autostart finished');
  return getLastRun();
}

module.exports = {
  MAX_AUTOSTART_PROJECTS,
  autostartFile,
  getLastRun,
  listAutostart,
  runAutostart,
  setAutostart,
};
