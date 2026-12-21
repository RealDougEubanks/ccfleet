'use strict';

// How the hook script finds ccfleet: <state dir>/hook-endpoint.json holds the
// port and a random token, readable by this user only. The token stays the
// same across restarts; delete the file and restart ccfleet to replace it.

const { randomBytes } = require('crypto');
const { z } = require('zod');
const { readJsonFile, writeJsonAtomic } = require('./stateDir');

const FILE_NAME = 'hook-endpoint.json';

const endpointSchema = z.object({
  version: z.literal(1),
  port: z.number().int().min(1).max(65535),
  token: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

// Returns the token, writing the file when it is missing, damaged or names
// another port.
async function ensureEndpoint(port, logger) {
  let current = null;
  try {
    current = await readJsonFile(FILE_NAME, endpointSchema, 'HOOK_ENDPOINT');
  } catch (err) {
    if (err.code !== 'HOOK_ENDPOINT_FILE_INVALID') throw err;
    logger.warn({ event: 'hook_endpoint_replaced', code: err.code }, 'the hook endpoint file was damaged; writing a new one');
  }
  const token = current ? current.token : randomBytes(32).toString('hex');
  if (!current || current.port !== port) await writeJsonAtomic(FILE_NAME, { version: 1, port, token });
  return token;
}

module.exports = { FILE_NAME, ensureEndpoint };
