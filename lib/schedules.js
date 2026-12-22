'use strict';

// Scheduled prompts, stored in ccfleet's state dir (schedules.json). Like
// project settings, they live outside the repo so a cloned repo cannot
// schedule prompts for itself.

const { randomBytes } = require('crypto');
const { z } = require('zod');
const { isValidProjectKey } = require('./roots');
const { MAX_EXPRESSION_LENGTH, nextRun, parseCron } = require('./cron');
const { codedError, createQueue, readJsonFile, writeJsonAtomic } = require('./stateDir');

const FILE_NAME = 'schedules.json';
const MAX_SCHEDULES = 100;
const MAX_PROMPT_LENGTH = 4000;
const MAX_WAIT_MINUTES = 120;
const MAX_SENDER_LENGTH = 200;
const ID_RE = /^[a-f0-9]{12}$/;
const RESULTS = ['sent', 'skipped_busy', 'skipped_no_session', 'skipped_not_ready', 'failed'];

// Prompts are typed into the session as one line: Enter would submit early,
// and control characters would act as keystrokes.
function cleanPrompt(value) {
  if (typeof value !== 'string') return '';
  return value
    // eslint-disable-next-line no-control-regex -- stripping control characters is the point
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const cronField = z.string().min(1).max(MAX_EXPRESSION_LENGTH).refine((v) => {
  try {
    return nextRun(parseCron(v)) !== null;
  } catch {
    return false;
  }
}, 'invalid cron expression');

const lastRunSchema = z.object({
  at: z.string().datetime(),
  result: z.enum(RESULTS),
  error_code: z.string().max(64).nullable(),
}).strict();

const scheduleSchema = z.object({
  id: z.string().regex(ID_RE),
  project: z.string().refine(isValidProjectKey),
  cron: cronField,
  prompt: z.string().min(1).max(MAX_PROMPT_LENGTH),
  enabled: z.boolean(),
  start_if_stopped: z.boolean(),
  // Older files have no wait_minutes; they never waited.
  wait_minutes: z.number().int().min(0).max(MAX_WAIT_MINUTES).default(0),
  created_at: z.string().datetime(),
  last_run: lastRunSchema.nullable(),
  // Set when an agent, not the user, wrote the prompt. Such a schedule only
  // sends while its project accepts agent prompts (lib/agentMessaging.js).
  agent: z.object({ sender: z.string().min(1).max(MAX_SENDER_LENGTH), hop: z.number().int().min(1).max(100) }).strict().optional(),
}).strict();

const fileSchema = z.object({
  version: z.literal(1),
  schedules: z.array(scheduleSchema).max(MAX_SCHEDULES),
}).strict();

const inputSchema = z.object({
  cron: z.string().max(MAX_EXPRESSION_LENGTH),
  prompt: z.string().max(MAX_PROMPT_LENGTH * 2),
  enabled: z.boolean().optional(),
  start_if_stopped: z.boolean().optional(),
  wait_minutes: z.number().int().min(0).max(MAX_WAIT_MINUTES).optional(),
}).strict();

const patchSchema = inputSchema.partial().strict();

let cache = null;

async function readFromDisk() {
  const parsed = await readJsonFile(FILE_NAME, fileSchema, 'SCHEDULES');
  return parsed ? parsed.schedules : [];
}

async function loadAll() {
  if (!cache) cache = await readFromDisk();
  return cache;
}

function withNext(s) {
  const next = s.enabled ? nextRun(s.cron) : null;
  return { ...s, last_run: s.last_run && { ...s.last_run }, next_run_at: next ? next.toISOString() : null };
}

async function listSchedules(projectKey) {
  const all = await loadAll();
  return all.filter((s) => projectKey === undefined || s.project === projectKey).map(withNext);
}

async function getSchedule(id) {
  if (!ID_RE.test(String(id))) return null;
  const s = (await loadAll()).find((x) => x.id === id);
  return s ? withNext(s) : null;
}

function validated(fields) {
  if (fields.cron !== undefined && !cronField.safeParse(fields.cron).success) {
    // parseCron gives the specific reason.
    try {
      parseCron(fields.cron);
    } catch (err) {
      throw codedError('INVALID_SCHEDULE', err.message);
    }
    throw codedError('INVALID_SCHEDULE', 'that cron expression never runs');
  }
  if (fields.prompt !== undefined) {
    const prompt = cleanPrompt(fields.prompt);
    if (!prompt) throw codedError('INVALID_SCHEDULE', 'prompt is empty');
    if (prompt.length > MAX_PROMPT_LENGTH) throw codedError('INVALID_SCHEDULE', `prompt is longer than ${MAX_PROMPT_LENGTH} characters`);
    return { ...fields, prompt, cron: fields.cron && fields.cron.trim().replace(/\s+/g, ' ') };
  }
  return { ...fields, cron: fields.cron && fields.cron.trim().replace(/\s+/g, ' ') };
}

const serialized = createQueue();

// Every write re-reads the file so a corrupt file is refused, not overwritten.
function mutate(fn) {
  return serialized(async () => {
    const current = await readFromDisk();
    const { schedules, result } = await fn(current);
    await writeJsonAtomic(FILE_NAME, { version: 1, schedules });
    cache = schedules;
    return result;
  });
}

// `agent` is { sender, hop } when an agent wrote the prompt, else null.
function createSchedule(projectKey, input, { agent = null } = {}) {
  if (!isValidProjectKey(projectKey)) return Promise.reject(codedError('INVALID_PROJECT', 'invalid project name'));
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) return Promise.reject(codedError('INVALID_SCHEDULE', 'invalid schedule'));
  let fields;
  try {
    fields = validated(parsed.data);
  } catch (err) {
    return Promise.reject(err);
  }
  return mutate((current) => {
    if (current.length >= MAX_SCHEDULES) throw codedError('SCHEDULE_LIMIT', `at most ${MAX_SCHEDULES} scheduled prompts`);
    const s = {
      id: randomBytes(6).toString('hex'),
      project: projectKey,
      cron: fields.cron,
      prompt: fields.prompt,
      enabled: fields.enabled ?? true,
      start_if_stopped: fields.start_if_stopped ?? false,
      wait_minutes: fields.wait_minutes ?? 0,
      created_at: new Date().toISOString(),
      last_run: null,
      ...(agent ? { agent } : {}),
    };
    return { schedules: [...current, s], result: withNext(s) };
  });
}

