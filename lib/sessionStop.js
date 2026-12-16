'use strict';

// Decides whether a running session can be stopped without losing anything,
// and waits for its process to be gone afterwards.

const fs = require('fs/promises');
const os = require('os');
const path = require('path');

const EXIT_TIMEOUT_MS = 15 * 1000;
const EXIT_POLL_MS = 100;

// Claude records what each process is doing in ~/.claude/sessions/<pid>.json
// ("idle", "busy", ...). The file is not a documented interface, so a missing
// or unreadable one gives null and the pane alone decides.
async function recordedStatus(pid) {
  try {
    const { status } = JSON.parse(await fs.readFile(path.join(os.homedir(), '.claude', 'sessions', `${pid}.json`), 'utf8'));
    return typeof status === 'string' ? status : null;
  } catch {
    return null;
  }
}

// Why the session should not be stopped now, or null when it is safe.
// `state` is the pane's activity state, `recorded` is from recordedStatus.
function busyReason({ state, recorded, draft }) {
  if (state === 'exited') return null;
  if (state === 'needs_input') return 'claude is waiting for your answer';
  if (state === 'working' || (recorded !== null && recorded !== 'idle')) return 'claude is working';
  if (state !== 'idle') return 'ccfleet cannot tell whether claude is idle';
  return draft ? 'the input box holds unsent text' : null;
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
}

// Claude writes its transcript and ~/.claude.json while exiting, so its files
// can only be moved once the process is gone. False if it outlives the wait.
async function waitForExit(pid, timeoutMs = EXIT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (isRunning(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => { setTimeout(resolve, EXIT_POLL_MS); });
  }
  return true;
}

module.exports = { busyReason, isRunning, recordedStatus, waitForExit };
