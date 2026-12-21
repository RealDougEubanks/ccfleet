'use strict';

// Data for the dashboard and the light board. Lights are read at most every
// two seconds and the day at most every 30, however many tabs are open.

const { claudePath } = require('./claude');
const { awards, buildDay } = require('./dayTimeline');
const { countLights, lightFor } = require('./lights');
const transcript = require('./transcript');

const LIGHTS_TTL_MS = 2000;
const DAY_TTL_MS = 30 * 1000;
const TOKENS_TTL_MS = 5 * 60 * 1000;
const MAX_DAY_EVENTS = 50000;
const MAX_PRS = 3;
const LIVE = { needs_input: 'waiting', working: 'working' };

// Shares one run between callers and keeps its result for ttl. A failed run
// is not kept, nor is one that clear() overtook.
function cached(ttl, now, fn) {
  let at = 0;
  let running = null;
  let value;
  const read = () => {
    if (running) return running;
    if (value !== undefined && now() - at < ttl) return Promise.resolve(value);
    const run = fn().then((v) => {
      if (running === run) {
        value = v;
        at = now();
      }
      return v;
    }).finally(() => { if (running === run) running = null; });
    running = run;
    return run;
  };
  read.clear = () => {
    running = null;
    value = undefined;
  };
  return read;
}

function startOfDay(t) {
  return new Date(t).setHours(0, 0, 0, 0);
}

// deps: {
//   sessions() -> Promise<[{ key, project_name, root, activity, last_activity_at }]>,
//   projectForKey(key), prStatuses(links, logger),
//   history(query) -> Promise<{ events }>, logger, now, startedAt,
// }
function createOverview({ sessions, projectForKey, prStatuses, history, logger, now = Date.now, startedAt = now() }) {
  // What the current conversation adds: its pull requests and running
  // subagents. Never fails the light itself.
  async function conversation(session) {
    const none = { pullRequests: [], subagents: 0 };
    if (!['idle', 'working'].includes(session.activity.state)) return none;
    try {
      const dir = await claudePath(projectForKey(session.key));
      const history_ = transcript.historyDir(dir);
      const [current] = await transcript.listConversations(history_, 1);
      if (!current) return none;
      if (session.activity.state === 'working') {
        return { ...none, subagents: await transcript.countRunningAgents(history_, current.id, now()) };
      }
      const { state } = await transcript.readTranscript(current.file, dir);
      return { ...none, pullRequests: prStatuses(state.prLinks.slice(-MAX_PRS).reverse(), logger) };
    } catch (err) {
      logger.debug({ event: 'overview_part_failed', code: err.code }, 'conversation could not be read for the overview');
      return none;
    }
  }

  const listSessions = cached(LIGHTS_TTL_MS, now, sessions);

  const lights = cached(LIGHTS_TTL_MS, now, async () => {
    const list = await Promise.all((await listSessions()).map(async (s) => {
      const { pullRequests, subagents } = await conversation(s);
      return {
        key: s.key,
        name: s.project_name,
        root: s.root,
        session_name: s.session_name,
        ...lightFor(s.activity, pullRequests),
        detail: s.activity.detail,
        since: s.activity.since || s.last_activity_at,
        subagents,
      };
    }));
    // A fixed order, so each project keeps its place on the board.
    list.sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
    return { lights: list, counts: countLights(list), at: new Date(now()).toISOString() };
  });

  const tokens = cached(TOKENS_TTL_MS, now, async () => {
    const from = startOfDay(now());
    const out = [];
    for (const s of await listSessions()) {
      try {
        const dir = await claudePath(projectForKey(s.key));
        const used = await transcript.outputTokensSince(transcript.historyDir(dir), dir, from);
        if (used.tokens > 0) out.push({ project: s.key, output_tokens: used.tokens, partial: used.partial });
      } catch (err) {
        logger.debug({ event: 'overview_part_failed', code: err.code }, 'token use could not be read for the overview');
      }
    }
    return out.sort((a, b) => b.output_tokens - a.output_tokens);
  });

  const day = cached(DAY_TTL_MS, now, async () => {
    const t = now();
    const from = startOfDay(t);
    const [{ events }, list, used] = await Promise.all([
      history({ since: from, limit: MAX_DAY_EVENTS }), listSessions(), tokens(),
    ]);
    const live = new Map(list.map((s) => [s.key, LIVE[s.activity.state] || null]));
    const { rows, schedules } = buildDay([...events].reverse(), { from, now: t, live });
    return {
      from: new Date(from).toISOString(),
      to: new Date(t).toISOString(),
      projects: rows,
      waiting_ms: rows.reduce((sum, r) => sum + r.waiting_ms, 0),
      awards: awards(rows),
      schedules,
      tokens: used,
      ccfleet_started_at: new Date(startedAt).toISOString(),
    };
  });

  return {
    day,
    lights,
    // Called when a session changed, so the next read is not an old one.
    changed() {
      listSessions.clear();
      lights.clear();
    },
  };
}

module.exports = { createOverview, startOfDay };