// `agent` replaces the recorded author of the prompt: null for the user,
// undefined to leave it.
function updateSchedule(projectKey, id, input, { agent } = {}) {
  const parsed = patchSchema.safeParse(input);
  if (!parsed.success) return Promise.reject(codedError('INVALID_SCHEDULE', 'invalid schedule'));
  let fields;
  try {
    fields = validated(parsed.data);
  } catch (err) {
    return Promise.reject(err);
  }
  return mutate((current) => {
    const i = current.findIndex((s) => s.id === id && s.project === projectKey);
    if (i < 0) throw codedError('SCHEDULE_NOT_FOUND', 'scheduled prompt not found');
    const next = { ...current[i] };
    for (const k of ['cron', 'prompt', 'enabled', 'start_if_stopped', 'wait_minutes']) if (fields[k] !== undefined) next[k] = fields[k];
    if (agent) next.agent = agent;
    else if (agent === null) delete next.agent;
    const schedules = current.slice();
    schedules[i] = next;
    return { schedules, result: withNext(next) };
  });
}

function deleteSchedule(projectKey, id) {
  return mutate((current) => {
    if (!current.some((s) => s.id === id && s.project === projectKey)) throw codedError('SCHEDULE_NOT_FOUND', 'scheduled prompt not found');
    return { schedules: current.filter((s) => s.id !== id), result: null };
  });
}

// Removes every schedule of a project; used when a new repo reuses an old name.
function clearProject(projectKey) {
  return mutate((current) => ({ schedules: current.filter((s) => s.project !== projectKey), result: null }));
}

// Moves schedules to a renamed project's key.
function moveProject(fromKey, toKey) {
  return mutate((current) => ({
    schedules: current.map((s) => (s.project === fromKey ? { ...s, project: toKey } : s)),
    result: null,
  }));
}

function recordRun(id, result, errorCode) {
  return mutate((current) => ({
    schedules: current.map((s) => (s.id === id
      ? { ...s, last_run: { at: new Date().toISOString(), result, error_code: errorCode || null } }
      : s)),
    result: null,
  }));
}

module.exports = {
  MAX_PROMPT_LENGTH,
  MAX_SCHEDULES,
  MAX_SENDER_LENGTH,
  MAX_WAIT_MINUTES,
  cleanPrompt,
  clearProject,
  createSchedule,
  cronField,
  deleteSchedule,
  getSchedule,
  listSchedules,
  moveProject,
  recordRun,
  updateSchedule,
};
