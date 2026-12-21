'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// A logger that keeps what was logged.
function fakeLogger() {
  const logs = [];
  const add = (level) => (fields, msg) => logs.push({ level, msg, ...fields });
  return { logs, debug: add('debug'), info: add('info'), warn: add('warn'), error: add('error') };
}

function tempDir(name) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ccfleet-${name}-`)));
}

async function until(check, ms = 3000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
  throw new Error('condition was not met in time');
}

module.exports = { fakeLogger, tempDir, until };
