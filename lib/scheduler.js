'use strict';

// Runs scheduled prompts. One timer, set for the next due schedule (capped
// at an hour so clock changes are picked up); nothing polls in between.
// Runs missed while ccfleet was down are not made up.

const { nextRun } = require('./cron');
const { createDelivery } = require('./promptDelivery');
const { cleanDisplayText } = require('./sanitize');

const MAX_TIMER_MS = 60 * 60 * 1000;
const READY_TIMEOUT_MS = 90 * 1000;
const READY_POLL_MS = 2000;
const BUSY_POLL_MS = 30 * 1000;

// What to log about an error. A failed command's message holds its arguments,
// which can be the prompt, so only its error output is used.
function errorFields(err) {
  const detail = err.cmd ? String(err.stderr || '').trim().split('\n')[0] : err.message;
  return { name: err.name, code: err.code ?? null, detail: cleanDisplayText(detail, 200) };
}

function errorCode(err) {
  if (typeof err.code === 'string') return err.code.slice(0, 64);
  return err.cmd ? 'COMMAND_FAILED' : 'ERROR';
}

// deps: {
//   schedules: lib/schedules,
//   resolveProject(key) -> project,
//   getSession(project) -> session | null (null also on a name clash),
//   readActivity(session) -> { state },
//   hasDraft(session) -> true when the input box holds unsent text,
//   hasInputBox(session): optional; true once claude's input box is on screen,
//   startSession(project),
//   sendPrompt(sessionName, text),
//   deliver: a shared lib/promptDelivery deliver, instead of hasDraft and sendPrompt,
//   checkAllowed(schedule): optional; throws a coded error to refuse a run,
//   composeText(schedule): optional; returns the text to type,
//   onRun(projectKey, result), optional,
//   logger,
// }
function createScheduler(deps) {
  const { schedules, logger } = deps;
  // Without this, a missing one would show up only when a schedule is due.
  for (const name of ['resolveProject', 'getSession', 'readActivity', 'startSession']) {
    if (typeof deps[name] !== 'function') throw new TypeError(`createScheduler needs ${name}`);
  }
  const wait = deps.wait || ((ms) => new Promise((resolve) => { setTimeout(resolve, ms); }));
  const deliver = deps.deliver || createDelivery(deps).deliver;
  const composeText = deps.composeText || ((s) => s.prompt);
  const now = deps.now || (() => new Date());
  let timer = null;
  let dueAt = new Map();
  const running = new Set();
  let stopped = false;

  const hasInputBox = deps.hasInputBox || (async () => true);

  // Claude reports a new session as idle before it draws its input box, and
  // text typed before then stays in the box unsent.
  async function readySession(project) {
    const session = await deps.getSession(project);
    if (!session || session.status !== 'active') return null;
    const { state } = await deps.readActivity(session);
    return state === 'idle' && await hasInputBox(session) ? session : null;
  }

  async function waitUntilReady(s, project) {
    const deadline = now().getTime() + READY_TIMEOUT_MS;
    while (now().getTime() < deadline) {
      await wait(READY_POLL_MS);
      try {
        const session = await readySession(project);
        if (session) return session;
      } catch (err) {
        logger.warn({ event: 'schedule_start_check_failed', schedule_id: s.id, ...errorFields(err) }, 'could not look at a starting session; trying again');
      }
    }
    return null;
  }

  // Sends once the session is idle with an empty input box. A busy session
  // is checked again every 30 seconds for up to wait_minutes; text someone
  // is typing counts as busy, so a prompt is never added to their draft.
  async function sendWhenIdle(s, project, first) {
    const deadline = now().getTime() + (s.wait_minutes || 0) * 60 * 1000;
    let session = first;
    for (;;) {
      const { sent, state, draft } = await deliver(session, () => composeText(s));
      if (sent) return { result: 'sent', errorCode: null };
      if (!draft && state !== 'working' && state !== 'needs_input') return { result: 'skipped_not_ready', errorCode: state.toUpperCase().slice(0, 64) };
      if (now().getTime() + BUSY_POLL_MS > deadline) {
        return { result: 'skipped_busy', errorCode: draft ? 'INPUT_DRAFT' : (s.wait_minutes ? 'WAIT_TIMEOUT' : null) };
      }
      await wait(BUSY_POLL_MS);
      if (stopped) return { result: 'skipped_not_ready', errorCode: 'STOPPED' };
      session = await deps.getSession(project);
      if (!session) return { result: 'skipped_no_session', errorCode: 'SESSION_GONE' };
    }
  }

  // Returns the result recorded for the run.
  async function runOnce(s) {
    if (running.has(s.id)) return { result: 'skipped_busy', error_code: 'ALREADY_RUNNING' };
    running.add(s.id);
    let result = 'failed';
    let code = null;
    try {
      if (deps.checkAllowed) await deps.checkAllowed(s);
      const project = deps.resolveProject(s.project);
      let session = await deps.getSession(project);
      if (!session) {
        if (!s.start_if_stopped) {
          result = 'skipped_no_session';
        } else {
          await deps.startSession(project);
          session = await waitUntilReady(s, project);
          if (!session) {
            result = 'skipped_not_ready';
            code = 'START_TIMEOUT';
          }
        }
      }
      if (session && result === 'failed') ({ result, errorCode: code } = await sendWhenIdle(s, project, session));
    } catch (err) {
      result = 'failed';
      code = errorCode(err);
      logger.warn({ event: 'schedule_run_error', schedule_id: s.id, ...errorFields(err) }, 'scheduled prompt could not be sent');
    } finally {
      running.delete(s.id);
    }
    const level = result === 'failed' ? 'warn' : 'info';
    // Never the prompt text: it can hold anything the user typed.
    logger[level]({ event: 'schedule_run', schedule_id: s.id, project: s.project, result, error_code: code }, 'scheduled prompt run');
    if (deps.onRun) deps.onRun(s.project, result);
    try {
      await schedules.recordRun(s.id, result, code);
    } catch (err) {
      logger.error({ event: 'schedule_record_failed', schedule_id: s.id, code: err.code }, 'could not record scheduled prompt run');
    }
    return { result, error_code: code };
  }

  async function plan() {
    if (stopped) return;
    clearTimeout(timer);
    timer = null;
    let list;
    try {
      list = (await schedules.listSchedules()).filter((s) => s.enabled);
    } catch (err) {
      logger.error({ event: 'schedules_unreadable', code: err.code }, 'scheduled prompts not loaded; retrying in an hour');
      timer = setTimeout(plan, MAX_TIMER_MS);
      timer.unref();
      return;
    }
    const t = now();
    const next = new Map();
    for (const s of list) {
      // Keep a due time already planned, so a re-plan just before it fires
      // does not push it to the next occurrence.
      const kept = dueAt.get(s.id);
      const at = kept && kept.cron === s.cron ? kept.at : nextRun(s.cron, t);
      if (at) next.set(s.id, { at, cron: s.cron });
    }
    dueAt = next;
    if (!dueAt.size) return;
    const soonest = Math.min(...[...dueAt.values()].map((v) => v.at.getTime()));
    timer = setTimeout(fire, Math.max(0, Math.min(soonest - t.getTime(), MAX_TIMER_MS)));
    timer.unref();
  }

  async function fire() {
    timer = null;
    const t = now();
    let list = [];
    try {
      list = (await schedules.listSchedules()).filter((s) => s.enabled);
    } catch (err) {
      logger.error({ event: 'schedules_unreadable', code: err.code }, 'scheduled prompts not loaded');
    }
    const due = list.filter((s) => {
      const d = dueAt.get(s.id);
      return d && d.cron === s.cron && d.at.getTime() <= t.getTime();
    });
    for (const s of due) dueAt.delete(s.id);
    // Sessions are independent, so due runs go out together.
    await Promise.all(due.map(runOnce));
    await plan();
  }

  return {
    start: plan,
    // Call after any schedule change.
    replan: () => plan(),
    runNow: (schedule) => runOnce(schedule),
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
    // For tests.
    _dueAt: () => dueAt,
  };
}

module.exports = { createScheduler };
