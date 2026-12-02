'use strict';

const path = require('path');
const { setTimeout: sleep } = require('timers/promises');
const { z } = require('zod');
const { isValidProjectKey } = require('./roots');
const { codedError, createQueue, readJsonFile, stateDir, writeJsonAtomic } = require('./stateDir');

const FILE_NAME = 'autostart.json';
const MAX_AUTOSTART_PROJECTS = 200;
// Covers tmux, the network, and the claude CLI coming up after ccfleet at boot.
const RETRY_DELAYS_MS = [2000, 5000, 15000, 30000, 60000];
// Waiting does not fix these, so they fail on the first attempt.
const PERMANENT_ERRORS = new Set([
  'SESSION_NAME_CONFLICT', 'INVALID_PROJECT', 'UNKNOWN_ROOT', 'PROJECT_IS_ROOT', 'INVALID_SESSION',
  'INVALID_SETTINGS', 'INVALID_REMOTE_CONTROL_NAME',
  'SETTINGS_FILE_INVALID', 'SETTINGS_FILE_UNREADABLE', 'ROOTS_FILE_INVALID', 'ROOTS_FILE_UNREADABLE', 'INVALID_STATE_DIR',
]);

const fileSchema = z.object({
  version: z.literal(1),
  projects: z.array(z.string().refine(isValidProjectKey)).max(MAX_AUTOSTART_PROJECTS),
}).strict();

function autostartFile() {
  return path.join(stateDir(), FILE_NAME);
}

// Cached after the first successful read; writes always re-read the file
// first. A hand edit shows up in the dashboard after the next restart.
let cache = null;

async function readFromDisk() {
  const parsed = await readJsonFile(FILE_NAME, fileSchema, 'AUTOSTART');
  return parsed ? [...new Set(parsed.projects)].sort() : [];
}

async function listAutostart() {
  if (!cache) cache = await readFromDisk();
  return [...cache];
}

const serialized = createQueue();

function setAutostart(projectName, enabled) {
  return serialized(async () => {
    if (!isValidProjectKey(projectName)) {
      throw codedError('INVALID_PROJECT', 'invalid project name');
    }
    // Always re-read so a corrupt file is refused, never overwritten.
    const current = new Set(await readFromDisk());
    if (current.has(projectName) === enabled) {
      cache = [...current].sort();
      return [...cache];
    }
    if (enabled) {
      if (!current.has(projectName) && current.size >= MAX_AUTOSTART_PROJECTS) {
        throw codedError('AUTOSTART_LIMIT', `at most ${MAX_AUTOSTART_PROJECTS} projects can autostart`);
      }
      current.add(projectName);
    } else {
      current.delete(projectName);
    }
    const next = [...current].sort();
    await writeJsonAtomic(FILE_NAME, { version: 1, projects: next });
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
      if (attempt > delays.length || PERMANENT_ERRORS.has(code)) {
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
      deps.logger.warn({ event: 'autostart_missing', project_name: projectName }, 'autostart project or its root no longer exists');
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
