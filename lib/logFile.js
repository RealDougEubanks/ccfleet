'use strict';

const fs = require('fs');
const path = require('path');
const pino = require('pino');

const DEFAULT_MAX_SIZE_MB = 10;
const DEFAULT_MAX_FILES = 5;

function configError(message) {
  const err = new Error(message);
  err.code = 'LOG_CONFIG_INVALID';
  return err;
}

function intSetting(raw, name, min, max, fallback) {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw configError(`${name} must be a whole number from ${min} to ${max}`);
  return n;
}

// Returns null when LOG_FILE is unset: logs then go to stdout, where Docker
// or journald handle retention.
function logFileConfig(env = process.env) {
  const file = env.LOG_FILE;
  if (!file) return null;
  if (!path.isAbsolute(file)) throw configError('LOG_FILE must be an absolute path');
  return {
    file,
    maxBytes: intSetting(env.LOG_MAX_SIZE_MB, 'LOG_MAX_SIZE_MB', 1, 1024, DEFAULT_MAX_SIZE_MB) * 1024 * 1024,
    maxFiles: intSetting(env.LOG_MAX_FILES, 'LOG_MAX_FILES', 1, 50, DEFAULT_MAX_FILES),
  };
}

function reportRotationError(err) {
  // The logger is the thing that failed, so this goes to stderr directly.
  process.stderr.write(`${JSON.stringify({ level: 50, time: new Date().toISOString(), service: 'ccfleet', event: 'log_rotate_failed', err: err.message })}\n`);
}

// Size-based rotation: file -> file.1 -> ... -> file.<maxFiles>; the oldest
// is overwritten by the rename. Writes are synchronous, like pino's default
// stdout, so the fatal line logged just before process.exit is not lost. The
// renames are async; lines written meanwhile land in file.1.
function createRotatingDestination({ file, maxBytes, maxFiles }) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const dest = pino.destination({ dest: file, sync: true, mode: 0o600 });
  let rotating = false;

  async function rotate() {
    rotating = true;
    try {
      for (let i = maxFiles - 1; i >= 1; i--) {
        await fs.promises.rename(`${file}.${i}`, `${file}.${i + 1}`).catch((err) => {
          if (err.code !== 'ENOENT') throw err;
        });
      }
      await fs.promises.rename(file, `${file}.1`);
      size = 0;
      dest.reopen();
      dest.emit('rotated');
    } catch (err) {
      reportRotationError(err);
      // Wait for another full file before retrying, rather than on every line.
      size = 0;
    } finally {
      rotating = false;
    }
  }

  dest.on('write', (bytes) => {
    size += bytes;
    if (size >= maxBytes && !rotating) rotate();
  });
  return dest;
}

module.exports = { createRotatingDestination, logFileConfig };
