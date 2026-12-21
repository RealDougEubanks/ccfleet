'use strict';

// Ties the event feed together: the hook intake, the history, the live
// stream, session status and alerts. server.js mounts the two routers and
// calls record() for things ccfleet does itself.

const { createHash, timingSafeEqual } = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const { z } = require('zod');
const { createAlerts, parseAlertConfig } = require('./alerts');
const { EVENT_TYPES, hookPayloadSchema, mapHookPayload, projectKeyField } = require('./eventSchema');
const { createEventStore, storeConfig } = require('./eventStore');
const { createEventStream } = require('./eventStream');
const { ensureEndpoint } = require('./hookEndpoint');
const { canShowDialog, parsePane } = require('./paneState');
const { createProjectLocator } = require('./projectLocator');
const { createSessionStatus, mergeActivity } = require('./sessionStatus');
const { createWaitWatcher } = require('./waitWatcher');

const HOOK_BODY_LIMIT = '16kb';
const HOOKS_PER_MINUTE = 1200;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_REPLAY = 200;

const LOOPBACK_ADDRESS_RE = /^(?:::ffff:)?127(?:\.\d{1,3}){3}$|^::1$/;
const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;
// A tunnel or proxy on this host also connects from loopback; these headers
// show that the request started somewhere else.
const FORWARDING_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'via', 'cf-connecting-ip', 'cf-ray'];

function isLocalRequest(req) {
  return LOOPBACK_ADDRESS_RE.test(req.socket.remoteAddress || '')
    && LOOPBACK_HOST_RE.test(req.headers.host || '')
    && !FORWARDING_HEADERS.some((h) => req.headers[h] !== undefined);
}

function tokenMatches(header, token) {
  const digest = (s) => createHash('sha256').update(s).digest();
  return typeof header === 'string' && timingSafeEqual(digest(header), digest(`Bearer ${token}`));
}

const eventId = z.string().regex(/^\d{1,16}$/).transform(Number);
const filterFields = {
  project: projectKeyField.optional(),
  type: z.string().max(400).transform((v) => v.split(',')).pipe(z.array(z.enum(EVENT_TYPES)).max(EVENT_TYPES.length)).optional(),
};
const listQuerySchema = z.object({
  ...filterFields,
  since: z.iso.datetime({ offset: true }).max(40).transform((v) => Date.parse(v)).optional(),
  before: eventId.optional(),
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.number().min(1).max(MAX_LIMIT)).default(DEFAULT_LIMIT),
}).strict();
const streamQuerySchema = z.object(filterFields).strict();

