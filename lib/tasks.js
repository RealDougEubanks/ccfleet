'use strict';

// Scheduled tasks that run outside ccfleet (launchd, cron, systemd). Each one
// reports by writing <state dir>/tasks/<id>.json; ccfleet only reads. The
// format is docs/scheduledTasksSpec.md. File contents are untrusted: every
// file is validated, and a bad one is listed as invalid instead of failing
// the page.

const fs = require('fs/promises');
const path = require('path');
const { z } = require('zod');
const { nextRun, previousRun } = require('./cron');
const { isValidProjectKey } = require('./roots');
const { cleanDisplayText } = require('./sanitize');
const { cronField } = require('./schedules');
const { codedError, stateDir } = require('./stateDir');

const DIR_NAME = 'tasks';
const MAX_FILES = 100;
const MAX_FILE_BYTES = 16 * 1024;
const MAX_TEXT = 200;
const RUNNING_LIMIT_MS = 6 * 60 * 60 * 1000;
const CACHE_MS = 2000;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
// Failed and missed tasks come first in every list.
const STATUS_ORDER = ['failed', 'missed', 'review', 'running', 'ok', 'waiting', 'paused'];

const text = (max) => z.string().max(max).transform((v) => cleanDisplayText(v, max));

const lastRunSchema = z.object({
  started_at: z.iso.datetime(),
  finished_at: z.iso.datetime().nullable(),
  result: z.enum(['ok', 'review', 'failed']).nullable(),
  summary: text(MAX_TEXT).nullable(),
}).strict()
  .refine((r) => (r.finished_at === null) === (r.result === null), 'finished_at and result must both be set or both be null')
  .refine((r) => r.finished_at === null || Date.parse(r.finished_at) >= Date.parse(r.started_at), 'finished_at is before started_at');

const taskSchema = z.object({
  version: z.literal(1),
  id: z.string().regex(ID_RE),
  project: z.string().refine(isValidProjectKey),
  name: text(80).refine((v) => v.length > 0),
  description: text(MAX_TEXT),
  scheduler: z.enum(['launchd', 'cron', 'systemd', 'other']),
  cron: cronField.nullable(),
  grace_minutes: z.number().int().min(1).max(1440).default(30),
  enabled: z.boolean(),
  last_run: lastRunSchema.nullable(),
}).strict();

// `writtenAt` is when the file last changed. The first match wins.
function taskStatus(task, writtenAt, now) {
  if (!task.enabled) return 'paused';
  const run = task.last_run;
  const startedAt = run ? Date.parse(run.started_at) : null;
  if (run && run.finished_at === null && now - startedAt < RUNNING_LIMIT_MS) return 'running';
  if (task.cron) {
    // The latest due time whose grace is over, so a task that is due more
    // often than its grace can still be missed.
    const due = previousRun(task.cron, new Date(now - task.grace_minutes * 60 * 1000));
    if (due && (run ? startedAt < due.getTime() : writtenAt < due.getTime())) return 'missed';
  }
  if (!run) return 'waiting';
  return run.finished_at === null ? 'failed' : run.result;
}

async function readTaskFile(file, id) {
  let fh;
  try {
    // O_NOFOLLOW refuses a symlink; O_NONBLOCK keeps a pipe from blocking.
    fh = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = await fh.stat();
    if (!st.isFile()) throw codedError('TASK_FILE_UNREADABLE', 'not a regular file');
    // One byte over the limit is read, so a file that grows is caught too.
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
    const { bytesRead } = await fh.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_FILE_BYTES) throw codedError('TASK_FILE_TOO_LARGE', 'task file is too large');
    let parsed;
    try {
      parsed = taskSchema.safeParse(JSON.parse(buffer.toString('utf8', 0, bytesRead)));
    } catch (err) {
      throw codedError('TASK_FILE_INVALID', 'task file is not JSON', err);
    }
    if (!parsed.success) throw codedError('TASK_FILE_INVALID', 'task file does not match the format', parsed.error);
    if (parsed.data.id !== id) throw codedError('TASK_ID_MISMATCH', 'id does not match the file name');
    return { task: parsed.data, writtenAt: st.mtimeMs };
  } catch (err) {
    if (err.code === 'ENOENT' || String(err.code).startsWith('TASK_')) throw err;
    throw codedError('TASK_FILE_UNREADABLE', 'task file cannot be read', err);
  } finally {
    if (fh) await fh.close();
  }
}

function createTasks({ logger, now = Date.now }) {
  let cache = null; // { at, value }
  let pending = null;
  let logged = new Map(); // file -> error code last logged

  function logInvalid(invalid) {
    for (const { file, error_code: code } of invalid) {
      if (logged.get(file) !== code) logger.warn({ event: 'task_file_rejected', file, code }, 'a scheduled task file was not used');
    }
    logged = new Map(invalid.map((i) => [i.file, i.error_code]));
  }

  async function readAll() {
    const files = [];
    const invalid = [];
    let names = [];
    let dir;
    try {
      dir = path.join(stateDir(), DIR_NAME);
      names = (await fs.readdir(dir)).filter((n) => n.endsWith('.json')).sort();
    } catch (err) {
      if (err.code !== 'ENOENT') invalid.push({ file: DIR_NAME, error_code: 'TASK_FILE_UNREADABLE' });
    }
    // The first file over the limit stands for the rest.
    if (names.length > MAX_FILES) invalid.push({ file: cleanDisplayText(names[MAX_FILES], 80), error_code: 'TASK_LIMIT_REACHED' });
    for (const name of names.slice(0, MAX_FILES)) {
      try {
        files.push(await readTaskFile(path.join(dir, name), name.slice(0, -'.json'.length)));
      } catch (err) {
        // Removed since the folder was listed.
        if (err.code === 'ENOENT') continue;
        invalid.push({ file: cleanDisplayText(name, 80), error_code: err.code });
      }
    }
    logInvalid(invalid);
    return { files, invalid };
  }

  function load() {
    if (cache && now() - cache.at < CACHE_MS) return Promise.resolve(cache.value);
    if (!pending) {
      pending = readAll().then((value) => {
        cache = { at: now(), value };
        return value;
      }).finally(() => { pending = null; });
    }
    return pending;
  }

  // Every task with its status, worst first, and the files that were not
  // used. A read problem is reported in `invalid`; this does not throw.
  async function list() {
    const { files, invalid } = await load();
    const t = now();
    const tasks = files.map(({ task, writtenAt }) => {
      const next = task.enabled && task.cron ? nextRun(task.cron, new Date(t)) : null;
      return { ...task, status: taskStatus(task, writtenAt, t), next_run_at: next ? next.toISOString() : null };
    });
    tasks.sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    return { tasks, invalid };
  }

  // Project key -> 'failed' or 'missed', for projects with such a task.
  async function alerts() {
    const out = new Map();
    for (const { project, status } of (await list()).tasks) {
      if ((status === 'failed' || status === 'missed') && !out.has(project)) out.set(project, status);
    }
    return out;
  }

  return { alerts, list };
}

module.exports = { MAX_FILES, MAX_FILE_BYTES, createTasks, taskStatus };
