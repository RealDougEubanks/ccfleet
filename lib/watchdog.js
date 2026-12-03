'use strict';

// Restarts sessions that stop, for projects with keep_running set. Only a
// session the watchdog has seen running is restarted (Start at boot handles
// sessions that never started), and never one stopped with ccfleet's Kill.
// Crashing repeatedly marks the project failed until someone starts it.

const CHECK_MS = 30 * 1000;
const RESTART_DELAYS_MS = [10 * 1000, 30 * 1000, 60 * 1000];
const CRASH_WINDOW_MS = 10 * 60 * 1000;
const MAX_CRASHES = 3;

// deps: {
//   keepRunningKeys() -> Promise<string[]>,
//   runningKeys() -> Promise<Set<string>>,
//   startSession(key),
//   logger,
// }
function createWatchdog(deps) {
  const now = deps.now || (() => Date.now());
  const state = new Map(); // key -> { seen, crashes: [], status, nextAttemptAt, error, restarts }
  const killedByUser = new Set();
  let timer = null;
  let checking = false;

  function entry(key) {
    if (!state.has(key)) state.set(key, { seen: false, crashes: [], status: 'watching', nextAttemptAt: 0, error: null, restarts: 0, lastRestartAt: null });
    return state.get(key);
  }

  async function check() {
    if (checking) return;
    checking = true;
    try {
      const keys = await deps.keepRunningKeys();
      const wanted = new Set(keys);
      for (const key of [...state.keys()]) if (!wanted.has(key)) state.delete(key);
      if (!keys.length) return;
      const running = await deps.runningKeys();
      const t = now();
      for (const key of keys) {
        const e = entry(key);
        if (running.has(key)) {
          e.seen = true;
          if (e.status === 'restarting') e.status = 'watching';
          killedByUser.delete(key);
          continue;
        }
        if (!e.seen || killedByUser.has(key) || e.status === 'failed') continue;
        if (e.status !== 'restarting') {
          e.crashes = e.crashes.filter((at) => t - at < CRASH_WINDOW_MS);
          e.crashes.push(t);
          if (e.crashes.length > MAX_CRASHES) {
            e.status = 'failed';
            e.error = 'CRASH_LOOP';
            deps.logger.warn({ event: 'watchdog_gave_up', project: key, crashes: e.crashes.length }, 'session keeps stopping; not restarting it again');
            continue;
          }
          e.status = 'restarting';
          e.nextAttemptAt = t + RESTART_DELAYS_MS[Math.min(e.crashes.length - 1, RESTART_DELAYS_MS.length - 1)];
          deps.logger.info({ event: 'watchdog_session_stopped', project: key, restart_in_ms: e.nextAttemptAt - t }, 'session stopped; restarting');
        }
        if (t < e.nextAttemptAt) continue;
        try {
          await deps.startSession(key);
          // Back to watching: if it stops again, that counts as another crash.
          e.status = 'watching';
          e.restarts += 1;
          e.lastRestartAt = new Date(t).toISOString();
          e.error = null;
          deps.logger.info({ event: 'watchdog_restarted', project: key, restarts: e.restarts }, 'session restarted');
        } catch (err) {
          e.error = typeof err.code === 'string' ? err.code.slice(0, 64) : 'ERROR';
          e.nextAttemptAt = t + RESTART_DELAYS_MS[RESTART_DELAYS_MS.length - 1];
          deps.logger.warn({ event: 'watchdog_restart_failed', project: key, code: e.error }, 'could not restart session');
        }
      }
    } catch (err) {
      deps.logger.error({ event: 'watchdog_check_failed', code: err.code }, 'watchdog check failed');
    } finally {
      checking = false;
    }
  }

  return {
    start() {
      timer = setInterval(check, CHECK_MS);
      timer.unref();
    },
    stop() { clearInterval(timer); },
    check,
    // A dashboard or API Kill: leave the session stopped.
    noteKilled(key) { killedByUser.add(key); },
    // A manual start clears a failed state.
    noteStarted(key) {
      killedByUser.delete(key);
      const e = state.get(key);
      if (e) Object.assign(e, { status: 'watching', crashes: [], error: null, seen: true });
    },
    status(key) {
      const e = state.get(key);
      if (!e) return null;
      return { status: killedByUser.has(key) ? 'stopped_by_user' : e.status, restarts: e.restarts, last_restart_at: e.lastRestartAt, error: e.error };
    },
  };
}

module.exports = { CHECK_MS, MAX_CRASHES, createWatchdog };
