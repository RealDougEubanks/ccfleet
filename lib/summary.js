'use strict';

// The overnight summary: what each project did in the last 14 hours. ccfleet
// works out the facts from its event history; Claude writes the text
// (lib/summaryWriter.js). When Claude fails, the facts are kept without text.
// Only the latest summary is stored, in <state dir>/summary.json.

const { z } = require('zod');
const { MAX_MODEL_LENGTH, MODEL_RE } = require('./claude');
const { nextRun, parseCron, previousRun } = require('./cron');
const { buildDay } = require('./dayTimeline');
const { projectKeyField } = require('./eventSchema');
const { codedError, readJsonFile, writeJsonAtomic } = require('./stateDir');

const FILE_NAME = 'summary.json';
const WINDOW_MS = 14 * 60 * 60 * 1000;
// A summary that came due while ccfleet was down or the machine slept is
// still written within this time.
const CATCH_UP_MS = 6 * 60 * 60 * 1000;
const MAX_TIMER_MS = 60 * 60 * 1000;
const COOLDOWN_MS = 60 * 1000;
const MAX_EVENTS = 50000;
const MAX_PROJECTS = 30;
const MAX_INPUT_CHARS = 120000;
const DEFAULT_MODEL = 'sonnet';
const LIVE = { green: 'working', red: 'waiting' };
const NOT_ERRORS = ['completed', 'background_running', 'interrupted'];

const count = z.number().int().min(0);
const fileSchema = z.object({
  version: z.literal(1),
  from: z.iso.datetime(),
  to: z.iso.datetime(),
  headline: z.string().max(1000).nullable(),
  projects: z.array(z.object({
    project: projectKeyField,
    did: z.string().max(1000).nullable(),
    needs: z.string().max(1000).nullable(),
    working_ms: count,
    waiting_ms: count,
    turns_finished: count,
    errors: count,
    schedules_failed: count,
  }).strict()).max(MAX_PROJECTS),
  error_code: z.string().max(64).nullable(),
}).strict();

function summaryConfig(env = process.env) {
  const cron = (env.CCFLEET_SUMMARY_CRON || '').trim() || null;
  const model = env.CCFLEET_SUMMARY_MODEL || DEFAULT_MODEL;
  try {
    if (cron && !nextRun(parseCron(cron))) throw new Error('it never runs');
  } catch (err) {
    throw codedError('SUMMARY_CONFIG_INVALID', `CCFLEET_SUMMARY_CRON: ${err.message}`, err);
  }
  if (model.length > MAX_MODEL_LENGTH || !MODEL_RE.test(model)) throw codedError('SUMMARY_CONFIG_INVALID', 'CCFLEET_SUMMARY_MODEL is not a model name');
  return { cron, model };
}

// Per project: failed turns and failed scheduled prompts.
function failures(events) {
  const out = new Map();
  for (const e of events) {
    const failedTurn = e.type === 'turn_finished' && e.reason && !NOT_ERRORS.includes(e.reason);
    const failedRun = e.type === 'schedule_run' && e.reason === 'failed';
    if (!failedTurn && !failedRun) continue;
    const f = out.get(e.project) || { errors: 0, schedules_failed: 0 };
    if (failedTurn) f.errors += 1;
    else f.schedules_failed += 1;
    out.set(e.project, f);
  }
  return out;
}

// Drops each project's oldest turns until its share of the input fits.
function fitTurns(turns, maxChars) {
  let kept = turns;
  while (kept.length > 1 && JSON.stringify(kept).length > maxChars) kept = kept.slice(1);
  return kept;
}

