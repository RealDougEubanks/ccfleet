'use strict';

// What each Claude process last reported through its hooks, and how that is
// combined with the pane text. Kept in memory only: after a ccfleet restart
// the pane decides until the next hook event.

const { execFile } = require('child_process');

const MAX_PROCESSES = 500;
const PS_TIMEOUT_MS = 1000;

// A working Claude redraws its spinner about once a second, so a pane with no
// output for this long that shows no working footer has finished.
const QUIET_MS = 30 * 1000;
// Used when tmux reports no activity time.
const UNKNOWN_ACTIVITY_LIMIT_MS = 10 * 60 * 1000;
const MAX_WORKING_MS = 12 * 60 * 60 * 1000;
// The hook fires just before the dialog is drawn.
const DIALOG_GRACE_MS = 3 * 1000;
// Moving through a dialog also counts as pane output, so allow a minute.
const DIALOG_ACTIVITY_MS = 60 * 1000;
// tmux activity times are whole seconds; output right after Stop is the
// finished screen being drawn.
const SETTLE_MS = 5 * 1000;
const FRESH_MS = 10 * 1000;

// A hook gives up after a second, so an older start time is not believable.
const MAX_DELAY_MS = 5 * 1000;

const NEXT_STATE = {
  turn_started: 'working',
  needs_input: 'needs_input',
  turn_finished: 'idle',
  session_started: 'idle',
};

function readParentPid(pid) {
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'ppid=', '-p', String(pid)], { timeout: PS_TIMEOUT_MS }, (err, stdout) => {
      const parent = err ? 0 : Number(stdout.trim());
      resolve(Number.isInteger(parent) && parent > 1 ? parent : null);
    });
  });
}

function createSessionStatus({ now = Date.now, parentPid = readParentPid } = {}) {
  const byPid = new Map(); // pid -> { state, reason, since, sentAt, turnStartedAt, parent }

  // Applies a hook event. Returns how long the turn took when the event ends
  // one whose start was seen, else null.
  function apply({ type, reason, pid, sentAt }) {
    if (!pid) return null;
    const prev = byPid.get(pid);
    const t = now();
    const sent = sentAt !== undefined && sentAt <= t && t - sentAt < MAX_DELAY_MS ? sentAt : t;
    // Overtaken by a later event.
    if (prev && sent < prev.sentAt) return null;
    if (type === 'session_ended') {
      byPid.delete(pid);
      return null;
    }
    const state = NEXT_STATE[type];
    // Compaction starts a "session" in the middle of a turn.
    if (!state || (type === 'session_started' && reason === 'compact')) return null;
    const inTurn = Boolean(prev && prev.state !== 'idle');
    let turnStartedAt = null;
    if (type === 'turn_started') turnStartedAt = inTurn && prev.turnStartedAt ? prev.turnStartedAt : t;
    else if (type === 'needs_input') turnStartedAt = prev ? prev.turnStartedAt : null;
    const record = { state, reason: reason ?? null, since: t, sentAt: sent, turnStartedAt, parent: prev ? prev.parent : null };
    byPid.delete(pid);
    byPid.set(pid, record);
    if (byPid.size > MAX_PROCESSES) byPid.delete(byPid.keys().next().value);
    if (!prev) {
      parentPid(pid).then((parent) => {
        const current = byPid.get(pid);
        if (current) current.parent = parent;
      });
    }
    return type === 'turn_finished' && prev && prev.turnStartedAt ? t - prev.turnStartedAt : null;
  }

  // The record for the Claude in a tmux pane. The pane's process is Claude
  // itself, or a shell that Claude was started from.
  function forPane(panePid) {
    if (!panePid) return null;
    const exact = byPid.get(panePid);
    if (exact) return { pid: panePid, ...exact };
    for (const [pid, r] of [...byPid].reverse()) if (r.parent === panePid) return { pid, ...r };
    return null;
  }

  return { apply, forPane };
}

// Whether the pane shows that the hook's state is out of date, because an
// event was missed. The pane also wins whenever it shows a dialog: scheduled
// prompts are typed only into an idle session, and must never answer one.
function hookIsStale(hook, pane, { lastActivityAt, t }) {
  const age = t - hook.since;
  if (pane.state === 'needs_input') return hook.state !== 'needs_input';
  if (hook.state === 'working') {
    if (age > MAX_WORKING_MS) return true;
    if (pane.state === 'working') return false;
    return lastActivityAt === null ? age > UNKNOWN_ACTIVITY_LIMIT_MS : Math.min(age, t - lastActivityAt) > QUIET_MS;
  }
  if (hook.state === 'needs_input') {
    if (pane.state === 'working') return age > DIALOG_GRACE_MS;
    return lastActivityAt === null ? age > UNKNOWN_ACTIVITY_LIMIT_MS : lastActivityAt - hook.since > DIALOG_ACTIVITY_MS;
  }
  return pane.state === 'working' && lastActivityAt !== null
    && lastActivityAt - hook.since > SETTLE_MS && t - lastActivityAt < FRESH_MS;
}

// Adds source, since and reason to the pane's activity, and replaces its
// state with the hook's when that is current. Every pane field is kept.
function mergeActivity(pane, hook, { lastActivityAt = null, now = Date.now } = {}) {
  if (!hook || hookIsStale(hook, pane, { lastActivityAt, t: now() })) {
    return { ...pane, source: 'pane', since: null, reason: null };
  }
  return {
    ...pane,
    state: hook.state,
    detail: pane.state === hook.state ? pane.detail : null,
    source: 'hook',
    since: new Date(hook.since).toISOString(),
    reason: hook.reason,
  };
}

module.exports = { createSessionStatus, mergeActivity };
