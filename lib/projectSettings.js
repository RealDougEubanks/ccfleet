'use strict';

const { z } = require('zod');
const { isValidProjectName } = require('./sanitize');
const { EFFORTS, MAX_MODEL_LENGTH, MODEL_RE } = require('./claude');
const { codedError, createQueue, readJsonFile, writeJsonAtomic } = require('./stateDir');

// Kept in ccfleet's state dir, never in the repo: a cloned repo must not be
// able to switch on --dangerously-skip-permissions for itself.
const FILE_NAME = 'project-settings.json';
const MAX_SETTINGS_PROJECTS = 200;

const overridesSchema = z.object({
  model: z.string().min(1).max(MAX_MODEL_LENGTH).regex(MODEL_RE).optional(),
  effort: z.enum(EFFORTS).optional(),
  skip_permissions: z.boolean().optional(),
}).strict();

// The API form: null means "inherit the global setting".
const overridesInputSchema = z.object({
  model: z.string().min(1).max(MAX_MODEL_LENGTH).regex(MODEL_RE).nullable(),
  effort: z.enum(EFFORTS).nullable(),
  skip_permissions: z.boolean().nullable(),
}).strict();

const fileSchema = z.object({
  version: z.literal(1),
  projects: z.record(z.string().refine(isValidProjectName), overridesSchema)
    .refine((p) => Object.keys(p).length <= MAX_SETTINGS_PROJECTS, 'too many projects'),
}).strict();

let cache = null;

async function readFromDisk() {
  const parsed = await readJsonFile(FILE_NAME, fileSchema, 'SETTINGS');
  return parsed ? parsed.projects : {};
}

async function loadAll() {
  if (!cache) cache = await readFromDisk();
  return cache;
}

function copy(projects) {
  return Object.fromEntries(Object.entries(projects).map(([k, v]) => [k, { ...v }]));
}

async function listSettings() {
  return copy(await loadAll());
}

async function getSettings(projectName) {
  const all = await loadAll();
  return Object.hasOwn(all, projectName) ? { ...all[projectName] } : {};
}

const serialized = createQueue();

function setSettings(projectName, input) {
  return serialized(async () => {
    // '__proto__' would set the object's prototype instead of adding a key.
    if (!isValidProjectName(projectName) || projectName === '__proto__') {
      throw codedError('INVALID_PROJECT', 'invalid project name');
    }
    const parsed = overridesInputSchema.safeParse(input);
    if (!parsed.success) throw codedError('INVALID_SETTINGS', 'invalid settings');
    const overrides = Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== null));

    // Always re-read so a corrupt file is refused, never overwritten.
    const current = await readFromDisk();
    const isNew = !Object.hasOwn(current, projectName);
    if (Object.keys(overrides).length === 0) {
      if (isNew) return {};
      delete current[projectName];
    } else {
      if (isNew && Object.keys(current).length >= MAX_SETTINGS_PROJECTS) {
        throw codedError('SETTINGS_LIMIT', `at most ${MAX_SETTINGS_PROJECTS} projects can have custom settings`);
      }
      current[projectName] = overrides;
    }
    await writeJsonAtomic(FILE_NAME, { version: 1, projects: current });
    cache = current;
    return { ...overrides };
  });
}

function clearSettings(projectName) {
  return setSettings(projectName, { model: null, effort: null, skip_permissions: null });
}

module.exports = {
  MAX_SETTINGS_PROJECTS,
  clearSettings,
  getSettings,
  listSettings,
  setSettings,
};
