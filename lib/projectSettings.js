'use strict';

const { z } = require('zod');
const { isValidProjectKey } = require('./roots');
const { EFFORTS, MAX_MODEL_LENGTH, MODEL_RE } = require('./claude');
const { codedError, createQueue, readJsonFile, writeJsonAtomic } = require('./stateDir');

// Kept in ccfleet's state dir, never in the repo: a cloned repo must not be
// able to switch on --dangerously-skip-permissions for itself.
const FILE_NAME = 'project-settings.json';
const MAX_SETTINGS_PROJECTS = 200;

const overrideFields = {
  model: z.string().min(1).max(MAX_MODEL_LENGTH).regex(MODEL_RE),
  effort: z.enum(EFFORTS),
  skip_permissions: z.boolean(),
};

const overridesSchema = z.object({
  model: overrideFields.model.optional(),
  effort: overrideFields.effort.optional(),
  skip_permissions: overrideFields.skip_permissions.optional(),
}).strict();

// The API form: null means "inherit".
const overridesInputSchema = z.object({
  model: overrideFields.model.nullable(),
  effort: overrideFields.effort.nullable(),
  skip_permissions: overrideFields.skip_permissions.nullable(),
}).strict();

const fileSchema = z.object({
  version: z.literal(1),
  projects: z.record(z.string().refine(isValidProjectKey), overridesSchema)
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
    if (!isValidProjectKey(projectName) || projectName === '__proto__') {
      throw codedError('INVALID_PROJECT', 'invalid project name');
    }
    const parsed = overridesInputSchema.safeParse(input);
    if (!parsed.success) throw codedError('INVALID_SETTINGS', 'invalid settings');
    const overrides = Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== null));

    // Always re-read so a corrupt file is refused, never overwritten.
    // A Map keeps request-supplied keys out of object property writes.
    const current = new Map(Object.entries(await readFromDisk()));
    const isNew = !current.has(projectName);
    if (Object.keys(overrides).length === 0) {
      if (isNew) return {};
      current.delete(projectName);
    } else {
      if (isNew && current.size >= MAX_SETTINGS_PROJECTS) {
        throw codedError('SETTINGS_LIMIT', `at most ${MAX_SETTINGS_PROJECTS} projects can have custom settings`);
      }
      current.set(projectName, overrides);
    }
    const projects = Object.fromEntries(current);
    await writeJsonAtomic(FILE_NAME, { version: 1, projects });
    cache = projects;
    return { ...overrides };
  });
}

function clearSettings(projectName) {
  return setSettings(projectName, { model: null, effort: null, skip_permissions: null });
}

module.exports = {
  MAX_SETTINGS_PROJECTS,
  overrideFields,
  clearSettings,
  getSettings,
  listSettings,
  setSettings,
};
