'use strict';

// Claude Code has no hook for "the user answered". While a session waits,
// this checks it every few seconds and reports when it is no longer waiting.
// Nothing runs when no session is waiting.

const CHECK_MS = 5000;
const MAX_WAITING = 200;
const ENDS_WAIT = new Set(['turn_started', 'turn_finished', 'session_started', 'session_ended']);

// deps: { currentActivity(event) -> Promise<{ state } | null>,
//         onAnswered(event) -> Promise, logger, intervalMs }
function createWaitWatcher({ currentActivity, onAnswered, logger, intervalMs = CHECK_MS }) {
  const waiting = new Map(); // pid -> event
  let timer = null;
  let checking = false;

  function settle() {
    if (waiting.size && !timer) {
      timer = setInterval(check, intervalMs);
      timer.unref();
    } else if (!waiting.size && timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  async function check() {
    if (checking) return;
    checking = true;
    try {
      for (const [pid, event] of [...waiting]) {
        const activity = await currentActivity(event);
        // A newer event may have replaced or removed this one meanwhile.
        if (waiting.get(pid) !== event) continue;
        if (activity && ['needs_input', 'unknown'].includes(activity.state)) continue;
        waiting.delete(pid);
        // Without a tmux session there is nothing to read; its next event ends the wait.
        if (activity && activity.state !== 'exited') await onAnswered(event);
      }
    } catch (err) {
      logger.warn({ event: 'wait_check_failed', code: err.code }, 'could not check a waiting session');
    } finally {
      checking = false;
      settle();
    }
  }

  return {
    // `event` is a mapped hook event with its pid.
    handle(event) {
      if (!event.pid) return;
      if (event.type === 'needs_input') {
        if (!waiting.has(event.pid) && waiting.size < MAX_WAITING) waiting.set(event.pid, event);
      } else if (ENDS_WAIT.has(event.type)) waiting.delete(event.pid);
      settle();
    },
    size: () => waiting.size,
    stop() {
      waiting.clear();
      settle();
    },
  };
}

module.exports = { createWaitWatcher };
