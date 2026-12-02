'use strict';

const { z } = require('zod');
const { isValidRootKey } = require('./roots');
const { overrideFields } = require('./projectSettings');
const { codedError, createQueue, readJsonFile, writeJsonAtomic } = require('./stateDir');

// Display names and root-level claude defaults. Root paths are not here:
// they decide where ccfleet may write, so they stay in .env.
const FILE_NAME = 'roots.json';
const MAX_DISPLAY_NAME_LENGTH = 40;
const MAX_STORED_ROOTS = 100;

const hasControlChars = (s) => [...s].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);
const displayName = z.string().trim().min(1).max(MAX_DISPLAY_NAME_LENGTH).refine((s) => !hasControlChars(s));

const entrySchema = z.object({
  display_name: displayName.optional(),
  model: overrideFields.model.optional(),
  effort: overrideFields.effort.optional(),
  skip_permissions: overrideFields.skip_permissions.optional(),
}).strict();

const inputSchema = z.object({
  display_name: displayName.nullable(),
  model: overrideFields.model.nullable(),
  effort: overrideFields.effort.nullable(),
  skip_permissions: overrideFields.skip_permissions.nullable(),
}).strict();

const fileSchema = z.object({
  version: z.literal(1),
  roots: z.record(z.string().refine(isValidRootKey), entrySchema)
    .refine((r) => Object.keys(r).length <= MAX_STORED_ROOTS, 'too many roots'),
}).strict();

let cache = null;

async function readFromDisk() {
  const parsed = await readJsonFile(FILE_NAME, fileSchema, 'ROOTS');
  return parsed ? parsed.roots : {};
}

async function listRootSettings() {
  if (!cache) cache = await readFromDisk();
  return Object.fromEntries(Object.entries(cache).map(([k, v]) => [k, { ...v }]));
}

// Only the claude flags, ready to merge under a project's own overrides.
async function getRootOverrides(rootKey) {
  const all = await listRootSettings();
  if (!Object.hasOwn(all, rootKey)) return {};
  const { model, effort, skip_permissions: skipPermissions } = all[rootKey];
  return Object.fromEntries(Object.entries({ model, effort, skip_permissions: skipPermissions }).filter(([, v]) => v !== undefined));
}

const serialized = createQueue();

function setRootSettings(rootKey, input) {
  return serialized(async () => {
    if (!isValidRootKey(rootKey)) throw codedError('INVALID_ROOT', 'invalid root');
    const parsed = inputSchema.safeParse(input);
    if (!parsed.success) throw codedError('INVALID_SETTINGS', 'invalid settings');
    const entry = Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== null));

    // A Map keeps request-supplied keys out of object property writes.
    const current = new Map(Object.entries(await readFromDisk()));
    const isNew = !current.has(rootKey);
    if (Object.keys(entry).length === 0) {
      if (isNew) return {};
      current.delete(rootKey);
    } else {
      if (isNew && current.size >= MAX_STORED_ROOTS) {
        throw codedError('SETTINGS_LIMIT', `at most ${MAX_STORED_ROOTS} roots can have settings`);
      }
      current.set(rootKey, entry);
    }
    const roots = Object.fromEntries(current);
    await writeJsonAtomic(FILE_NAME, { version: 1, roots });
    cache = roots;
    return { ...entry };
  });
}

module.exports = {
  MAX_DISPLAY_NAME_LENGTH,
  getRootOverrides,
  listRootSettings,
  setRootSettings,
};