// deps: {
//   config: { cron },
//   history(query) -> Promise<{ events }>, newest first,
//   lights() -> Promise<{ lights: [{ key, color }] }>,
//   recentTurns(projectKey, from) -> Promise<[{ asked, reply }]>,
//   write(input) -> Promise<{ headline, projects: Map }>,
//   logger, now,
// }
function createSummary({ config, history, lights, recentTurns, write, logger, now = Date.now }) {
  let latest; // undefined until read; null when there is none
  let writing = null;
  let lastAttempt = 0;
  let timer = null;
  let stopped = false;

  async function read() {
    if (latest !== undefined) return latest;
    try {
      latest = await readJsonFile(FILE_NAME, fileSchema, 'SUMMARY');
    } catch (err) {
      // It holds nothing that cannot be written again.
      logger.warn({ event: 'summary_unreadable', code: err.code }, 'the last summary could not be read');
      latest = null;
    }
    return latest;
  }

  async function facts(from, to) {
    const [{ events }, board] = await Promise.all([history({ since: from, limit: MAX_EVENTS }), lights()]);
    const live = new Map(board.lights.map((l) => [l.key, LIVE[l.color] || null]));
    const { rows } = buildDay([...events].reverse(), { from, now: to, live });
    const failed = failures(events);
    const byKey = new Map(rows.map((r) => [r.project, r]));
    // Sessions opened before the hook was installed report no events, but
    // their conversations can still have moved on.
    const keys = new Set([...byKey.keys(), ...failed.keys(), ...live.keys()]);
    const list = await Promise.all([...keys].map(async (project) => {
      const row = byKey.get(project);
      let turns = [];
      try {
        turns = await recentTurns(project, from);
      } catch (err) {
        logger.debug({ event: 'summary_part_failed', project, code: err.code }, 'a conversation could not be read for the summary');
      }
      return {
        turns,
        working: live.get(project) === 'working',
        project,
        working_ms: row ? row.working_ms : 0,
        waiting_ms: row ? row.waiting_ms : 0,
        turns_finished: row ? row.turns_finished : 0,
        errors: 0,
        schedules_failed: 0,
        ...failed.get(project),
      };
    }));
    return list
      .filter((p) => p.turns.length || p.working_ms || p.errors || p.schedules_failed)
      .sort((a, b) => b.working_ms - a.working_ms || a.project.localeCompare(b.project))
      .slice(0, MAX_PROJECTS);
  }

  async function build() {
    const to = now();
    const from = to - WINDOW_MS;
    const projects = await facts(from, to);
    const told = projects.filter((p) => p.turns.length);
    let text = { headline: null, projects: new Map() };
    let errorCode = null;
    if (told.length) {
      try {
        text = await write({
          projects: told.map((p) => ({
            project: p.project,
            still_working: p.working,
            minutes_working: Math.round(p.working_ms / 60000),
            turns_stopped_on_an_error: p.errors,
            turns: fitTurns(p.turns, Math.floor(MAX_INPUT_CHARS / told.length)),
          })),
        });
      } catch (err) {
        errorCode = typeof err.code === 'string' ? err.code.slice(0, 64) : 'SUMMARY_FAILED';
        logger.error({ event: 'summary_text_failed', code: errorCode, exit_code: err.cause && err.cause.code }, 'claude could not write the summary; only the facts are shown');
      }
    }
    const summary = {
      version: 1,
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      headline: text.headline,
      projects: projects.map(({ turns: _turns, working: _working, ...p }) => ({ did: null, needs: null, ...p, ...text.projects.get(p.project) })),
      error_code: errorCode,
    };
    latest = summary;
    logger.info({ event: 'summary_written', projects: projects.length, described: text.projects.size, error_code: errorCode, ms: now() - to }, 'summary written');
    await writeJsonAtomic(FILE_NAME, summary);
  }

  // One at a time; callers that arrive meanwhile share the run. Never rejects.
  function run() {
    if (!writing) {
      lastAttempt = now();
      writing = build()
        .catch((err) => logger.error({ event: 'summary_failed', code: err.code ?? null, name: err.name }, 'summary could not be written'))
        .finally(() => { writing = null; });
    }
    return writing;
  }

  async function tick() {
    if (stopped) return;
    const t = now();
    const last = await read();
    const due = previousRun(config.cron, new Date(t));
    const since = Math.max(lastAttempt, last ? Date.parse(last.to) : 0);
    if (due && due.getTime() > since && t - due.getTime() < CATCH_UP_MS) await run();
    if (stopped) return;
    const next = nextRun(config.cron, new Date(now()));
    timer = setTimeout(tick, Math.min(next.getTime() - now(), MAX_TIMER_MS));
    timer.unref();
  }

  return {
    async status() {
      const next = config.cron ? nextRun(config.cron, new Date(now())) : null;
      return { summary: await read(), writing: writing !== null, next_run_at: next ? next.toISOString() : null };
    },
    // Starts a summary now and returns at once.
    request() {
      if (!writing && now() - lastAttempt < COOLDOWN_MS) throw codedError('SUMMARY_TOO_SOON', 'a summary was written less than a minute ago');
      return { done: run() };
    },
    start: () => (config.cron ? tick() : Promise.resolve()),
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

module.exports = { WINDOW_MS, createSummary, summaryConfig };