// deps: { logger, currentActivity(event) -> Promise<activity | null>,
//         onEvent() called for each event before clients hear of it }
function createEventFeed({ logger, currentActivity, onEvent = () => {}, env = process.env, fetchImpl, alertDebounceMs }) {
  const store = createEventStore({ logger, ...storeConfig(env) });
  const stream = createEventStream({ logger });
  const status = createSessionStatus();
  const locate = createProjectLocator();
  let token = null;

  let alertConfig = null;
  try {
    alertConfig = parseAlertConfig(env);
  } catch (err) {
    // parseAlertConfig's messages name the setting, never its value.
    logger.error({ event: 'config_error', code: err.code }, `phone alerts are off: ${err.message}`);
  }
  const alerts = alertConfig && createAlerts({
    config: alertConfig,
    logger,
    fetchImpl,
    debounceMs: alertDebounceMs,
    currentState: async (event) => {
      const activity = await currentActivity(event);
      return activity && activity.state;
    },
  });

  // Never rejects: a history problem must not fail the action being recorded.
  async function save(fields) {
    try {
      const event = await store.append(fields);
      onEvent();
      stream.send(event);
      return true;
    } catch (err) {
      logger.error({ event: 'event_not_recorded', type: fields.type, code: err.code }, 'event could not be recorded');
      return false;
    }
  }

  function record(type, project, { reason = null, previousProject = null } = {}) {
    return save({ type, project, source: 'ccfleet', reason, previous_project: previousProject });
  }

  const waits = createWaitWatcher({
    currentActivity,
    logger,
    onAnswered: (event) => save({ type: 'input_received', project: event.project, source: 'ccfleet', claude_session_id: event.claude_session_id }),
  });

  // ---- hook intake ----

  function reject(req, res, httpStatus, code, message) {
    logger.warn({ event: 'hook_rejected', code, ip: req.socket.remoteAddress }, 'hook event rejected');
    res.status(httpStatus).json({ error: message, code });
  }

  const intake = express.Router();
  intake.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (!isLocalRequest(req)) return reject(req, res, 403, 'NOT_LOCAL', 'hook events are accepted from this machine only');
    next();
  });
  intake.use(rateLimit({
    windowMs: 60 * 1000,
    max: HOOKS_PER_MINUTE,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => reject(req, res, 429, 'RATE_LIMITED', 'too many hook events'),
  }));
  // The token is checked before the body is read.
  intake.use((req, res, next) => {
    if (!token) return reject(req, res, 503, 'NOT_READY', 'ccfleet is still starting');
    if (!tokenMatches(req.headers.authorization, token)) return reject(req, res, 401, 'UNAUTHORIZED', 'unauthorized');
    if (!req.is('application/json')) return reject(req, res, 415, 'NOT_JSON', 'Content-Type must be application/json');
    next();
  });
  intake.use(express.json({ limit: HOOK_BODY_LIMIT }));

  intake.post('/', async (req, res, next) => {
    try {
      const parsed = hookPayloadSchema.safeParse(req.body);
      if (!parsed.success) return reject(req, res, 400, 'INVALID_EVENT', 'invalid hook event');
      const payload = parsed.data;
      const mapped = mapHookPayload(payload);
      if (!mapped) return res.status(202).json({ recorded: false, reason: 'IGNORED' });
      const project = await locate({ sessionId: payload.session_id, cwd: payload.cwd, isStart: mapped.type === 'session_started' });
      if (!project) return res.status(202).json({ recorded: false, reason: 'UNKNOWN_PROJECT' });
      const turnMs = status.apply({ ...mapped, pid: payload.pid, sentAt: payload.sent_at });
      const recorded = await save({ ...mapped, project, source: 'hook', claude_session_id: payload.session_id });
      waits.handle({ ...mapped, project, pid: payload.pid, claude_session_id: payload.session_id });
      if (alerts) alerts.handle({ ...mapped, project, pid: payload.pid }, turnMs);
      res.status(202).json(recorded ? { recorded } : { recorded, reason: 'NOT_SAVED' });
    } catch (err) {
      next(err);
    }
  });

  intake.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err.type === 'entity.too.large') return reject(req, res, 413, 'TOO_LARGE', 'hook event is too large');
    if (err.status >= 400 && err.status < 500) return reject(req, res, 400, 'INVALID_EVENT', 'invalid hook event');
    next(err);
  });

  // ---- API ----

  const api = express.Router();

  api.get('/', async (req, res, next) => {
    try {
      const parsed = listQuerySchema.safeParse(req.query);
      if (!parsed.success) return res.status(400).json({ error: 'invalid event filter', code: 'INVALID_FILTER' });
      const { type: types, ...rest } = parsed.data;
      res.json(await store.query({ ...rest, types }));
    } catch (err) {
      next(err);
    }
  });

  api.get('/stream', async (req, res, next) => {
    try {
      const parsed = streamQuerySchema.safeParse(req.query);
      const lastId = eventId.optional().safeParse(req.get('Last-Event-ID'));
      if (!parsed.success || !lastId.success) return res.status(400).json({ error: 'invalid event filter', code: 'INVALID_FILTER' });
      const { project, type: types } = parsed.data;
      await store.ready();
      if (req.destroyed || res.destroyed) return;
      const missed = lastId.data === undefined ? { events: [], more: false } : store.after(lastId.data, MAX_REPLAY);
      const matches = (e) => (!project || e.project === project) && (!types || types.includes(e.type));
      if (!stream.add(res, { matches, replay: missed.events, gap: missed.more })) {
        logger.warn({ event: 'event_stream_limit', open: stream.size() }, 'too many open event streams');
        res.set('Retry-After', '30').status(503).json({ error: 'too many open event streams', code: 'STREAM_LIMIT' });
      }
    } catch (err) {
      next(err);
    }
  });

  return {
    api,
    intake,
    history: store.query,
    record,
    // What a tmux session is doing: its pane text combined with what its
    // Claude last reported.
    activity(session, paneText) {
      const hook = status.forPane(session.pane_pid);
      const pane = parsePane(paneText, { dialogs: !hook || canShowDialog(paneText) });
      return mergeActivity(pane, hook, {
        lastActivityAt: session.last_activity_at ? Date.parse(session.last_activity_at) : null,
      });
    },
    // Whether this tmux session holds the Claude that sent an event.
    isFrom(session, event) {
      const hook = status.forPane(session.pane_pid);
      return Boolean(hook && hook.pid === event.pid);
    },
    // Until this has run, hook events are refused.
    async start(port) {
      try {
        token = await ensureEndpoint(port, logger);
        logger.info({ event: 'event_feed_ready', alerts: alertConfig ? alertConfig.provider : 'off' }, 'accepting Claude Code hook events');
      } catch (err) {
        logger.error({ event: 'event_feed_unavailable', code: err.code }, 'hook events are off: the endpoint file could not be written');
      }
    },
    async stop() {
      waits.stop();
      if (alerts) alerts.stop();
      stream.close();
      await store.flush();
    },
  };
}

module.exports = { createEventFeed, isLocalRequest };
