'use strict';

const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { randomBytes } = require('crypto');

function codedError(code, message, cause) {
  const err = new Error(message);
  err.code = code;
  if (cause) err.cause = cause;
  return err;
}

function stateDir() {
  const override = process.env.CCFLEET_STATE_DIR;
  if (override) {
    if (!path.isAbsolute(override)) {
      throw codedError('INVALID_STATE_DIR', 'CCFLEET_STATE_DIR must be an absolute path');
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

// Returns null when the file does not exist. `errorPrefix` namespaces the
// error codes, e.g. AUTOSTART_FILE_INVALID / SETTINGS_FILE_UNREADABLE.
async function readJsonFile(fileName, schema, errorPrefix) {
  const file = path.join(stateDir(), fileName);
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw codedError(`${errorPrefix}_FILE_UNREADABLE`, `cannot read ${file}: ${err.code || err.message}`, err);
  }
  try {
    return schema.parse(JSON.parse(raw));
  } catch (err) {
    throw codedError(`${errorPrefix}_FILE_INVALID`, `${file} is not valid — fix or delete it`, err);
  }
}

async function writeJsonAtomic(fileName, value) {
  const dir = stateDir();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, fileName);
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const body = JSON.stringify(value, null, 2) + '\n';
  try {
    await fs.writeFile(tmp, body, { mode: 0o600 });
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
}

// Each store gets its own queue so read-modify-write cycles never interleave.
function createQueue() {
  let tail = Promise.resolve();
  return function serialized(fn) {
    const run = tail.then(fn, fn);
    tail = run.catch(() => {});
    return run;
  };
}

module.exports = { codedError, createQueue, readJsonFile, stateDir, writeJsonAtomic };
